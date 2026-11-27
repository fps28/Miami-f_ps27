-- Apply after the existing schema and admin permissions migration.
-- An error rolls back the complete upgrade.
begin;
select pg_advisory_xact_lock(724019);

alter table public.cycles add column durations_minutes int[];
update public.cycles
set durations_minutes=array_fill(240, array[cardinality(roster)]);
alter table public.cycles
 alter column durations_minutes set not null,
 drop constraint cycles_roster_check,
 add constraint cycles_roster_shape check (
  array_ndims(roster) is not distinct from 1 and array_lower(roster,1) is not distinct from 1
  and array_position(roster,null) is null
 ),
 add constraint cycles_duration_shape check (
  array_ndims(durations_minutes) is not distinct from 1 and array_lower(durations_minutes,1) is not distinct from 1
  and cardinality(durations_minutes)=cardinality(roster)
  and array_position(durations_minutes,null) is null
  and 15<=all(durations_minutes) and 1440>=all(durations_minutes)
 );

create function public.plan_flexible(p_start timestamptz,p_days int,p_roster uuid[],p_minutes int[],p_mode text,p_cut boolean default false,p_revision bigint default null,p_request uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare s public.settings; previous public.cycles; cutting public.shifts; preview jsonb; boundary timestamptz;
  cid uuid; r uuid[]; minutes int[]; anchor timestamptz; start_at timestamptz:=p_start;
 overlap_count int; total_minutes bigint; phase_seconds numeric;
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
  r:=previous.roster; minutes:=previous.durations_minutes; anchor:=previous.starts; start_at:=previous.ends; cid:=previous.id;
 else
  r:=p_roster; minutes:=p_minutes; anchor:=start_at;
  if r is null or array_ndims(r) is distinct from 1 or array_lower(r,1) is distinct from 1
     or (select count(*) from public.people where id=any(r))<>cardinality(r) then
   raise exception 'Выберите хотя бы одного участника без повторений';
  end if;
  if minutes is null or array_ndims(minutes) is distinct from 1 or array_lower(minutes,1) is distinct from 1
     or cardinality(minutes)<>cardinality(r) or array_position(minutes,null) is not null
     or not (15<=all(minutes) and 1440>=all(minutes)) then
   raise exception 'Укажите для каждого наряда от 15 минут до 24 часов';
  end if;
 end if;
 if start_at is null or not isfinite(start_at) or start_at<now() or start_at>now()+interval '366 days' then raise exception 'Начало должно быть в будущем, в пределах года'; end if;
 if p_mode='new' and previous.id is not null and previous.ends>now() and start_at>previous.ends then raise exception 'Между графиками образуется разрыв. Сначала продлите действующий цикл'; end if;
 select * into cutting from public.shifts where not cancelled and starts<start_at and ends>start_at;
 select count(*) into overlap_count from public.shifts where not cancelled and ends>start_at;
 if p_mode='extend' and overlap_count>0 then raise exception 'Продление пересекает опубликованный наряд'; end if;
 boundary:=start_at + make_interval(hours=>p_days*24);
 select sum(m) into total_minutes from unnest(minutes) m;
 -- The phase comes from the cycle anchor, independently of replacements,
 -- corrections and the last shift clipped to the publication horizon.
 phase_seconds:=mod(extract(epoch from (start_at-anchor)), total_minutes*60);
 with recursive slots as (
  select idx::int as idx, r[idx] as person_id, minutes[idx]*60 as seconds,
         sum(minutes[idx]*60) over(order by idx) as end_offset
  from generate_subscripts(r,1) idx
 ), timeline(idx,person_id,starts,ends) as (
  select slot.idx,slot.person_id,start_at,
         least(boundary,start_at+make_interval(secs=>(slot.end_offset-phase_seconds)::double precision))
  from slots slot where phase_seconds>=slot.end_offset-slot.seconds and phase_seconds<slot.end_offset
  union all
  select slot.idx,slot.person_id,t.ends,least(boundary,t.ends+make_interval(secs=>slot.seconds))
  from timeline t join slots slot on slot.idx=mod(t.idx,cardinality(r))+1
  where t.ends<boundary
 )
 select jsonb_agg(jsonb_build_object('starts',t.starts,'ends',t.ends,'name',person.name,'person_id',person.id) order by t.starts)
 into preview from timeline t join public.people person on person.id=t.person_id;
 if p_request is null then
  return jsonb_build_object('rows',preview,'cycle_minutes',total_minutes,'revision',s.revision,'overlap',overlap_count,'cut',cutting.id is not null,'cut_end',cutting.ends);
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
  insert into public.cycles(starts,ends,roster,durations_minutes,actor) values(start_at,boundary,r,minutes,auth.uid()) returning id into cid;
 else
  update public.cycles set ends=boundary where id=cid;
 end if;
 insert into public.shifts(cycle_id,person_id,starts,ends)
 select cid,(v->>'person_id')::uuid,(v->>'starts')::timestamptz,(v->>'ends')::timestamptz from jsonb_array_elements(preview) v;
 update public.settings set revision=revision+1;
 insert into public.audit(actor,kind,details) values(auth.uid(),'publish',jsonb_build_object('cycle',cid,'request',p_request,'mode',p_mode,'count',jsonb_array_length(preview),'start',start_at));
 return jsonb_build_object('published',true);
end $$;
revoke all on function public.plan_flexible(timestamptz,int,uuid[],int[],text,boolean,bigint,uuid) from public, anon, authenticated;
grant execute on function public.plan_flexible(timestamptz,int,uuid[],int[],text,boolean,bigint,uuid) to authenticated;

-- Installed clients can continue using the original RPC and four-hour input.
create or replace function public.plan(p_start timestamptz,p_days int,p_roster uuid[],p_mode text,p_cut boolean default false,p_revision bigint default null,p_request uuid default null)
returns jsonb language sql security definer set search_path='' as $$
 select public.plan_flexible(p_start,p_days,p_roster,array_fill(240,array[coalesce(cardinality(p_roster),0)]),p_mode,p_cut,p_revision,p_request)
$$;

notify pgrst, 'reload schema';
commit;
