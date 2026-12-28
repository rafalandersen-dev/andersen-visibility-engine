-- Disposable database model only. There are no production endpoints for these routines.
BEGIN;
-- This file intentionally changes the disposable fixture's privileges. Refuse
-- ordinary execution and any database that already contains OAuth state.
DO $$
BEGIN
  IF coalesce(current_setting('pilot_disconnect.fixture', true), '') NOT IN ('local-pglite','hosted-disposable-pg')
    OR EXISTS (SELECT FROM public.oauth_clients)
    OR EXISTS (SELECT FROM public.oauth_authorization_requests)
    OR EXISTS (SELECT FROM public.oauth_authorization_codes)
    OR EXISTS (SELECT FROM public.oauth_consents)
    OR EXISTS (SELECT FROM public.oauth_tokens)
  THEN RAISE EXCEPTION 'empty offline disconnect fixture required'; END IF;
END;
$$;
CREATE SCHEMA pilot_disconnect;
REVOKE ALL ON SCHEMA pilot_disconnect FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA pilot_disconnect TO service_role;

-- Every operation writes the same owner/client row before reading authorization
-- state. The write both takes a transaction lock and makes old snapshots conflict.
CREATE TABLE pilot_disconnect.pair (
  owner_id uuid NOT NULL,
  client_id text NOT NULL CHECK (length(btrim(client_id)) BETWEEN 1 AND 300),
  generation uuid NOT NULL DEFAULT gen_random_uuid(),
  cutoff timestamptz NOT NULL DEFAULT '-infinity',
  PRIMARY KEY (owner_id, client_id)
);
REVOKE ALL ON pilot_disconnect.pair FROM PUBLIC, anon, authenticated, service_role;

CREATE FUNCTION pilot_disconnect.lock_pair(p_owner uuid, p_client text)
RETURNS pilot_disconnect.pair LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' AS $$
  INSERT INTO pilot_disconnect.pair AS current_pair(owner_id, client_id)
  VALUES (p_owner, p_client)
  ON CONFLICT (owner_id, client_id) DO UPDATE SET generation = current_pair.generation
  RETURNING *;
$$;

-- The service binds the generation to the authenticated owner, client and exact
-- pending request shown for review. It is not a credential or evidence of consent.
CREATE FUNCTION pilot_disconnect.prepare(p_owner uuid, p_client text, p_request uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE gate pilot_disconnect.pair;
BEGIN
  gate := pilot_disconnect.lock_pair(p_owner, p_client);
  IF EXISTS (
    SELECT 1 FROM public.oauth_authorization_requests r
    JOIN public.oauth_clients c USING (client_id)
    WHERE r.id = p_request AND r.client_id = p_client AND c.disabled_at IS NULL
      AND r.consumed_at IS NULL AND r.expires_at > clock_timestamp()
      AND r.created_at > gate.cutoff
  ) THEN RETURN gate.generation; END IF;
  RETURN NULL;
END;
$$;

-- Called only after an explicit approval. The pre-authorized request carries
-- the redirect, scope, challenge and audience. No scope comes from the caller.
CREATE FUNCTION pilot_disconnect.approve(
  p_owner uuid, p_client text, p_request uuid, p_generation uuid, p_code_hash text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  gate pilot_disconnect.pair;
  r public.oauth_authorization_requests%ROWTYPE;
  redirects text[];
  t timestamptz;
BEGIN
  gate := pilot_disconnect.lock_pair(p_owner, p_client);
  IF gate.generation IS DISTINCT FROM p_generation OR p_code_hash IS NULL OR
     p_code_hash !~ '^[0-9a-f]{64}$' THEN RETURN false; END IF;
  SELECT redirect_uris INTO redirects FROM public.oauth_clients
    WHERE client_id = p_client AND disabled_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN false; END IF;
  SELECT * INTO r FROM public.oauth_authorization_requests
    WHERE id = p_request AND client_id = p_client FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  t := clock_timestamp();
  IF r.consumed_at IS NOT NULL OR r.expires_at <= t OR r.created_at <= gate.cutoff OR
     r.resource IS DISTINCT FROM 'https://milogrowth.com/api/mcp' OR
     (r.redirect_uri = ANY(redirects)) IS NOT TRUE OR
     r.code_challenge_method <> 'S256' OR r.code_challenge = '' OR
     r.scope = '' OR NOT (string_to_array(r.scope, ' ') <@ ARRAY[
       'milo.projects.read', 'milo.content.read', 'milo.insights.read', 'milo.authority.read', 'offline_access'
     ]) THEN RETURN false; END IF;
  UPDATE public.oauth_authorization_requests SET consumed_at = t WHERE id = r.id;
  INSERT INTO public.oauth_consents(user_id, client_id, scope, granted_at)
    VALUES(p_owner, p_client, r.scope, t);
  INSERT INTO public.oauth_authorization_codes
    (code_hash, client_id, user_id, redirect_uri, scope, code_challenge, code_challenge_method,
     resource, expires_at, created_at)
    VALUES(p_code_hash, p_client, p_owner, r.redirect_uri, r.scope, r.code_challenge,
           r.code_challenge_method, r.resource, t + interval '5 minutes', t);
  RETURN true;
END;
$$;

-- The service resolves the source owner and computes the S256 challenge. The
-- row is selected again under the gate. No credential bytes enter this model.
CREATE FUNCTION pilot_disconnect.mint(
  p_owner uuid, p_client text, p_kind text, p_source_hash text,
  p_access_hash text, p_refresh_hash text, p_redirect text, p_challenge text
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  gate pilot_disconnect.pair;
  code public.oauth_authorization_codes%ROWTYPE;
  prior public.oauth_tokens%ROWTYPE;
  granted_scope text;
  family uuid;
  offline boolean;
  t timestamptz;
  audience constant text := 'https://milogrowth.com/api/mcp';
BEGIN
  gate := pilot_disconnect.lock_pair(p_owner, p_client);
  PERFORM 1 FROM public.oauth_clients WHERE client_id = p_client AND disabled_at IS NULL FOR SHARE;
  IF NOT FOUND OR p_access_hash IS NULL OR p_access_hash !~ '^[0-9a-f]{64}$' OR
     (p_refresh_hash IS NOT NULL AND p_refresh_hash !~ '^[0-9a-f]{64}$') THEN RETURN false; END IF;
  IF p_kind = 'authorization_code' THEN
    SELECT * INTO code FROM public.oauth_authorization_codes
      WHERE user_id = p_owner AND client_id = p_client AND code_hash = p_source_hash FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    t := clock_timestamp();
    IF code.consumed_at IS NOT NULL OR code.expires_at <= t OR code.created_at <= gate.cutoff OR
       code.resource IS DISTINCT FROM audience OR code.redirect_uri IS DISTINCT FROM p_redirect OR
       code.code_challenge_method <> 'S256' OR code.code_challenge IS DISTINCT FROM p_challenge
      THEN RETURN false; END IF;
    granted_scope := code.scope;
  ELSIF p_kind = 'refresh_token' THEN
    SELECT * INTO prior FROM public.oauth_tokens
      WHERE user_id = p_owner AND client_id = p_client AND refresh_token_hash = p_source_hash FOR UPDATE;
    IF NOT FOUND THEN RETURN false; END IF;
    t := clock_timestamp();
    family := prior.refresh_family_id;
    IF family IS NULL OR prior.resource IS DISTINCT FROM audience THEN RETURN false; END IF;
    IF prior.rotated_at IS NOT NULL OR prior.revoked_at IS NOT NULL THEN
      -- A replay kills only this owner's matching client family. Return failure
      -- normally so this revocation commits, even though no token was minted.
      UPDATE public.oauth_tokens SET revoked_at = t
        WHERE user_id = p_owner AND client_id = p_client AND refresh_family_id = family
          AND revoked_at IS NULL;
      RETURN false;
    END IF;
    IF prior.refresh_expires_at IS NULL OR prior.refresh_expires_at <= t OR
       prior.created_at <= gate.cutoff THEN RETURN false; END IF;
    granted_scope := prior.scope;
  ELSE
    RETURN false;
  END IF;
  offline := 'offline_access' = ANY(string_to_array(granted_scope, ' '));
  IF offline <> (p_refresh_hash IS NOT NULL) OR (p_kind = 'refresh_token' AND NOT offline)
    THEN RETURN false; END IF;
  -- Legacy receipts were best effort. After a disconnect, only a new approval
  -- can restore eligibility, and only for the newly approved scope.
  IF gate.cutoff > '-infinity' AND NOT EXISTS (
    SELECT 1 FROM public.oauth_consents
    WHERE user_id = p_owner AND client_id = p_client AND scope = granted_scope
      AND revoked_at IS NULL AND granted_at > gate.cutoff
  ) THEN RETURN false; END IF;
  IF p_kind = 'authorization_code' THEN
    UPDATE public.oauth_authorization_codes SET consumed_at = t WHERE id = code.id;
    IF offline THEN family := gen_random_uuid(); END IF;
  ELSE
    UPDATE public.oauth_tokens SET rotated_at = t WHERE id = prior.id;
  END IF;
  INSERT INTO public.oauth_tokens
    (user_id, client_id, access_token_hash, refresh_token_hash, refresh_family_id, scope,
     resource, access_expires_at, refresh_expires_at, created_at)
    VALUES(p_owner, p_client, p_access_hash, p_refresh_hash, family, granted_scope,
           audience, t + interval '1 hour', CASE WHEN offline THEN t + interval '30 days' END, t);
  RETURN true;
END;
$$;

CREATE FUNCTION pilot_disconnect.disconnect(p_owner uuid, p_client text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE t timestamptz;
BEGIN
  PERFORM pilot_disconnect.lock_pair(p_owner, p_client);
  t := clock_timestamp();
  UPDATE pilot_disconnect.pair SET generation = gen_random_uuid(), cutoff = greatest(cutoff, t)
    WHERE owner_id = p_owner AND client_id = p_client;
  -- Pending requests have no owner. The cutoff rejects old approvals for this
  -- owner only, without cancelling another account's authorization attempt.
  UPDATE public.oauth_authorization_codes SET consumed_at = t
    WHERE user_id = p_owner AND client_id = p_client AND consumed_at IS NULL;
  UPDATE public.oauth_tokens SET revoked_at = t
    WHERE user_id = p_owner AND client_id = p_client AND revoked_at IS NULL;
  UPDATE public.oauth_consents SET revoked_at = t
    WHERE user_id = p_owner AND client_id = p_client AND revoked_at IS NULL;
END;
$$;

-- In the disposable database, model a complete writer cutover. Direct writes
-- and the old split refresh path cannot run alongside this protocol.
REVOKE ALL ON public.oauth_authorization_codes, public.oauth_tokens, public.oauth_consents,
  public.oauth_authorization_requests FROM service_role;
GRANT SELECT ON public.oauth_authorization_codes, public.oauth_tokens, public.oauth_consents,
  public.oauth_authorization_requests TO service_role;
REVOKE EXECUTE ON FUNCTION public.consume_refresh_token(text,timestamptz) FROM service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pilot_disconnect FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION pilot_disconnect.prepare(uuid,text,uuid),
  pilot_disconnect.approve(uuid,text,uuid,uuid,text),
  pilot_disconnect.mint(uuid,text,text,text,text,text,text,text),
  pilot_disconnect.disconnect(uuid,text) TO service_role;
COMMIT;
