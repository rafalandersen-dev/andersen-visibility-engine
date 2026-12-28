-- Disposable fixture only, after owner-design.sql and before any project reviews.
BEGIN;
DO $$
BEGIN
  IF coalesce(current_setting('pilot_disconnect.fixture',true),'') NOT IN
      ('local-pglite','hosted-disposable-pg')
    OR to_regprocedure('pilot_bound.owner_context(uuid,uuid,text)') IS NULL
    OR EXISTS (SELECT FROM pilot_bound.review)
    OR EXISTS (SELECT FROM pilot_bound.issued)
    OR has_function_privilege('service_role',
      'pilot_disconnect.mint(uuid,text,text,text,text,text,text,text)','EXECUTE')
    OR has_table_privilege('service_role','public.oauth_tokens','SELECT')
    OR has_table_privilege('service_role','public.oauth_authorization_codes','SELECT')
  THEN RAISE EXCEPTION 'empty disposable owner fixture required'; END IF;
END;
$$;

-- Caller computes the S256 challenge from the verifier and supplies fresh
-- domain-separated credential digests. No caller-supplied owner or project.
CREATE FUNCTION pilot_bound.exchange(
  p_client text,p_kind text,p_source_hash text,p_access_hash text,p_refresh_hash text,
  p_redirect text,p_challenge text,p_resource text,p_scope text DEFAULT NULL
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' SET timezone='UTC' AS $$
DECLARE
  b pilot_bound.review;
  issued public.oauth_tokens%ROWTYPE;
  scopes text[];
  offline boolean;
  refresh_digest text;
  audience constant text := 'https://milogrowth.com/api/mcp';
BEGIN
  IF current_setting('transaction_isolation') <> 'read committed'
    OR p_resource IS DISTINCT FROM audience
    OR p_client IS NULL OR p_client !~ '^[A-Za-z0-9_-]{1,128}$'
    OR p_source_hash IS NULL OR p_source_hash !~ '^[0-9a-f]{64}$'
    OR p_access_hash IS NULL OR p_access_hash !~ '^[0-9a-f]{64}$'
    OR (p_refresh_hash IS NOT NULL AND p_refresh_hash !~ '^[0-9a-f]{64}$')
    OR p_access_hash=p_source_hash OR p_refresh_hash IN (p_source_hash,p_access_hash)
  THEN RETURN NULL; END IF;

  -- Unlocked lookup is only a hint for choosing the pair gate. Recheck the
  -- exact binding and source under the lock before claiming anything.
  IF p_kind='authorization_code' THEN
    IF p_redirect IS NULL OR p_challenge IS NULL OR p_challenge !~ '^[A-Za-z0-9_-]{43}$'
      THEN RETURN NULL; END IF;
    SELECT * INTO b FROM pilot_bound.review
      WHERE client_id=p_client AND code_hash=p_source_hash AND grant_id IS NOT NULL;
  ELSIF p_kind='refresh_token' THEN
    IF p_redirect IS NOT NULL OR p_challenge IS NOT NULL OR p_refresh_hash IS NULL
      THEN RETURN NULL; END IF;
    SELECT x.* INTO b FROM pilot_bound.review x JOIN pilot_bound.issued i USING(grant_id)
      WHERE x.client_id=p_client AND i.refresh_hash=p_source_hash;
  ELSE RETURN NULL; END IF;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM pilot_disconnect.pair d
    WHERE d.owner_id=b.owner_id AND d.client_id=p_client AND d.generation=b.pair_generation
    FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  b := pilot_bound.pin(b.owner_id,b.project_id,p_client,b.handle,b.grant_id);
  IF b.handle IS NULL OR b.resource IS DISTINCT FROM p_resource
    OR (p_scope IS NOT NULL AND p_scope IS DISTINCT FROM b.scope)
    OR (p_kind='authorization_code' AND (b.code_hash IS DISTINCT FROM p_source_hash
      OR b.redirect_uri IS DISTINCT FROM p_redirect OR b.challenge IS DISTINCT FROM p_challenge
      OR b.code_claimed_at IS NOT NULL OR b.code_until<=clock_timestamp()))
    OR (p_kind='refresh_token' AND (b.code_claimed_at IS NULL OR NOT EXISTS (
      SELECT FROM pilot_bound.issued i WHERE i.grant_id=b.grant_id AND i.refresh_hash=p_source_hash
    )))
  THEN RETURN NULL; END IF;

  scopes := string_to_array(b.scope,' ');
  offline := 'offline_access'=ANY(scopes);
  IF NOT ('milo.projects.read'=ANY(scopes))
    OR NOT (scopes <@ ARRAY['milo.projects.read','milo.content.read','milo.authority.read','offline_access'])
    OR cardinality(scopes)<>(SELECT count(DISTINCT value) FROM unnest(scopes) AS s(value))
    OR (offline AND p_refresh_hash IS NULL) OR (NOT offline AND p_kind='refresh_token')
  THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.oauth_clients a WHERE a.id=b.client_row AND a.client_id=p_client
    AND a.disabled_at IS NULL AND a.token_endpoint_auth_method='none' AND a.client_secret_hash IS NULL
    AND 'code'=ANY(a.response_types) AND 'authorization_code'=ANY(a.grant_types)
    AND (NOT offline OR 'refresh_token'=ANY(a.grant_types))
    AND (a.scope IS NULL OR scopes <@ string_to_array(a.scope,' ')) FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN NULL; END IF;

  -- A failed mint may have revoked a replayed refresh family. Return normally
  -- so that defensive change commits. An unapproved refresh is never stored.
  refresh_digest := CASE WHEN offline THEN p_refresh_hash END;
  IF pilot_bound.mint(b.owner_id,p_client,p_kind,p_source_hash,p_access_hash,
      refresh_digest,p_redirect,p_challenge) IS NOT TRUE THEN RETURN NULL; END IF;

  -- Everything after a successful mint must roll back together on failure,
  -- including source consumption or rotation. Use the actual stored deadline.
  issued := pilot_bound.token(b,p_access_hash,false);
  IF issued.id IS NULL OR issued.refresh_token_hash IS DISTINCT FROM refresh_digest
    OR issued.access_expires_at>least(b.grant_until,issued.created_at+interval '1 hour')
    OR (offline AND (issued.refresh_family_id IS NULL OR issued.refresh_expires_at IS DISTINCT FROM b.grant_until))
    OR (NOT offline AND (issued.refresh_family_id IS NOT NULL OR issued.refresh_expires_at IS NOT NULL))
    OR EXISTS (SELECT FROM public.oauth_authorization_codes k
      WHERE k.code_hash IN (p_access_hash,refresh_digest))
    OR EXISTS (SELECT FROM public.oauth_tokens t
      WHERE t.access_token_hash=refresh_digest OR t.refresh_token_hash=p_access_hash)
    OR pilot_bound.authorized(b.owner_id,b.project_id,p_client,b.grant_id,
        p_access_hash,'milo.projects.read') IS NOT TRUE
    OR issued.access_expires_at<clock_timestamp()+interval '1 second'
  THEN RAISE EXCEPTION USING ERRCODE='PX002'; END IF;
  RETURN jsonb_build_object('scope',issued.scope,'expiresAt',issued.access_expires_at);
EXCEPTION WHEN SQLSTATE 'PX002' OR unique_violation THEN RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION pilot_bound.mint(uuid,text,text,text,text,text,text,text),
  pilot_bound.exchange(text,text,text,text,text,text,text,text,text)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION pilot_bound.exchange(text,text,text,text,text,text,text,text,text)
  TO service_role;
COMMIT;
