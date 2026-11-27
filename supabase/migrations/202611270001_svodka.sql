create table public.people (
 id uuid primary key default gen_random_uuid(), name text unique not null check(length(trim(name)) between 1 and 100)
);
create table public.profiles (
 id uuid primary key references auth.users, display_name text not null check(length(trim(display_name)) between 1 and 100),
 role text not null default 'member' check(role in ('admin','editor','member')),
 active boolean not null default true
);
create unique index single_editor on public.profiles ((role)) where active and role='editor';
create table public.settings (id boolean primary key default true check(id), zone text not null default 'Europe/Moscow', revision bigint not null default 0);
insert into public.settings default values;

create table public.cycles (
 id uuid primary key default gen_random_uuid(), starts timestamptz not null, ends timestamptz not null,
 roster uuid[] not null check(cardinality(roster)=4), superseded_at timestamptz,
 actor uuid not null references public.profiles, created_at timestamptz not null default now(), check(starts < ends)
);
create table public.shifts (
 id uuid primary key default gen_random_uuid(), cycle_id uuid not null references public.cycles,
 person_id uuid not null references public.people, starts timestamptz not null, ends timestamptz not null,
 cancelled boolean not null default false, check(starts < ends),
 exclude using gist (tstzrange(starts,ends,'[)') with &&) where (not cancelled)
);
create table public.replacements (
 id uuid primary key default gen_random_uuid(), shift_id uuid not null references public.shifts,
 substitute_id uuid not null references public.people, original_id uuid not null references public.people,
 starts timestamptz not null, ends timestamptz not null, actor uuid not null references public.profiles,
 created_at timestamptz not null default now(), revoked_at timestamptz, revoked_by uuid references public.profiles
);
create unique index one_replacement on public.replacements(shift_id) where revoked_at is null;
create table public.audit (
 id bigint generated always as identity primary key, actor uuid not null references public.profiles,
 kind text not null, at timestamptz not null default now(), details jsonb not null
);
create table public.agents (
 id uuid primary key default gen_random_uuid(), name text not null check(length(trim(name)) between 1 and 100),
 topic text not null check(length(trim(topic)) between 1 and 200),
 instruction text not null default '' check(length(instruction)<=2000),
 keywords text[] not null default '{}', excluded text[] not null default '{}',
 mode text not null check(mode in ('sources','search','mixed')), enabled boolean not null default false,
 last_attempt timestamptz, last_success timestamptz
);
create table public.sources (
 id uuid primary key default gen_random_uuid(), agent_id uuid not null references public.agents on delete cascade,
 kind text not null check(kind in ('rss','telegram')), url text not null check(length(url)<=2048), unique(agent_id,kind,url)
);
create table public.news (
 id uuid primary key default gen_random_uuid(), url text not null unique, source text not null,
 title text not null, summary text not null, detail text not null, published_at timestamptz not null,
 discovered boolean not null default false, limited boolean not null default true
);
create index news_age on public.news(published_at desc);
create table public.news_categories (
 news_id uuid references public.news on delete cascade, agent_id uuid references public.agents on delete cascade,
 primary key(news_id,agent_id)
);
create table public.news_runs (
 id bigint generated always as identity primary key, agent_id uuid references public.agents on delete cascade,
 started timestamptz not null default now(), finished timestamptz, status text not null default 'running',
 detail text not null default ''
);
grant select, insert, update, delete on public.profiles, public.agents, public.sources,
 public.news, public.news_categories, public.news_runs to service_role;
grant usage,select on sequence public.news_runs_id_seq to service_role;

create table public.telegram_posts (
 chat text not null, message_id bigint not null, payload jsonb not null, received_at timestamptz not null default now(),
 primary key(chat,message_id)
);

grant select,insert,update,delete on public.telegram_posts to service_role;

create function public.my_role() returns text language sql stable security definer set search_path='' as $$
 select role from public.profiles where id=auth.uid() and active
$$;
revoke all on function public.my_role() from public;
grant execute on function public.my_role() to authenticated;
do $$
declare t text;
begin
 foreach t in array array['people','profiles','settings','cycles','shifts','replacements','audit','agents','sources','news','news_categories','news_runs','telegram_posts'] loop
  execute format('alter table public.%I enable row level security',t);
  execute format('revoke all on public.%I from anon, authenticated',t);
 end loop;
 foreach t in array array['people','settings','cycles','shifts','replacements','news','news_categories'] loop
  execute format('grant select on public.%I to authenticated',t);
  execute format('create policy members_read on public.%I for select to authenticated using ((select public.my_role()) is not null)',t);
 end loop;
end $$;
grant select on public.profiles,public.audit,public.sources,public.news_runs to authenticated;
grant select(id,name,topic,last_success) on public.agents to authenticated;
create policy replacements_visible on public.replacements as restrictive for select to authenticated using (revoked_at is null or (select public.my_role()) in ('admin','editor'));
create policy profiles_read on public.profiles for select to authenticated using ((select public.my_role()) is not null and (id=auth.uid() or (select public.my_role())='admin'));
create policy audit_read on public.audit for select to authenticated using ((select public.my_role()) in ('admin','editor'));
create policy sources_read on public.sources for select to authenticated using ((select public.my_role())='admin');
create policy runs_read on public.news_runs for select to authenticated using ((select public.my_role())='admin');
create policy agents_read on public.agents for select to authenticated using ((select public.my_role()) is not null);

create function public.require_role(allowed text[]) returns void language plpgsql security definer set search_path='' as $$
begin
 if coalesce(public.my_role()=any(allowed),false)=false then raise exception 'Недостаточно прав' using errcode='42501'; end if;
end $$;
revoke all on function public.require_role(text[]) from public;

create function public.admin(p_action text,p_data jsonb) returns jsonb language plpgsql security definer set search_path='' as $$
declare target uuid; source jsonb; result jsonb;
begin
 perform public.require_role(array['admin']);
 perform pg_advisory_xact_lock(724019);
 perform public.require_role(array['admin']);
 if p_action='person' then
  insert into public.people(name) values(trim(p_data->>'name'));
 elsif p_action='editor' then
  target := (p_data->>'id')::uuid;
  if not exists(select 1 from public.profiles where id=target and active and role in ('editor','member')) then raise exception 'Выберите активного участника'; end if;
  update public.profiles set role='member' where role='editor' and active;
  update public.profiles set role='editor' where id=target;
 elsif p_action='active' then
  update public.profiles set active=(p_data->>'active')::boolean, role='member'
  where id=(p_data->>'id')::uuid and role<>'admin';
 elsif p_action='zone' then
  if not exists(select 1 from pg_timezone_names where name=p_data->>'zone' and (name='UTC' or name like '%/%')) then raise exception 'Укажите часовой пояс IANA'; end if;
  update public.settings set zone=p_data->>'zone',revision=revision+1;
 elsif p_action='get_agent' then
  select to_jsonb(a) into result from public.agents a where id=(p_data->>'id')::uuid;
  return result;
 elsif p_action='agent' then
  target := coalesce((p_data->>'id')::uuid,gen_random_uuid());
  if jsonb_array_length(p_data->'sources')>8 or (not exists(select 1 from public.agents where id=target) and (select count(*) from public.agents)>=10) then raise exception 'Лимит: 10 агентов, 8 источников на агента'; end if;
  if p_data->>'mode' in ('sources','mixed') and jsonb_array_length(p_data->'sources')=0 then raise exception 'Добавьте источник'; end if;
  insert into public.agents(id,name,topic,instruction,keywords,excluded,mode,enabled)
  values(target,trim(p_data->>'name'),trim(p_data->>'topic'),p_data->>'instruction',
   array(select jsonb_array_elements_text(p_data->'keywords')),array(select jsonb_array_elements_text(p_data->'excluded')),p_data->>'mode',(p_data->>'enabled')::boolean)
  on conflict(id) do update set name=excluded.name,topic=excluded.topic,instruction=excluded.instruction,keywords=excluded.keywords,excluded=excluded.excluded,mode=excluded.mode,enabled=excluded.enabled;
  delete from public.sources where agent_id=target;
  for source in select value from jsonb_array_elements(p_data->'sources') loop
   insert into public.sources(agent_id,kind,url) values(target,source->>'kind',source->>'url');
  end loop;
 else raise exception 'Неизвестное действие';
 end if;
 return '{}'::jsonb;
end $$;
revoke all on function public.admin(text,jsonb) from public;
grant execute on function public.admin(text,jsonb) to authenticated;

create function public.enforce_profile_limit() returns trigger language plpgsql set search_path='' as $$
begin
 perform pg_advisory_xact_lock(724019);
 if new.active and (select count(*) from public.profiles where active and id<>new.id)>=10 then raise exception 'Достигнут лимит в 10 аккаунтов'; end if;
 return new;
end $$;
create trigger enforce_profile_limit before insert or update on public.profiles for each row execute function public.enforce_profile_limit();

create function public.plan(p_start timestamptz,p_days int,p_roster uuid[],p_mode text,p_cut boolean default false,p_revision bigint default null,p_request uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.settings; previous public.cycles; cutting public.shifts; preview jsonb; boundary timestamptz;
 cid uuid; r uuid[]; anchor timestamptz; start_at timestamptz:=p_start; overlap_count int; delta int;
begin
 perform public.require_role(array['editor']);
 perform pg_advisory_xact_lock(724019);
 perform public.require_role(array['editor']);
 if p_request is not null and exists(select 1 from public.audit where kind='publish' and details->>'request'=p_request::text) then
  return jsonb_build_object('published',true);
 end if;
 select * into s from public.settings;
 if p_request is not null and p_revision is distinct from s.revision then raise exception 'График изменился. Рассчитайте заново'; end if;
 if p_days is null or p_days not in (7,14,30) or p_mode is null or p_mode not in ('new','extend') then raise exception 'Некорректный период или режим'; end if;
 select * into previous from public.cycles where superseded_at is null order by starts desc limit 1;
 if p_mode='extend' then
  if previous.id is null then raise exception 'Сначала опубликуйте цикл'; end if;
  r:=previous.roster; anchor:=previous.starts; start_at:=previous.ends; cid:=previous.id;
 else
  r:=p_roster; anchor:=start_at;
  if cardinality(r) is distinct from 4 or (select count(*) from public.people where id=any(r))<>4 then raise exception 'Выберите четырёх разных людей'; end if;
 end if;
 if start_at is null or not isfinite(start_at) or start_at<now() or start_at>now()+interval '366 days' then raise exception 'Начало должно быть в будущем, в пределах года'; end if;
 if p_mode='new' and previous.id is not null and previous.ends>now() and start_at>previous.ends then raise exception 'Между графиками образуется разрыв. Сначала продлите действующий цикл'; end if;
 select * into cutting from public.shifts where not cancelled and starts<start_at and ends>start_at;
 select count(*) into overlap_count from public.shifts where not cancelled and ends>start_at;
 if p_mode='extend' and overlap_count>0 then raise exception 'Продление пересекает опубликованный наряд'; end if;
 boundary:=start_at + make_interval(hours=>p_days*24);
 delta:=floor(extract(epoch from (start_at-anchor))/14400)::int;
 select jsonb_agg(jsonb_build_object('starts',x.ts,'ends',x.ts+interval '4 hours','name',p.name,'person_id',p.id) order by x.ts)
 into preview from generate_series(start_at,boundary-interval '4 hours',interval '4 hours') with ordinality x(ts,n)
 join public.people p on p.id=r[(mod(delta+x.n-1,4)+1)::int];
 if p_request is null then
  return jsonb_build_object('rows',preview,'revision',s.revision,'overlap',overlap_count,'cut',cutting.id is not null,'cut_end',cutting.ends);
 end if;
 if cutting.id is not null and not coalesce(p_cut,false) then raise exception 'Подтвердите досрочное завершение наряда или выберите его конец'; end if;
 if p_mode='new' then
  update public.cycles set superseded_at=now() where superseded_at is null and ends>start_at and starts>=start_at;
  update public.cycles set ends=start_at where superseded_at is null and starts<start_at and ends>start_at;
  if overlap_count>0 then
   insert into public.audit(actor,kind,details)
   select auth.uid(),'cycle_transition',jsonb_build_object('start',start_at,'previous_shifts',jsonb_agg(to_jsonb(sh)))
   from public.shifts sh where not cancelled and ends>start_at;
   update public.shifts set cancelled=true where not cancelled and starts>=start_at;
   update public.shifts set ends=start_at where id=cutting.id;
  end if;
  insert into public.cycles(starts,ends,roster,actor) values(start_at,boundary,r,auth.uid()) returning id into cid;
 else
  update public.cycles set ends=boundary where id=cid;
 end if;
 insert into public.shifts(cycle_id,person_id,starts,ends)
 select cid,(v->>'person_id')::uuid,(v->>'starts')::timestamptz,(v->>'ends')::timestamptz from jsonb_array_elements(preview) v;
 update public.settings set revision=revision+1;
 insert into public.audit(actor,kind,details) values(auth.uid(),'publish',jsonb_build_object('cycle',cid,'request',p_request,'mode',p_mode,'count',jsonb_array_length(preview),'start',start_at));
 return jsonb_build_object('published',true);
end $$;
revoke all on function public.plan(timestamptz,int,uuid[],text,boolean,bigint,uuid) from public;
grant execute on function public.plan(timestamptz,int,uuid[],text,boolean,bigint,uuid) to authenticated;

create function public.change_shift(p_id uuid,p_action text,p_person uuid,p_before jsonb,p_start timestamptz default null,p_end timestamptz default null)
returns void language plpgsql security definer set search_path='' as $$
declare sh public.shifts; rep public.replacements;
begin
 perform public.require_role(array['editor']);
 perform pg_advisory_xact_lock(724019);
 perform public.require_role(array['editor']);
 select * into sh from public.shifts where id=p_id and not cancelled;
 if sh.id is null or sh.ends<=now() then raise exception 'Наряд завершён или отменён'; end if;
 select * into rep from public.replacements where shift_id=p_id and revoked_at is null;
 if (p_before->>'person')::uuid is distinct from sh.person_id
    or (p_before->>'starts')::timestamptz is distinct from sh.starts
    or (p_before->>'ends')::timestamptz is distinct from sh.ends
    or (p_before->>'replacement')::uuid is distinct from rep.id then raise exception 'Наряд уже изменился. Обновите список'; end if;
 if p_action='replace' then
  if rep.id is not null or p_person is null or p_person=sh.person_id then raise exception 'Сначала отмените текущую замену и выберите другого человека'; end if;
  insert into public.replacements(shift_id,substitute_id,original_id,starts,ends,actor) values(p_id,p_person,sh.person_id,sh.starts,sh.ends,auth.uid());
 elsif p_action='revoke' then
  if rep.id is null then raise exception 'Активной замены нет'; end if;
  update public.replacements set revoked_at=now(),revoked_by=auth.uid() where id=rep.id;
 elsif p_action='edit' then
  if rep.id is not null then raise exception 'Сначала отмените замену'; end if;
  if sh.starts<=now() then raise exception 'Для текущего наряда доступна разовая замена'; end if;
  if p_start is null or p_end is null or p_start<sh.starts or p_end>sh.ends or p_end<=p_start then raise exception 'Правка времени должна оставаться внутри исходного интервала'; end if;
  update public.shifts set person_id=p_person, starts=p_start, ends=p_end where id=p_id;
  if p_start>sh.starts then
   insert into public.shifts(cycle_id,person_id,starts,ends) values(sh.cycle_id,sh.person_id,sh.starts,p_start);
  end if;
  if p_end<sh.ends then
   insert into public.shifts(cycle_id,person_id,starts,ends) values(sh.cycle_id,sh.person_id,p_end,sh.ends);
  end if;
 else raise exception 'Неизвестное действие';
 end if;
 update public.settings set revision=revision+1;
 insert into public.audit(actor,kind,details) values(auth.uid(),p_action,jsonb_build_object('before',to_jsonb(sh),'replacement',to_jsonb(rep),'person',p_person,'starts',p_start,'ends',p_end));
end $$;
revoke all on function public.change_shift(uuid,text,uuid,jsonb,timestamptz,timestamptz) from public;
grant execute on function public.change_shift(uuid,text,uuid,jsonb,timestamptz,timestamptz) to authenticated;

create function public.claim_news() returns setof public.agents language sql security definer set search_path='' as $$
 with due as (
  select id from public.agents
  where enabled and (last_attempt is null or last_attempt<=now()-interval '24 hours')
  order by last_attempt nulls first, id
  limit 2 for update skip locked
 )
 update public.agents a set last_attempt=now() from due where a.id=due.id returning a.*
$$;
revoke all on function public.claim_news() from public;
grant execute on function public.claim_news() to service_role;
