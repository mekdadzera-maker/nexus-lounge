-- Remove inherited PUBLIC execution, not just the explicit anon grant.
-- Authenticated RLS policies still need to evaluate this predicate for admins.
revoke all on function public.is_admin() from public, anon;
grant execute on function public.is_admin() to authenticated, service_role;
