-- ISOLATED IN-MEMORY EXPERIMENT ONLY. No migration, OAuth binding, token or MCP entry point.
-- The service supplies an authenticated owner and a prior server-owned request/client binding.
-- A handle is a choice to confirm. A grant is a lifecycle record, never a bearer credential.
BEGIN;
CREATE SCHEMA pilot_life;
REVOKE ALL ON SCHEMA pilot_life FROM PUBLIC, anon, authenticated, service_role;
GRANT USAGE ON SCHEMA pilot_life TO service_role;

-- One lazily watched key, never provisioned by a workspace write or historical backfill.
-- original owner/key survive parent removal as a terminal marker until account deletion.
-- Even a delete + insert within one workspace batch cannot restore the live foreign key.
CREATE TABLE pilot_life.project (
  owner_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  project_id text NOT NULL CHECK (project_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  PRIMARY KEY(owner_id, project_id),
  generation uuid NOT NULL DEFAULT gen_random_uuid() UNIQUE,
  live_owner uuid,
  live_kind text,
  live_key text,
  FOREIGN KEY(live_owner,live_kind,live_key)
    REFERENCES public.workspace_entities(user_id,collection,entity_id) MATCH FULL
    ON UPDATE SET NULL ON DELETE SET NULL,
  CHECK (live_owner IS NULL OR
    (live_owner=owner_id AND live_kind='projects' AND live_key=project_id))
);
CREATE INDEX ON pilot_life.project(live_owner,live_kind,live_key);
CREATE TABLE pilot_life.choice (
  handle uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  request_id uuid NOT NULL UNIQUE,
  client_id text NOT NULL CHECK (client_id ~ '^[a-zA-Z0-9_-]{1,128}$'),
  owner_id uuid NOT NULL,
  project_id text NOT NULL,
  FOREIGN KEY(owner_id,project_id) REFERENCES pilot_life.project(owner_id,project_id) ON DELETE CASCADE,
  -- Pinned once. Never cascade a rotation into history.
  generation uuid NOT NULL,
  purpose text NOT NULL DEFAULT 'project_identity_read' CHECK (purpose='project_identity_read'),
  handle_until timestamptz NOT NULL,
  grant_until timestamptz NOT NULL CHECK (isfinite(grant_until)),
  grant_id uuid UNIQUE,
  approved_at timestamptz,
  closed_at timestamptz,
  CHECK ((grant_id IS NULL) = (approved_at IS NULL)),
  CHECK (approved_at IS NULL OR (approved_at < handle_until AND approved_at < grant_until))
);
CREATE INDEX ON pilot_life.choice(owner_id,project_id);
ALTER TABLE pilot_life.project ENABLE ROW LEVEL SECURITY;
ALTER TABLE pilot_life.choice ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA pilot_life FROM PUBLIC, anon, authenticated, service_role;

-- A foreign key alone cannot observe in-place replacement or A -> B -> A.
-- This experiment adds ONE AFTER trigger. It changes no workspace values. Even a
-- non-identity profile edit invalidates old handles/grants, requiring renewed consent.
-- A display name is editable together with other setup fields. Rotate the generation
-- on such saves, even when changing the name back. A changed identity, deleted key
-- or malformed replacement label must never become eligible by simply editing again.
CREATE FUNCTION pilot_life.project_changed() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF ROW(OLD.data->'id', OLD.data->'businessName', OLD.data->'websiteUrl')
     IS DISTINCT FROM ROW(NEW.data->'id', NEW.data->'businessName', NEW.data->'websiteUrl')
     OR NEW.data->'id' IS DISTINCT FROM to_jsonb(NEW.entity_id)
     OR jsonb_typeof(NEW.data->'name') IS DISTINCT FROM 'string'
     OR length(NEW.data->>'name') NOT BETWEEN 1 AND 200
     OR NEW.data->>'name' <> btrim(NEW.data->>'name')
     OR NEW.data->>'name' ~ '[[:cntrl:]]' THEN
    UPDATE pilot_life.project SET live_owner=NULL,live_kind=NULL,live_key=NULL
      WHERE owner_id=OLD.user_id AND project_id=OLD.entity_id AND live_owner IS NOT NULL;
  ELSE
    UPDATE pilot_life.project SET generation=gen_random_uuid()
      WHERE owner_id=OLD.user_id AND project_id=OLD.entity_id AND live_owner IS NOT NULL;
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER pilot_life_changed AFTER UPDATE ON public.workspace_entities
FOR EACH ROW WHEN (OLD.collection='projects' AND OLD.data IS DISTINCT FROM NEW.data)
EXECUTE FUNCTION pilot_life.project_changed();

-- Lock order account -> workspace -> exact project -> lifecycle -> choice. A busy read must
-- be denied or retried. Never fall back to a legacy blob, client-selected owner or active ID.
CREATE FUNCTION pilot_life.pin(p_owner uuid,p_project text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF p_owner IS NULL OR p_project IS NULL OR p_project !~ '^[A-Za-z0-9_-]{1,64}$' THEN RETURN false; END IF;
  PERFORM 1 FROM auth.users WHERE id=p_owner AND deleted_at IS NULL AND
    (banned_until IS NULL OR banned_until<=clock_timestamp()) FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.workspace_meta WHERE user_id=p_owner FOR SHARE NOWAIT;
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM public.workspace_entities
    WHERE user_id=p_owner AND collection='projects' AND entity_id=p_project
      AND data->'id'=to_jsonb(p_project) AND jsonb_typeof(data->'name')='string'
      AND length(data->>'name') BETWEEN 1 AND 200
      AND data->>'name'=btrim(data->>'name') AND data->>'name' !~ '[[:cntrl:]]' FOR SHARE NOWAIT;
  RETURN FOUND;
END;
$$;

-- Pilot assumption for testing: one preselected project per request, max 10 min for
-- selection, absolute expiry set BEFORE consent and bounded to 24 h. No refresh extension.
CREATE FUNCTION pilot_life.prepare(p_owner uuid,p_project text,p_client text,p_request uuid,p_until timestamptz)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_handle uuid; v_now timestamptz; v_new_generation uuid;
BEGIN
  IF NOT pilot_life.pin(p_owner,p_project) OR p_client IS NULL OR p_request IS NULL
    OR p_client !~ '^[a-zA-Z0-9_-]{1,128}$' OR p_until IS NULL THEN RETURN NULL; END IF;
  v_now:=clock_timestamp();
  IF p_until<=v_now OR p_until>v_now+interval '24 hours' THEN RETURN NULL; END IF;
  INSERT INTO pilot_life.project(owner_id,project_id,live_owner,live_kind,live_key)
    VALUES(p_owner,p_project,p_owner,'projects',p_project)
    ON CONFLICT(owner_id,project_id) DO NOTHING RETURNING generation INTO v_new_generation;
  INSERT INTO pilot_life.choice(request_id,client_id,owner_id,project_id,generation,handle_until,grant_until)
    SELECT p_request,p_client,p_owner,p_project,generation,least(v_now+interval '10 minutes',p_until),p_until
    FROM pilot_life.project WHERE owner_id=p_owner AND project_id=p_project AND live_owner=p_owner
    ON CONFLICT(request_id) DO NOTHING RETURNING handle INTO v_handle;
  -- A competing request can win after we pin a different project. Remove only
  -- a watch created in THIS call, still invisible to other transactions.
  IF v_handle IS NULL AND v_new_generation IS NOT NULL THEN
    DELETE FROM pilot_life.project WHERE owner_id=p_owner AND project_id=p_project
      AND generation=v_new_generation;
  END IF;
  RETURN v_handle;
END;
$$;

-- A single conditional update is the one-winner transition. The real OAuth request
-- would need consuming and code creation IN THIS SAME TRANSACTION in a future design.
CREATE FUNCTION pilot_life.approve(p_owner uuid,p_project text,p_client text,p_request uuid,p_handle uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_grant uuid; v_now timestamptz;
BEGIN
  IF NOT pilot_life.pin(p_owner,p_project) THEN RETURN NULL; END IF;
  PERFORM 1 FROM pilot_life.choice c JOIN pilot_life.project p USING(owner_id,project_id,generation)
    WHERE c.owner_id=p_owner AND c.project_id=p_project AND p.live_owner=p_owner
      AND c.handle=p_handle AND c.client_id=p_client AND c.request_id=p_request
      AND c.closed_at IS NULL AND c.grant_id IS NULL FOR UPDATE OF c NOWAIT;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_now:=clock_timestamp();
  UPDATE pilot_life.choice SET grant_id=gen_random_uuid(),approved_at=v_now
    WHERE handle=p_handle AND grant_id IS NULL AND closed_at IS NULL
      AND handle_until>v_now AND grant_until>v_now RETURNING grant_id INTO v_grant;
  RETURN v_grant;
END;
$$;

-- No data returned. Never use a positive check to authorize a later workspace read.
-- A future tool operation must perform its narrow projection in the same transaction.
CREATE FUNCTION pilot_life.active(p_owner uuid,p_project text,p_client text,p_grant uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_end timestamptz;
BEGIN
  IF NOT pilot_life.pin(p_owner,p_project) THEN RETURN false; END IF;
  SELECT c.grant_until INTO v_end FROM pilot_life.choice c
    JOIN pilot_life.project p USING(owner_id,project_id,generation)
    WHERE c.owner_id=p_owner AND c.project_id=p_project AND p.live_owner=p_owner
      AND c.client_id=p_client AND c.grant_id=p_grant AND c.closed_at IS NULL
      AND c.purpose='project_identity_read' FOR SHARE OF c NOWAIT;
  RETURN FOUND AND v_end>clock_timestamp();
END;
$$;

-- Deny an unconsumed handle OR revoke one approved grant. Remains possible while suspended.
CREATE FUNCTION pilot_life.close(p_owner uuid,p_id uuid,p_is_grant boolean)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  UPDATE pilot_life.choice SET closed_at=clock_timestamp()
    WHERE owner_id=p_owner AND closed_at IS NULL AND
      ((p_is_grant AND grant_id=p_id) OR (NOT p_is_grant AND handle=p_id AND grant_id IS NULL));
  RETURN FOUND;
END;
$$;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA pilot_life FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION pilot_life.prepare(uuid,text,text,uuid,timestamptz),
  pilot_life.approve(uuid,text,text,uuid,uuid),pilot_life.active(uuid,text,text,uuid),
  pilot_life.close(uuid,uuid,boolean) TO service_role;
COMMIT;
