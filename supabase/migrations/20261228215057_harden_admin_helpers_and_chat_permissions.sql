
begin;

create or replace function private.is_admin()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.profiles p
    where p.id = (select auth.uid())
      and lower(coalesce(p.role, '')) = 'admin'
  );
$$;
revoke all on function private.is_admin() from public;
grant execute on function private.is_admin() to anon, authenticated;

drop policy if exists "Admins can delete bookings" on public.bookings;
create policy "Admins can delete bookings"
on public.bookings for delete
to authenticated
using ((select private.is_admin()));

drop policy if exists "Admins can update bookings" on public.bookings;
create policy "Admins can update bookings"
on public.bookings for update
to authenticated
using ((select private.is_admin()))
with check ((select private.is_admin()));

drop policy if exists "Admins can view all bookings" on public.bookings;
create policy "Admins can view all bookings"
on public.bookings for select
to authenticated
using ((select private.is_admin()));

drop policy if exists "Admins can modify pricing" on public.pricing_tiers;
create policy "Admins can modify pricing"
on public.pricing_tiers for all
to authenticated
using ((select private.is_admin()))
with check ((select private.is_admin()));

drop policy if exists "Admins can view all profiles" on public.profiles;
create policy "Admins can view all profiles"
on public.profiles for select
to authenticated
using ((select private.is_admin()));

drop policy if exists "Admins can modify stations" on public.stations;
create policy "Admins can modify stations"
on public.stations for all
to authenticated
using ((select private.is_admin()))
with check ((select private.is_admin()));

drop policy if exists "Admins can modify venue settings" on public.venue_settings;
create policy "Admins can modify venue settings"
on public.venue_settings for all
to authenticated
using ((select private.is_admin()))
with check ((select private.is_admin()));

drop policy if exists "Admins can delete alarm sounds" on storage.objects;
create policy "Admins can delete alarm sounds"
on storage.objects for delete
to authenticated
using (
  bucket_id = 'alarm-sounds'
  and (select private.is_admin())
);

drop policy if exists "Admins can upload alarm sounds" on storage.objects;
create policy "Admins can upload alarm sounds"
on storage.objects for insert
to authenticated
with check (
  bucket_id = 'alarm-sounds'
  and (select private.is_admin())
);

revoke update on table public.chat_rooms from authenticated;
grant update (is_unread_by_admin, last_message_at, last_message_preview)
on table public.chat_rooms to authenticated;

create or replace function public.handle_new_user()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.profiles (id, email, role)
  values (new.id, new.email, 'customer');
  return new;
end;
$$;
revoke all on function public.handle_new_user() from public, anon, authenticated;

revoke all on function public.rls_auto_enable() from public, anon, authenticated;

revoke all on function public.is_admin() from public, anon, authenticated;

commit;

[executed on device: DESKTOP-2IMVUMP (ec24f41d-66ad-44ca-9268-9d61aa137e35)]