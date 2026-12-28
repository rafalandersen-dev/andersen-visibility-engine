-- Disposable fixture only, after lifecycle-design, record-design and disconnect-design.
BEGIN;
DO $$
BEGIN
  IF coalesce(current_setting('pilot_disconnect.fixture',true),'') NOT IN
       ('local-pglite','hosted-disposable-pg')
     OR to_regclass('pilot_life.record_choice') IS NULL OR to_regclass('pilot_disconnect.pair') IS NULL
     OR EXISTS (SELECT FROM pilot_life.choice)
     OR EXISTS (SELECT FROM public.oauth_authorization_codes)
     OR EXISTS (SELECT FROM public.oauth_tokens)
     OR EXISTS (SELECT FROM public.oauth_consents)
  THEN RAISE EXCEPTION 'empty disposable binding fixture required'; END IF;
END;
$$;

CREATE SCHEMA pilot_bound;
REVOKE ALL ON SCHEMA pilot_bound FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA pilot_bound TO service_role;

-- Exact snapshots, with independent project and disconnect generations. Public
-- receipts are matched by immutable row id, never by newest owner/client consent.
CREATE TABLE pilot_bound.review (
  handle uuid PRIMARY KEY REFERENCES pilot_life.choice(handle) ON DELETE CASCADE,
  request_id uuid NOT NULL UNIQUE,
  owner_id uuid NOT NULL,
  project_id text NOT NULL,
  project_name text NOT NULL,
  project_generation uuid NOT NULL,
  pair_generation uuid NOT NULL,
  client_id text NOT NULL,
  client_row uuid NOT NULL,
  client_name text NOT NULL,
  scope text NOT NULL,
  redirect_uri text NOT NULL,
  challenge text NOT NULL,
  state_digest bytea,
  resource text NOT NULL,
  request_created timestamptz NOT NULL,
  request_expires timestamptz NOT NULL,
  review_until timestamptz NOT NULL,
  grant_until timestamptz NOT NULL,
  grant_id uuid UNIQUE,
  approved_at timestamptz,
  consent_id uuid UNIQUE,
  code_id uuid UNIQUE,
  code_hash text UNIQUE,
  code_until timestamptz,
  code_claimed_at timestamptz,
  CHECK (num_nonnulls(grant_id,approved_at,consent_id,code_id,code_hash,code_until) IN (0,6))
);
CREATE TABLE pilot_bound.issued (
  token_id uuid PRIMARY KEY,
  grant_id uuid NOT NULL REFERENCES pilot_bound.review(grant_id) ON DELETE CASCADE,
  access_hash text NOT NULL UNIQUE,
  refresh_hash text UNIQUE,
  family uuid,
  created_at timestamptz NOT NULL,
  access_until timestamptz NOT NULL,
  refresh_until timestamptz
);
ALTER TABLE pilot_bound.review ENABLE ROW LEVEL SECURITY;
ALTER TABLE pilot_bound.issued ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA pilot_bound FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION pilot_bound.display(b pilot_bound.review)
RETURNS jsonb LANGUAGE sql STABLE SET search_path='' AS $$
  SELECT jsonb_build_object('handle',b.handle,'projectId',b.project_id,'name',b.project_name,
    'clientId',b.client_id,'clientName',b.client_name,'scope',b.scope,
    'redirectUri',b.redirect_uri,'resource',b.resource,'reviewUntil',b.review_until,'expiresAt',b.grant_until);
$$;

CREATE FUNCTION pilot_bound.prepare(
  p_owner uuid,p_project text,p_client text,p_request uuid,p_until timestamptz
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  b pilot_bound.review;
  gate pilot_disconnect.pair;
  r public.oauth_authorization_requests%ROWTYPE;
  app public.oauth_clients%ROWTYPE;
  choice pilot_life.choice;
  h uuid;
  project_name text;
  scopes text[];
  t timestamptz;
BEGIN
  IF p_owner IS NULL OR p_client IS NULL OR p_client !~ '^[A-Za-z0-9_-]{1,128}$'
    OR p_request IS NULL OR p_until IS NULL OR NOT isfinite(p_until) THEN RETURN NULL; END IF;
  gate := pilot_disconnect.lock_pair(p_owner,p_client);
  SELECT * INTO app FROM public.oauth_clients WHERE client_id=p_client AND disabled_at IS NULL
    AND length(btrim(client_name)) BETWEEN 1 AND 200 FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO r FROM public.oauth_authorization_requests
    WHERE client_id=p_client AND id=p_request AND consumed_at IS NULL FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN NULL; END IF;
  scopes := string_to_array(r.scope,' ');
  t := clock_timestamp();
  IF r.created_at<=gate.cutoff OR r.created_at>t OR NOT isfinite(r.expires_at) OR r.expires_at<=t
    OR r.resource IS DISTINCT FROM 'https://milogrowth.com/api/mcp'
    OR (r.redirect_uri=ANY(app.redirect_uris)) IS NOT TRUE OR btrim(r.redirect_uri)=''
    OR r.code_challenge_method<>'S256' OR btrim(r.code_challenge)=''
    OR NOT ('milo.projects.read'=ANY(scopes))
    OR NOT (scopes <@ ARRAY['milo.projects.read','milo.content.read','milo.authority.read','offline_access'])
    OR cardinality(scopes)<>(SELECT count(DISTINCT value) FROM unnest(scopes) AS s(value))
    THEN RETURN NULL; END IF;
  h := pilot_life.prepare(p_owner,p_project,p_client,p_request,p_until);
  IF h IS NULL THEN RETURN NULL; END IF;
  UPDATE pilot_life.choice SET handle_until=least(handle_until,r.expires_at)
    WHERE handle=h RETURNING * INTO STRICT choice;
  SELECT data->>'name' INTO STRICT project_name FROM public.workspace_entities
    WHERE user_id=p_owner AND collection='projects' AND entity_id=p_project;
  INSERT INTO pilot_bound.review(handle,request_id,owner_id,project_id,project_name,project_generation,
    pair_generation,client_id,client_row,client_name,scope,redirect_uri,challenge,state_digest,resource,
    request_created,request_expires,review_until,grant_until)
    VALUES(h,p_request,p_owner,p_project,project_name,choice.generation,gate.generation,p_client,
      app.id,app.client_name,r.scope,r.redirect_uri,r.code_challenge,sha256(convert_to(r.state,'UTF8')),r.resource,
      r.created_at,r.expires_at,choice.handle_until,choice.grant_until) RETURNING * INTO b;
  RETURN pilot_bound.display(b);
END;
$$;

-- Caller already holds the pair gate. Keep the reviewed OAuth and lifecycle
-- records pinned in this transaction. A request may expire after approval.
CREATE FUNCTION pilot_bound.pin(
  p_owner uuid,p_project text,p_client text,p_handle uuid,p_grant uuid
) RETURNS pilot_bound.review LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b pilot_bound.review;
BEGIN
  IF NOT pilot_life.pin(p_owner,p_project) THEN RETURN NULL; END IF;
  SELECT x.* INTO b FROM pilot_bound.review x
    JOIN pilot_disconnect.pair d ON d.owner_id=x.owner_id AND d.client_id=x.client_id
      AND d.generation=x.pair_generation AND x.request_created>d.cutoff
    JOIN pilot_life.project p ON p.owner_id=x.owner_id AND p.project_id=x.project_id
      AND p.live_owner=x.owner_id AND p.generation=x.project_generation
    JOIN pilot_life.choice c ON c.handle=x.handle AND c.generation=x.project_generation
      AND c.owner_id=x.owner_id AND c.client_id=x.client_id AND c.project_id=x.project_id
      AND c.request_id=x.request_id AND c.handle_until=x.review_until AND c.grant_until=x.grant_until
      AND c.grant_id IS NOT DISTINCT FROM x.grant_id AND c.approved_at IS NOT DISTINCT FROM x.approved_at
      AND c.closed_at IS NULL
    JOIN public.oauth_clients a ON a.id=x.client_row AND a.client_id=x.client_id
      AND a.client_name=x.client_name AND a.disabled_at IS NULL AND x.redirect_uri=ANY(a.redirect_uris)
    JOIN public.oauth_authorization_requests r ON r.id=x.request_id AND r.client_id=x.client_id
      AND r.scope=x.scope AND r.redirect_uri=x.redirect_uri AND r.code_challenge=x.challenge
      AND sha256(convert_to(r.state,'UTF8')) IS NOT DISTINCT FROM x.state_digest
      AND r.code_challenge_method='S256' AND r.resource=x.resource AND r.created_at=x.request_created
      AND r.expires_at=x.request_expires AND r.consumed_at IS NOT DISTINCT FROM x.approved_at
    WHERE x.owner_id=p_owner AND x.project_id=p_project AND x.client_id=p_client AND x.handle=p_handle
      AND x.grant_id IS NOT DISTINCT FROM p_grant AND x.resource='https://milogrowth.com/api/mcp'
    FOR SHARE OF x,d,p,c,a,r NOWAIT;
  IF NOT FOUND OR b.grant_until<=clock_timestamp() THEN RETURN NULL; END IF;
  IF p_grant IS NULL THEN
    IF b.review_until<=clock_timestamp() THEN RETURN NULL; END IF;
  ELSE
    PERFORM 1 FROM public.oauth_consents s JOIN public.oauth_authorization_codes k
      ON k.id=b.code_id AND k.code_hash=b.code_hash AND k.user_id=b.owner_id AND k.client_id=b.client_id
      AND k.redirect_uri=b.redirect_uri AND k.code_challenge=b.challenge AND k.code_challenge_method='S256'
      AND k.consumed_at IS NOT DISTINCT FROM b.code_claimed_at
      AND k.resource=b.resource AND k.scope=b.scope AND k.created_at=b.approved_at AND k.expires_at=b.code_until
      WHERE s.id=b.consent_id AND s.user_id=b.owner_id AND s.client_id=b.client_id
        AND s.granted_at=b.approved_at AND s.scope=b.scope AND s.revoked_at IS NULL
      FOR SHARE OF s,k NOWAIT;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  RETURN b;
END;
$$;

CREATE FUNCTION pilot_bound.review(p_owner uuid,p_request uuid,p_handle uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b pilot_bound.review;
BEGIN
  SELECT * INTO b FROM pilot_bound.review
    WHERE owner_id=p_owner AND request_id=p_request AND handle=p_handle AND grant_id IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM pilot_disconnect.pair
    WHERE owner_id=p_owner AND client_id=b.client_id FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN NULL; END IF;
  b := pilot_bound.pin(p_owner,b.project_id,b.client_id,p_handle,NULL);
  IF b.handle IS NULL OR b.request_id<>p_request THEN RETURN NULL; END IF;
  RETURN pilot_bound.display(b);
END;
$$;

CREATE FUNCTION pilot_bound.approve(
  p_owner uuid,p_project text,p_client text,p_request uuid,p_handle uuid,p_code_hash text
) RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b pilot_bound.review; g uuid; t timestamptz; consent uuid; code uuid; deadline timestamptz;
BEGIN
  IF p_owner IS NULL OR p_client IS NULL OR p_request IS NULL OR p_code_hash IS NULL
    OR p_code_hash !~ '^[0-9a-f]{64}$' THEN RETURN NULL; END IF;
  PERFORM pilot_disconnect.lock_pair(p_owner,p_client);
  b := pilot_bound.pin(p_owner,p_project,p_client,p_handle,NULL);
  IF b.handle IS NULL OR b.request_id<>p_request THEN RETURN NULL; END IF;
  g := pilot_life.approve(p_owner,p_project,p_client,p_request,p_handle);
  IF g IS NULL THEN RETURN NULL; END IF;
  SELECT approved_at INTO STRICT t FROM pilot_life.choice WHERE grant_id=g;
  UPDATE public.oauth_authorization_requests SET consumed_at=t
    WHERE id=p_request AND consumed_at IS NULL AND expires_at>t;
  IF NOT FOUND THEN RAISE EXCEPTION 'lost request claim'; END IF;
  INSERT INTO public.oauth_consents(user_id,client_id,scope,granted_at)
    VALUES(p_owner,p_client,b.scope,t) RETURNING id INTO consent;
  deadline := least(t+interval '5 minutes',b.grant_until);
  INSERT INTO public.oauth_authorization_codes
    (code_hash,client_id,user_id,redirect_uri,scope,code_challenge,code_challenge_method,
     resource,expires_at,created_at)
    VALUES(p_code_hash,p_client,p_owner,b.redirect_uri,b.scope,b.challenge,'S256',b.resource,
           deadline,t) RETURNING id INTO code;
  UPDATE pilot_bound.review SET grant_id=g,approved_at=t,consent_id=consent,code_id=code,
    code_hash=p_code_hash,code_until=deadline WHERE handle=p_handle;
  RETURN g;
END;
$$;

CREATE FUNCTION pilot_bound.deny(p_owner uuid,p_handle uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b pilot_bound.review;
BEGIN
  SELECT * INTO b FROM pilot_bound.review WHERE owner_id=p_owner AND handle=p_handle;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM pilot_disconnect.lock_pair(p_owner,b.client_id);
  b := pilot_bound.pin(p_owner,b.project_id,b.client_id,p_handle,NULL);
  IF b.handle IS NULL THEN RETURN false; END IF;
  IF NOT pilot_life.close(p_owner,p_handle,false) THEN RETURN false; END IF;
  UPDATE public.oauth_authorization_requests SET consumed_at=clock_timestamp()
    WHERE id=b.request_id AND client_id=b.client_id AND consumed_at IS NULL;
  RETURN true;
END;
$$;

-- A token must still be the same row, exact pair, family, scope, audience and
-- expiry. Access cannot be extended by refresh or substituted from another grant.
CREATE FUNCTION pilot_bound.token(
  b pilot_bound.review,p_hash text,p_refresh boolean
) RETURNS public.oauth_tokens LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE tok public.oauth_tokens%ROWTYPE;
BEGIN
  SELECT t.* INTO tok FROM pilot_bound.issued i JOIN public.oauth_tokens t ON t.id=i.token_id
    AND t.access_token_hash=i.access_hash AND t.refresh_token_hash IS NOT DISTINCT FROM i.refresh_hash
    AND t.refresh_family_id IS NOT DISTINCT FROM i.family AND t.created_at=i.created_at
    AND t.access_expires_at=i.access_until AND t.refresh_expires_at IS NOT DISTINCT FROM i.refresh_until
    AND t.user_id=b.owner_id AND t.client_id=b.client_id AND t.scope=b.scope AND t.resource=b.resource
    WHERE i.grant_id=b.grant_id AND
      (CASE WHEN p_refresh THEN i.refresh_hash ELSE i.access_hash END)=p_hash
    FOR SHARE OF i,t NOWAIT;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN tok;
END;
$$;

CREATE FUNCTION pilot_bound.mint(
  p_owner uuid,p_client text,p_kind text,p_source_hash text,
  p_access_hash text,p_refresh_hash text,p_redirect text,p_challenge text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b pilot_bound.review; src public.oauth_tokens%ROWTYPE; issued public.oauth_tokens%ROWTYPE;
BEGIN
  IF p_owner IS NULL OR p_client IS NULL OR p_source_hash IS NULL THEN RETURN false; END IF;
  PERFORM pilot_disconnect.lock_pair(p_owner,p_client);
  IF p_kind='authorization_code' THEN
    SELECT * INTO b FROM pilot_bound.review WHERE code_hash=p_source_hash AND grant_id IS NOT NULL;
  ELSIF p_kind='refresh_token' THEN
    SELECT x.* INTO b FROM pilot_bound.review x JOIN pilot_bound.issued i USING(grant_id)
      WHERE i.refresh_hash=p_source_hash;
  ELSE RETURN false; END IF;
  IF NOT FOUND OR b.owner_id<>p_owner OR b.client_id<>p_client THEN RETURN false; END IF;
  b := pilot_bound.pin(p_owner,b.project_id,p_client,b.handle,b.grant_id);
  IF b.handle IS NULL THEN RETURN false; END IF;
  IF p_kind='refresh_token' THEN
    src := pilot_bound.token(b,p_source_hash,true);
    IF src.id IS NULL THEN RETURN false; END IF;
  END IF;
  -- The disconnect helper owns PKCE/redirect rechecks, the one-winner claim,
  -- family replay handling and the token INSERT. Its false result must commit.
  IF NOT pilot_disconnect.mint(p_owner,p_client,p_kind,p_source_hash,p_access_hash,
    p_refresh_hash,p_redirect,p_challenge) THEN RETURN false; END IF;
  UPDATE public.oauth_tokens SET
    access_expires_at=least(access_expires_at,b.grant_until),
    refresh_expires_at=CASE WHEN refresh_expires_at IS NOT NULL
      THEN least(refresh_expires_at,b.grant_until) END
    WHERE user_id=p_owner AND client_id=p_client AND access_token_hash=p_access_hash
    RETURNING * INTO STRICT issued;
  IF issued.created_at>=b.grant_until THEN RAISE EXCEPTION 'binding expired during issue'; END IF;
  IF p_kind='authorization_code' THEN
    UPDATE pilot_bound.review SET code_claimed_at=issued.created_at WHERE handle=b.handle;
  END IF;
  INSERT INTO pilot_bound.issued(token_id,grant_id,access_hash,refresh_hash,family,created_at,
    access_until,refresh_until)
    VALUES(issued.id,b.grant_id,issued.access_token_hash,issued.refresh_token_hash,
      issued.refresh_family_id,issued.created_at,issued.access_expires_at,issued.refresh_expires_at);
  RETURN true;
END;
$$;

CREATE FUNCTION pilot_bound.disconnect(p_owner uuid,p_client text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM pilot_disconnect.disconnect(p_owner,p_client);
  UPDATE pilot_life.choice SET closed_at=clock_timestamp()
    WHERE owner_id=p_owner AND client_id=p_client AND closed_at IS NULL;
END;
$$;

-- PRIVATE: call inside the same transaction as the narrow projection. A
-- successful check on its own must never authorize a later workspace read.
CREATE FUNCTION pilot_bound.authorized(
  p_owner uuid,p_project text,p_client text,p_grant uuid,p_access_hash text,p_scope text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b pilot_bound.review; tok public.oauth_tokens%ROWTYPE; t timestamptz;
BEGIN
  IF p_grant IS NULL OR p_scope IS NULL OR p_scope NOT IN
    ('milo.projects.read','milo.content.read','milo.authority.read') THEN RETURN false; END IF;
  PERFORM 1 FROM pilot_disconnect.pair WHERE owner_id=p_owner AND client_id=p_client FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO b FROM pilot_bound.review WHERE grant_id=p_grant;
  IF NOT FOUND OR NOT (p_scope=ANY(string_to_array(b.scope,' '))) THEN RETURN false; END IF;
  b := pilot_bound.pin(p_owner,p_project,p_client,b.handle,p_grant);
  IF b.grant_id IS NULL OR b.code_claimed_at IS NULL THEN RETURN false; END IF;
  tok := pilot_bound.token(b,p_access_hash,false);
  t := clock_timestamp();
  RETURN tok.id IS NOT NULL AND tok.revoked_at IS NULL AND tok.rotated_at IS NULL
    AND tok.access_expires_at>t AND b.grant_until>t;
END;
$$;

CREATE FUNCTION pilot_bound.resolve(p_access_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b pilot_bound.review;
BEGIN
  SELECT x.* INTO b FROM pilot_bound.review x JOIN pilot_bound.issued i USING(grant_id)
    WHERE i.access_hash=p_access_hash;
  IF NOT FOUND OR NOT pilot_bound.authorized(b.owner_id,b.project_id,b.client_id,b.grant_id,
    p_access_hash,'milo.projects.read') THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('ownerId',b.owner_id,'clientId',b.client_id,'projectId',b.project_id,
    'grantId',b.grant_id,'scope',b.scope);
END;
$$;

-- No alternate issuance path, direct authenticated read, or generic record
-- reader. The three owner review operations remain service-only.
-- A legacy direct token lookup would lose the project binding. This is safe
-- only in this isolated model, which has no existing account-wide connections.
REVOKE ALL ON public.oauth_authorization_codes,public.oauth_tokens,public.oauth_consents
  FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pilot_disconnect,pilot_life,pilot_bound
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION pilot_life.preview_record(uuid,text,text,uuid,text,text),
  pilot_life.decide_record(uuid,text,text,uuid,text,text,uuid,boolean),
  pilot_life.revoke_record(uuid,uuid),
  pilot_bound.prepare(uuid,text,text,uuid,timestamptz),
  pilot_bound.review(uuid,uuid,uuid),
  pilot_bound.approve(uuid,text,text,uuid,uuid,text),
  pilot_bound.deny(uuid,uuid),
  pilot_bound.mint(uuid,text,text,text,text,text,text,text),
  pilot_bound.disconnect(uuid,text),pilot_bound.resolve(text)
  TO service_role;
COMMIT;
