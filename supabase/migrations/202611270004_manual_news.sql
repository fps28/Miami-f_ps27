begin;

alter table public.agents add column last_manual_attempt timestamptz;
alter table public.news_runs add column trigger_kind text not null default 'scheduled'
 check (trigger_kind in ('scheduled', 'manual'));
create index news_runs_active_agent on public.news_runs (agent_id, started)
 where status='running' and finished is null;

-- Every caller locks the agent row before checking and creating a run.
-- A worker on the Free plan ends before this three-minute lease expires.
create function public.claim_news_job(p_agent uuid default null, p_actor uuid default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare a public.agents; run_id bigint; jobs jsonb := '[]'::jsonb; stamp timestamptz;
begin
 if p_agent is not null and not exists (
  select 1 from public.profiles where id=p_actor and active and role='admin'
 ) then
  return jsonb_build_object('state','forbidden');
 end if;

 for a in
  select ag.* from public.agents ag
  where (p_agent is not null and ag.id=p_agent)
     or (p_agent is null and ag.enabled
         and (ag.last_attempt is null or ag.last_attempt<=now()-interval '24 hours')
         and not exists (select 1 from public.news_runs nr where nr.agent_id=ag.id
                         and nr.status='running' and nr.finished is null and nr.started>now()-interval '3 minutes'))
  order by ag.last_attempt nulls first, ag.id
  limit 2 for update of ag skip locked
 loop
  stamp := clock_timestamp();
  if exists (select 1 from public.news_runs where agent_id=a.id and status='running'
             and finished is null and started>stamp-interval '3 minutes') then
   if p_agent is not null then return jsonb_build_object('state','busy'); end if;
   continue;
  end if;

  if p_agent is not null then
   if a.last_manual_attempt>stamp-interval '1 minute' then
    return jsonb_build_object('state','limited','retry_after',
     ceil(extract(epoch from (a.last_manual_attempt+interval '1 minute'-stamp)))::int);
   end if;
   update public.agents set last_manual_attempt=stamp where id=a.id;
  else
   update public.agents set last_attempt=stamp where id=a.id;
  end if;

  update public.news_runs set status='error', finished=stamp, detail='Обновление прервано. Можно запустить снова.'
  where agent_id=a.id and status='running' and finished is null;
  insert into public.news_runs(agent_id,started,trigger_kind)
  values(a.id,stamp,case when p_agent is null then 'scheduled' else 'manual' end)
  returning id into run_id;
  jobs := jobs || jsonb_build_array(jsonb_build_object('agent',to_jsonb(a),'run_id',run_id::text));
 end loop;

 if p_agent is not null and jobs='[]'::jsonb then
  return jsonb_build_object('state',case when exists(select 1 from public.agents where id=p_agent) then 'busy' else 'missing' end);
 end if;
 return jsonb_build_object('state','claimed','jobs',jobs);
end $$;

create function public.finish_news_job(p_run bigint,p_status text,p_detail text)
returns boolean language plpgsql security definer set search_path='' as $$
declare target uuid;
begin
 if p_status is null or p_status not in ('success','partial','error') then
  raise exception 'Некорректный результат обновления';
 end if;
 select agent_id into target from public.news_runs where id=p_run;
 if target is null then return false; end if;
 perform 1 from public.agents where id=target for update;
 update public.news_runs set finished=now(),status=p_status,detail=left(p_detail,2000)
 where id=p_run and status='running' and finished is null;
 if not found then return false; end if;
 if p_status in ('success','partial') then
  update public.agents set last_success=now() where id=target;
 end if;
 return true;
end $$;

revoke all on function public.claim_news_job(uuid,uuid), public.finish_news_job(bigint,text,text)
 from public, anon, authenticated;
grant execute on function public.claim_news_job(uuid,uuid), public.finish_news_job(bigint,text,text)
 to service_role;

notify pgrst, 'reload schema';
commit;
