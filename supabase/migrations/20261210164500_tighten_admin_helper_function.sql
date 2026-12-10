-- The auth trigger resolves its target table explicitly; pin its search_path.
alter function public.handle_new_user() set search_path = '';

-- is_admin is used by authenticated RLS policies. Anonymous callers do not need it.
revoke execute on function public.is_admin() from anon;
grant execute on function public.is_admin() to authenticated, service_role;
