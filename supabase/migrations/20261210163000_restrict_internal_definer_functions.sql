-- Close remaining public execution paths for internal trigger functions.
revoke all on function public.handle_new_user() from public, anon, authenticated;
revoke all on function public.rls_auto_enable() from public, anon, authenticated;

-- This predicate is used by storage RLS policies; keep it callable by policy roles,
-- but pin its search_path to prevent object-shadowing attacks.
alter function public.is_admin() set search_path = '';

-- Station release is an internal operation. Permit only staff/admin JWTs or service_role.
create or replace function public.release_ended_stations()
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_now timestamp := (pg_catalog.now() at time zone 'Africa/Algiers');
begin
  if coalesce(auth.role(), '') <> 'service_role'
     and not exists (
       select 1 from public.profiles p
       where p.id = auth.uid()
         and lower(p.role) in ('admin', 'staff')
     ) then
    raise exception 'unauthorized';
  end if;

  update public.stations s
     set status = 'Available'
   where s.status = 'Occupied'
     and not exists (
       select 1
       from (
         select b.station_id,
                (b.booking_date + b.start_time) as st,
                case
                  when b.end_time ~ '^[0-9]{1,2}:[0-9]{2}(:[0-9]{2})?$' then
                    (b.booking_date + b.end_time::time)
                    + case when b.end_time::time <= b.start_time then interval '1 day' else interval '0 day' end
                  else (b.booking_date + b.start_time)
                    + pg_catalog.make_interval(mins => 30 * coalesce(b.quantity, 1))
                end as en
         from public.bookings b
         where coalesce(b.status, '') <> 'Completed'
           and b.booking_date is not null
           and b.start_time is not null
       ) x
       where x.station_id = s.id
         and x.st <= v_now
         and v_now < x.en
     );
end;
$function$;

revoke all on function public.release_ended_stations() from public, anon;
grant execute on function public.release_ended_stations() to authenticated, service_role;
