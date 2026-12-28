-- Only for the disposable, separate-credential rehearsal. No migration.
BEGIN;
DO $$
BEGIN
  IF coalesce(current_setting('pilot_disconnect.fixture',true),'') NOT IN
      ('local-pglite','hosted-disposable-pg')
    OR to_regclass('pilot_oauth.oauth_authorization_requests') IS NULL
    OR to_regprocedure('pilot_bound.review(uuid,uuid,uuid)') IS NULL
    OR has_table_privilege('service_role','pilot_oauth.oauth_authorization_requests','SELECT')
  THEN RAISE EXCEPTION 'isolated credential fixture required'; END IF;
END;
$$;

-- Server-only return details, resolved before deciding. The approval or
-- denial transaction locks and rechecks the exact same values, including the
-- stored state digest. No return URL is taken from the owner's decision.
CREATE FUNCTION pilot_bound.return_context(p_owner uuid,p_request uuid,p_handle uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v jsonb; details jsonb;
BEGIN
  v := pilot_bound.review(p_owner,p_request,p_handle);
  IF v IS NULL OR v->>'resource' IS DISTINCT FROM 'https://milogrowth.com/api/mcp/project'
    THEN RETURN NULL; END IF;
  SELECT jsonb_build_object('redirectUri',r.redirect_uri,'state',r.state,'clientId',r.client_id,
           'resource',r.resource,'handle',b.handle,'req',r.id) INTO details
    FROM pilot_oauth.oauth_authorization_requests r
    JOIN pilot_bound.review b ON b.request_id=r.id AND b.client_id=r.client_id
      AND b.owner_id=p_owner AND b.handle=p_handle AND b.grant_id IS NULL
      AND b.state_digest IS NOT DISTINCT FROM sha256(convert_to(r.state,'UTF8'))
    WHERE r.id=p_request AND r.resource=v->>'resource' AND r.redirect_uri=v->>'redirectUri'
      AND r.consumed_at IS NULL AND r.expires_at>clock_timestamp() FOR SHARE OF b,r NOWAIT;
  RETURN details;
END;
$$;
REVOKE ALL ON FUNCTION pilot_bound.return_context(uuid,uuid,uuid)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION pilot_bound.return_context(uuid,uuid,uuid) TO service_role;
COMMIT;
