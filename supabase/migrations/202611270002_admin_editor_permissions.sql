-- Schedule RPCs use require_role('editor'). An active admin inherits that
-- permission while keeping the original role returned by my_role().
create or replace function public.require_role(allowed text[])
returns void language plpgsql security definer set search_path='' as $$
declare current_role_name text := public.my_role();
begin
 if not coalesce(
  current_role_name = any(allowed)
  or (current_role_name = 'admin' and 'editor' = any(allowed)),
  false
 ) then
  raise exception 'Недостаточно прав' using errcode='42501';
 end if;
end $$;
