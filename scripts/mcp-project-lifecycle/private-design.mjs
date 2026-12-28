/** Optional private trial in a disposable database. No migration or database client. */
import assert from "node:assert/strict";
import { isolatedDesign, isolatedRollback } from "./isolated-design.mjs";

// A removed or re-keyed registration or owner leaves the single slot occupied.
// Re-inserting identical identifiers cannot restore old permission. Only the
// disposable schema owns links. No public registration or credential is edited.
const trial = `
CREATE TABLE pilot_bound.trial (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  owner_id uuid REFERENCES auth.users(id) ON UPDATE SET NULL ON DELETE SET NULL,
  registration_id uuid REFERENCES public.oauth_clients(id) ON UPDATE SET NULL ON DELETE SET NULL,
  client_id text REFERENCES public.oauth_clients(client_id) ON UPDATE SET NULL ON DELETE SET NULL,
  email_tag text NOT NULL CHECK (email_tag ~ '^[0-9a-f]{64}$'),
  callback text NOT NULL
);
ALTER TABLE pilot_bound.trial ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pilot_bound.trial FROM PUBLIC,anon,authenticated,service_role;

-- Called from the administrator setup and the security-definer project paths.
-- Public app registration and the active owner must still match at use time.
CREATE FUNCTION pilot_bound.trial_eligible(
  p_owner uuid,p_registration uuid,p_client text,p_callback text,p_email_tag text,p_scope text
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE scopes text[] := string_to_array(coalesce(p_scope,'milo.projects.read'),' ');
BEGIN
  PERFORM 1 FROM auth.users u JOIN public.oauth_clients a ON a.id=p_registration
    WHERE u.id=p_owner AND u.deleted_at IS NULL
      AND u.email_confirmed_at IS NOT NULL AND u.email_confirmed_at<=clock_timestamp()
      AND u.email IS NOT NULL AND u.email<>''
      AND encode(sha256(convert_to(u.id::text||':'||u.email,'UTF8')),'hex')=p_email_tag
      AND (u.banned_until IS NULL OR u.banned_until<=clock_timestamp())
      AND a.client_id=p_client AND a.disabled_at IS NULL AND p_callback=ANY(a.redirect_uris)
      AND a.token_endpoint_auth_method='none' AND a.client_secret_hash IS NULL
      AND 'authorization_code'=ANY(a.grant_types) AND 'code'=ANY(a.response_types)
      AND (NOT ('offline_access'=ANY(scopes)) OR 'refresh_token'=ANY(a.grant_types))
      AND (a.scope IS NULL OR scopes <@ string_to_array(a.scope,' '))
    FOR SHARE OF u,a NOWAIT;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION pilot_bound.configure_trial(
  p_owner uuid,p_registration uuid,p_client text,p_callback text,p_email_tag text
) RETURNS boolean LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
BEGIN
  IF p_client IS NULL OR p_client !~ '^[A-Za-z0-9_-]{1,128}$'
    OR p_callback IS NULL OR p_callback !~ '^https://[^/@?#[:space:]]+([/?][^#[:space:]]*)?$'
    OR strpos(p_callback,chr(92))<>0
    OR NOT pilot_bound.trial_eligible(p_owner,p_registration,p_client,p_callback,p_email_tag,NULL)
    THEN RETURN false; END IF;
  INSERT INTO pilot_bound.trial(owner_id,registration_id,client_id,callback,email_tag)
    VALUES(p_owner,p_registration,p_client,p_callback,p_email_tag)
    ON CONFLICT(singleton) DO NOTHING;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION pilot_bound.configure_trial(uuid,uuid,text,text,text),
  pilot_bound.trial_eligible(uuid,uuid,text,text,text,text)
  FROM PUBLIC,anon,authenticated,service_role;
`;

// The service verifies its expected tuple separately. Management mode permits
// reducing existing access on disablement. No grant path accepts this flag.
const gate = `
DO $$
BEGIN
  IF EXISTS (SELECT FROM pg_catalog.pg_proc WHERE pronamespace='public'::regnamespace
      AND proname='pilot_project_trial') THEN RAISE EXCEPTION 'fixture trial name already in use'; END IF;
END;
$$;
CREATE FUNCTION pilot_bound.check_trial(
  p_owner uuid,p_registration uuid,p_client text,p_callback text,p_email_tag text,p_manage boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM 1 FROM pilot_bound.trial t
    WHERE t.owner_id=p_owner AND t.registration_id=p_registration
      AND t.client_id=p_client AND t.callback=p_callback AND t.email_tag=p_email_tag FOR SHARE NOWAIT;
  IF NOT FOUND OR p_manage IS NULL THEN RETURN false; END IF;
  IF p_manage THEN RETURN true; END IF;
  RETURN pilot_bound.trial_eligible(p_owner,p_registration,p_client,p_callback,p_email_tag,NULL);
END;
$$;
CREATE FUNCTION public.pilot_project_trial(
  p_owner uuid,p_registration uuid,p_client text,p_callback text,p_email_tag text,p_manage boolean DEFAULT false
) RETURNS boolean LANGUAGE sql SECURITY INVOKER SET search_path='' AS $$
  SELECT pilot_bound.check_trial(p_owner,p_registration,p_client,p_callback,p_email_tag,p_manage);
$$;
REVOKE ALL ON FUNCTION pilot_bound.check_trial(uuid,uuid,text,text,text,boolean),
  public.pilot_project_trial(uuid,uuid,text,text,text,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION pilot_bound.check_trial(uuid,uuid,text,text,text,boolean),
  public.pilot_project_trial(uuid,uuid,text,text,text,boolean) TO service_role;
`;

// Only the fixture owner may run a bounded sweep. The request lock is the
// same one taken by prepare before writing either of the two review records.
const cleanup = `
CREATE INDEX unclaimed_expiry ON pilot_oauth.oauth_authorization_requests(expires_at,id)
  WHERE review_owner IS NULL AND consumed_at IS NULL;

-- A claimed request has history. Clear only its return state after both
-- review deadlines, without removing the owner's decision or any grant.
CREATE FUNCTION pilot_bound.redact_abandoned(p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE cutoff timestamptz := clock_timestamp(); changed integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'cleanup limit must be between 1 and 100' USING ERRCODE='22023';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'cleanup requires read committed' USING ERRCODE='25001';
  END IF;
  WITH locked AS MATERIALIZED (
    SELECT r.id,b.state_digest FROM pilot_oauth.oauth_authorization_requests r
      JOIN pilot_bound.review b ON b.request_id=r.id AND b.owner_id=r.review_owner
        AND b.client_id=r.client_id AND b.request_expires=r.expires_at
      JOIN pilot_life.choice c ON c.handle=b.handle AND c.request_id=r.id
        AND c.owner_id=b.owner_id AND c.client_id=b.client_id AND c.project_id=b.project_id
      WHERE r.consumed_at IS NULL AND r.expires_at<=cutoff AND r.return_digest IS NULL
        AND r.state IS NOT NULL AND sha256(convert_to(r.state,'UTF8'))=b.state_digest
        AND b.approved_at IS NULL AND b.grant_id IS NULL AND b.review_until<=cutoff
        AND c.approved_at IS NULL AND c.grant_id IS NULL AND c.handle_until<=cutoff
      ORDER BY r.expires_at,r.id LIMIT p_limit FOR UPDATE OF r,b,c SKIP LOCKED
  )
  UPDATE pilot_oauth.oauth_authorization_requests r SET state=NULL,return_digest=l.state_digest
    FROM locked l WHERE r.id=l.id AND r.consumed_at IS NULL AND r.return_digest IS NULL
      AND sha256(convert_to(r.state,'UTF8'))=l.state_digest;
  GET DIAGNOSTICS changed = ROW_COUNT;
  RETURN changed;
END;
$$;
REVOKE ALL ON FUNCTION pilot_bound.redact_abandoned(integer)
  FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION pilot_bound.expire_unclaimed(p_limit integer)
RETURNS integer LANGUAGE plpgsql SECURITY INVOKER SET search_path='' AS $$
DECLARE cutoff timestamptz := clock_timestamp(); candidates uuid[]; removed integer;
BEGIN
  IF p_limit IS NULL OR p_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'cleanup limit must be between 1 and 100' USING ERRCODE='22023';
  END IF;
  IF current_setting('transaction_isolation') <> 'read committed' THEN
    RAISE EXCEPTION 'cleanup requires read committed' USING ERRCODE='25001';
  END IF;

  candidates := ARRAY(
    SELECT r.id FROM pilot_oauth.oauth_authorization_requests r
      WHERE r.expires_at<=cutoff AND r.review_owner IS NULL AND r.consumed_at IS NULL
        AND NOT EXISTS (SELECT FROM pilot_bound.review b WHERE b.request_id=r.id)
        AND NOT EXISTS (SELECT FROM pilot_life.choice c WHERE c.request_id=r.id)
      ORDER BY r.expires_at,r.id LIMIT p_limit FOR UPDATE OF r SKIP LOCKED
  );
  -- Recheck after the locks with a fresh snapshot and the original cutoff.
  DELETE FROM pilot_oauth.oauth_authorization_requests r
    WHERE r.id=ANY(candidates) AND r.expires_at<=cutoff
      AND r.review_owner IS NULL AND r.consumed_at IS NULL
      AND NOT EXISTS (SELECT FROM pilot_bound.review b WHERE b.request_id=r.id)
      AND NOT EXISTS (SELECT FROM pilot_life.choice c WHERE c.request_id=r.id);
  GET DIAGNOSTICS removed = ROW_COUNT;
  RETURN removed;
END;
$$;
REVOKE ALL ON FUNCTION pilot_bound.expire_unclaimed(integer)
  FROM PUBLIC,anon,authenticated,service_role;
`;

const receipt = `ARRAY[
  'pilot_oauth.unclaimed_expiry'::regclass::oid,
  'pilot_bound.redact_abandoned(integer)'::regprocedure::oid,
  'pilot_bound.expire_unclaimed(integer)'::regprocedure::oid,
  'pilot_bound.trial'::regclass::oid,
  'pilot_bound.configure_trial(uuid,uuid,text,text,text)'::regprocedure::oid,
  'pilot_bound.trial_eligible(uuid,uuid,text,text,text,text)'::regprocedure::oid,
  'pilot_bound.check_trial(uuid,uuid,text,text,text,boolean)'::regprocedure::oid,
  'public.pilot_project_trial(uuid,uuid,text,text,text,boolean)'::regprocedure::oid
]`;

function replaceOnce(sql, anchor, text) {
  assert.equal(sql.split(anchor).length, 2, "review private fixture insertion at " + anchor);
  return sql.replace(anchor, () => text);
}

const before = (sql, anchor, addition) => replaceOnce(sql, anchor, addition + anchor);

export function privateDesign() {
  let sql = before(isolatedDesign(), "CREATE FUNCTION pilot_bound.prepare(", trial);
  // A return is prepared while the state is still available. Replace it with
  // an exact receipt in the same transaction that consumes the request, even
  // if the owner declines or delivery is later interrupted. The exchange and
  // every read verify that receipt against the digest made at first review.
  sql = before(
    sql,
    "CREATE FUNCTION pilot_bound.prepare(",
    "ALTER TABLE pilot_oauth.oauth_authorization_requests ADD COLUMN return_digest bytea;\n",
  );
  sql = before(
    sql,
    "  stamp := clock_timestamp();",
    "  IF p_state IS NULL OR length(p_state) NOT BETWEEN 1 AND 512 OR p_state ~ '[^!-~]' THEN RETURN NULL; END IF;\n",
  );
  sql = replaceOnce(
    sql,
    "AND sha256(convert_to(r.state,'UTF8')) IS NOT DISTINCT FROM x.state_digest",
    `AND x.state_digest IS NOT NULL AND (
        (x.approved_at IS NULL AND r.return_digest IS NULL AND r.state IS NOT NULL
          AND sha256(convert_to(r.state,'UTF8'))=x.state_digest)
        OR (x.approved_at IS NOT NULL AND r.state IS NULL AND r.return_digest=x.state_digest)
      )`,
  );
  for (const value of ["t", "clock_timestamp()"]) {
    const claim = "UPDATE pilot_oauth.oauth_authorization_requests SET consumed_at=" + value;
    sql = replaceOnce(
      sql,
      claim,
      claim + ",return_digest=sha256(convert_to(state,'UTF8')),state=NULL",
    );
  }
  // Reject other accounts before creating even a disconnect gate row.
  const ownerClient = `  IF NOT EXISTS (SELECT FROM pilot_bound.trial t WHERE t.owner_id=p_owner
    AND t.client_id=p_client AND t.registration_id IS NOT NULL) THEN RETURN NULL; END IF;
`;
  sql = before(sql, "  gate := pilot_disconnect.lock_pair(p_owner,p_client);", ownerClient);
  sql = before(
    sql,
    "  PERFORM pilot_disconnect.lock_pair(p_owner,p_client);\n  b := pilot_bound.pin(",
    ownerClient,
  );

  // Check locally at request creation, prepare and every subsequent use of
  // the exact pinned review, including approval, code redemption and refresh.
  sql = before(
    sql,
    "  stamp := clock_timestamp();",
    `  IF NOT EXISTS (SELECT FROM pilot_bound.trial t
    WHERE t.client_id=p_client AND t.callback=p_redirect
      AND pilot_bound.trial_eligible(t.owner_id,t.registration_id,p_client,p_redirect,t.email_tag,p_scope)
    FOR SHARE OF t NOWAIT) THEN RETURN NULL; END IF;
`,
  );
  sql = before(
    sql,
    "  IF r.created_at<=gate.cutoff",
    `  IF NOT EXISTS (SELECT FROM pilot_bound.trial t
    WHERE t.owner_id=p_owner AND t.registration_id=app.id AND t.client_id=p_client AND t.callback=r.redirect_uri
      AND pilot_bound.trial_eligible(p_owner,app.id,p_client,r.redirect_uri,t.email_tag,r.scope)
    FOR SHARE OF t NOWAIT) THEN RETURN NULL; END IF;
`,
  );
  sql = before(
    sql,
    "  IF p_grant IS NULL THEN\n    IF b.review_until",
    `  IF NOT EXISTS (SELECT FROM pilot_bound.trial t
    WHERE t.owner_id=b.owner_id AND t.registration_id=b.client_row
      AND t.client_id=b.client_id AND t.callback=b.redirect_uri
      AND pilot_bound.trial_eligible(b.owner_id,b.client_row,b.client_id,b.redirect_uri,t.email_tag,b.scope)
    FOR SHARE OF t NOWAIT) THEN RETURN NULL; END IF;
`,
  );

  // Historical controls still work for the original owner after app disablement.
  const owner = `  IF NOT EXISTS (SELECT FROM pilot_bound.trial WHERE owner_id=p_owner) THEN RETURN NULL; END IF;
`;
  sql = before(sql, "  IF p_owner IS NULL OR p_limit IS NULL", owner);
  sql = before(sql, "  IF p_owner IS NULL OR p_grant IS NULL OR p_limit IS NULL", owner);
  sql = before(
    sql,
    "  PERFORM pilot_disconnect.disconnect(p_owner,p_client);",
    `  IF NOT EXISTS (SELECT FROM pilot_bound.trial
    WHERE owner_id=p_owner AND client_id=p_client) THEN RETURN; END IF;
`,
  );
  sql = before(sql, "CREATE TEMP TABLE pilot_isolated_install AS", gate + cleanup);
  return replaceOnce(sql, " AS wrappers;", ` AS wrappers, ${receipt} AS trial_ids;`);
}

export function privateRollback() {
  return before(
    isolatedRollback(),
    "DROP FUNCTION public.pilot_project_tickets(",
    `
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_temp.pilot_isolated_install WHERE trial_ids=${receipt})
    THEN RAISE EXCEPTION 'same-session private trial required'; END IF;
END;
$$;
DROP FUNCTION pilot_bound.redact_abandoned(integer) RESTRICT;
DROP FUNCTION pilot_bound.expire_unclaimed(integer) RESTRICT;
DROP INDEX pilot_oauth.unclaimed_expiry RESTRICT;
DROP FUNCTION public.pilot_project_trial(uuid,uuid,text,text,text,boolean) RESTRICT;
DROP FUNCTION pilot_bound.check_trial(uuid,uuid,text,text,text,boolean) RESTRICT;
DROP FUNCTION pilot_bound.configure_trial(uuid,uuid,text,text,text) RESTRICT;
DROP FUNCTION pilot_bound.trial_eligible(uuid,uuid,text,text,text,text) RESTRICT;
DROP TABLE pilot_bound.trial RESTRICT;
`,
  );
}
