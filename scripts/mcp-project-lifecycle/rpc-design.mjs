// Disposable rehearsal only. Keep the public surface explicit. Optional
// values such as a null cursor are still required named parameters.
// Reject every existing overload. Keep the same object IDs through teardown.
export const rpcIds = `ARRAY(
  SELECT oid FROM pg_catalog.pg_proc WHERE pronamespace='public'::regnamespace
    AND proname IN (
      'pilot_project_request','pilot_project_prepare','pilot_project_review',
      'pilot_project_return_context','pilot_project_approve','pilot_project_deny',
      'pilot_project_exchange','pilot_project_resolve','pilot_project_project_read',
      'pilot_project_preview','pilot_project_decide','pilot_project_withdraw',
      'pilot_project_revoke','pilot_project_connections','pilot_project_tickets'
    ) ORDER BY oid
)`;

export const rpcInstall = `
DO $$
BEGIN
  IF cardinality(${rpcIds})<>0 THEN RAISE EXCEPTION 'fixture RPC name already in use'; END IF;
END;
$$;

CREATE FUNCTION public.pilot_project_request(
  p_client text,p_redirect text,p_scope text,p_challenge text,
  p_state text
) RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.request(p_client,p_redirect,p_scope,p_challenge,p_state);
$$;

CREATE FUNCTION public.pilot_project_prepare(
  p_owner uuid,p_project text,p_client text,p_request uuid,
  p_until timestamptz
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.prepare(p_owner,p_project,p_client,p_request,p_until);
$$;

CREATE FUNCTION public.pilot_project_review(
  p_owner uuid,p_request uuid,p_handle uuid
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.review(p_owner,p_request,p_handle);
$$;

CREATE FUNCTION public.pilot_project_return_context(
  p_owner uuid,p_request uuid,p_handle uuid
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.return_context(p_owner,p_request,p_handle);
$$;

CREATE FUNCTION public.pilot_project_approve(
  p_owner uuid,p_project text,p_client text,p_request uuid,
  p_handle uuid,p_code_hash text
) RETURNS uuid LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.approve(p_owner,p_project,p_client,p_request,p_handle,p_code_hash);
$$;

CREATE FUNCTION public.pilot_project_deny(
  p_owner uuid,p_handle uuid
) RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.deny(p_owner,p_handle);
$$;

CREATE FUNCTION public.pilot_project_exchange(
  p_client text,p_kind text,p_source_hash text,p_access_hash text,
  p_refresh_hash text,p_redirect text,p_challenge text,p_resource text
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.exchange(p_client,p_kind,p_source_hash,p_access_hash,
    p_refresh_hash,p_redirect,p_challenge,p_resource);
$$;

CREATE FUNCTION public.pilot_project_resolve(
  p_access_hash text
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.resolve(p_access_hash);
$$;

CREATE FUNCTION public.pilot_project_project_read(
  p_owner uuid,p_project text,p_client text,p_grant uuid,
  p_access_hash text,p_tool text,p_content_id text
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.project_read(p_owner,p_project,p_client,p_grant,
    p_access_hash,p_tool,p_content_id);
$$;

CREATE FUNCTION public.pilot_project_preview(
  p_owner uuid,p_grant uuid,p_collection text,p_key text
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.preview(p_owner,p_grant,p_collection,p_key);
$$;

CREATE FUNCTION public.pilot_project_decide(
  p_owner uuid,p_grant uuid,p_ticket uuid,p_include boolean
) RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.decide(p_owner,p_grant,p_ticket,p_include);
$$;

CREATE FUNCTION public.pilot_project_withdraw(
  p_owner uuid,p_grant uuid,p_ticket uuid
) RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.withdraw(p_owner,p_grant,p_ticket);
$$;

CREATE FUNCTION public.pilot_project_revoke(
  p_owner uuid,p_grant uuid
) RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.revoke(p_owner,p_grant);
$$;

CREATE FUNCTION public.pilot_project_connections(
  p_owner uuid,p_after uuid,p_limit int
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.connections(p_owner,p_after,p_limit);
$$;

CREATE FUNCTION public.pilot_project_tickets(
  p_owner uuid,p_grant uuid,p_after uuid,p_limit int
) RETURNS jsonb LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.tickets(p_owner,p_grant,p_after,p_limit);
$$;

REVOKE ALL ON FUNCTION
  public.pilot_project_request(text,text,text,text,text),
  public.pilot_project_prepare(uuid,text,text,uuid,timestamptz),
  public.pilot_project_review(uuid,uuid,uuid),
  public.pilot_project_return_context(uuid,uuid,uuid),
  public.pilot_project_approve(uuid,text,text,uuid,uuid,text),
  public.pilot_project_deny(uuid,uuid),
  public.pilot_project_exchange(text,text,text,text,text,text,text,text),
  public.pilot_project_resolve(text),
  public.pilot_project_project_read(uuid,text,text,uuid,text,text,text),
  public.pilot_project_preview(uuid,uuid,text,text),
  public.pilot_project_decide(uuid,uuid,uuid,boolean),
  public.pilot_project_withdraw(uuid,uuid,uuid),
  public.pilot_project_revoke(uuid,uuid),
  public.pilot_project_connections(uuid,uuid,int),
  public.pilot_project_tickets(uuid,uuid,uuid,int)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION
  public.pilot_project_request(text,text,text,text,text),
  public.pilot_project_prepare(uuid,text,text,uuid,timestamptz),
  public.pilot_project_review(uuid,uuid,uuid),
  public.pilot_project_return_context(uuid,uuid,uuid),
  public.pilot_project_approve(uuid,text,text,uuid,uuid,text),
  public.pilot_project_deny(uuid,uuid),
  public.pilot_project_exchange(text,text,text,text,text,text,text,text),
  public.pilot_project_resolve(text),
  public.pilot_project_project_read(uuid,text,text,uuid,text,text,text),
  public.pilot_project_preview(uuid,uuid,text,text),
  public.pilot_project_decide(uuid,uuid,uuid,boolean),
  public.pilot_project_withdraw(uuid,uuid,uuid),
  public.pilot_project_revoke(uuid,uuid),
  public.pilot_project_connections(uuid,uuid,int),
  public.pilot_project_tickets(uuid,uuid,uuid,int)
  TO service_role;
`;

export const rpcRollback = `
DROP FUNCTION public.pilot_project_tickets(uuid,uuid,uuid,int) RESTRICT;
DROP FUNCTION public.pilot_project_connections(uuid,uuid,int) RESTRICT;
DROP FUNCTION public.pilot_project_revoke(uuid,uuid) RESTRICT;
DROP FUNCTION public.pilot_project_withdraw(uuid,uuid,uuid) RESTRICT;
DROP FUNCTION public.pilot_project_decide(uuid,uuid,uuid,boolean) RESTRICT;
DROP FUNCTION public.pilot_project_preview(uuid,uuid,text,text) RESTRICT;
DROP FUNCTION public.pilot_project_project_read(uuid,text,text,uuid,text,text,text) RESTRICT;
DROP FUNCTION public.pilot_project_resolve(text) RESTRICT;
DROP FUNCTION public.pilot_project_exchange(text,text,text,text,text,text,text,text) RESTRICT;
DROP FUNCTION public.pilot_project_deny(uuid,uuid) RESTRICT;
DROP FUNCTION public.pilot_project_approve(uuid,text,text,uuid,uuid,text) RESTRICT;
DROP FUNCTION public.pilot_project_return_context(uuid,uuid,uuid) RESTRICT;
DROP FUNCTION public.pilot_project_review(uuid,uuid,uuid) RESTRICT;
DROP FUNCTION public.pilot_project_prepare(uuid,text,text,uuid,timestamptz) RESTRICT;
DROP FUNCTION public.pilot_project_request(text,text,text,text,text) RESTRICT;
`;
