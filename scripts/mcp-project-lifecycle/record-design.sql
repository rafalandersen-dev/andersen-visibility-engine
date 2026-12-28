-- Disposable follow-on to lifecycle-design.sql. No code/token issuance, tool registration or migration.
-- Owner preview/decision/revocation and the read are different trusted service operations.
-- The service must derive the owner independently, never accept that identity from a connector.
BEGIN;

CREATE FUNCTION pilot_life.record_scope(p_collection text) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT CASE p_collection
    WHEN 'content' THEN 'milo.content.read'
    WHEN 'opportunities' THEN 'milo.content.read'
    WHEN 'services' THEN 'milo.projects.read'
    WHEN 'audits' THEN 'milo.insights.read'
    WHEN 'authorityOpportunities' THEN 'milo.authority.read'
  END;
$$;

-- An additional owner decision for exactly one version under one project choice.
-- Neither the parent choice alone nor another grant for this client gives child access.
CREATE TABLE pilot_life.record_choice (
  ticket uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id uuid NOT NULL REFERENCES pilot_life.choice(grant_id) ON DELETE CASCADE,
  generation uuid NOT NULL,
  owner_id uuid NOT NULL,
  project_id text NOT NULL,
  collection text NOT NULL,
  entity_id text NOT NULL CHECK (entity_id ~ '^[A-Za-z0-9_-]{1,64}$'),
  scope text NOT NULL CHECK (pilot_life.record_scope(collection) IS NOT NULL AND scope=pilot_life.record_scope(collection)),
  version_hash bytea NOT NULL CHECK (octet_length(version_hash)=32),
  decide_until timestamptz NOT NULL,
  approved_at timestamptz,
  closed_at timestamptz,
  CHECK (approved_at IS NULL OR approved_at < decide_until)
);
CREATE UNIQUE INDEX one_open_record_choice ON pilot_life.record_choice(grant_id,collection,entity_id) WHERE closed_at IS NULL;
CREATE INDEX ON pilot_life.record_choice(owner_id,collection,entity_id);
ALTER TABLE pilot_life.record_choice ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON pilot_life.record_choice FROM PUBLIC, anon, authenticated, service_role;

-- A digest cannot distinguish delete/recreate or A -> B -> A. Retire current tickets
-- on ANY update or delete of the exact key, including a same-value replacement.
-- Deletes on the project itself already retire the parent via the lifecycle model.
CREATE FUNCTION pilot_life.forget_record() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  DELETE FROM pilot_life.record_choice WHERE owner_id=OLD.user_id
    AND collection=OLD.collection AND entity_id=OLD.entity_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER pilot_life_forget_record AFTER UPDATE OR DELETE ON public.workspace_entities
FOR EACH ROW WHEN (OLD.collection IN ('content','opportunities','services','audits','authorityOpportunities'))
EXECUTE FUNCTION pilot_life.forget_record();

-- A conflicting JSON identity may arrive under a different primary key. Such
-- writes must serialize with the canonical row's FOR SHARE, including when a
-- different project's data claims the same identity within the same owner.
CREATE FUNCTION pilot_life.pin_alias_target() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM 1 FROM public.workspace_entities
    WHERE user_id=NEW.user_id AND collection=NEW.collection AND entity_id=NEW.data->>'id'
    FOR NO KEY UPDATE;
  RETURN NULL;
END;
$$;
CREATE TRIGGER pilot_life_alias_target AFTER INSERT OR UPDATE ON public.workspace_entities
FOR EACH ROW WHEN (NEW.collection IN ('projects','content','opportunities','services','audits','authorityOpportunities')
  AND NEW.data->>'id'<>NEW.entity_id)
EXECUTE FUNCTION pilot_life.pin_alias_target();

-- One reviewed projection per collection. Do not copy entire rows, metadata or open-ended
-- JSON objects into replies. Added/changed output fields would require a new explicit review.
CREATE FUNCTION pilot_life.record_snapshot(
  p_owner uuid,p_project text,p_client text,p_grant uuid,p_collection text,p_key text
) RETURNS TABLE(generation uuid,grant_until timestamptz,version_hash bytea,projection jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v_data jsonb; primary_field text; secondary_field text;
BEGIN
  IF p_key IS NULL OR p_key !~ '^[A-Za-z0-9_-]{1,64}$'
    OR pilot_life.record_scope(p_collection) IS NULL
    OR NOT pilot_life.active(p_owner,p_project,p_client,p_grant) THEN RETURN; END IF;
  -- active() pins the account, workspace, project and parent choice for this transaction.
  -- Revalidate the exact DB key, JSON identity, complete ownership and absence of duplicate
  -- JSON aliases. The owner decides the relevance of an older record. No date heuristic.
  SELECT e.data INTO v_data FROM public.workspace_entities e
    WHERE e.user_id=p_owner AND e.collection=p_collection AND e.entity_id=p_key
      AND e.data->'id'=to_jsonb(p_key) AND e.data->'projectId'=to_jsonb(p_project)
    FOR SHARE OF e NOWAIT;
  -- Under READ COMMITTED this separate statement sees any alias that committed
  -- between the first snapshot and acquiring both canonical row locks. Do not
  -- reuse an older transaction snapshot for this check.
  IF NOT FOUND OR current_setting('transaction_isolation') <> 'read committed' THEN RETURN; END IF;
  IF EXISTS (
    SELECT 1 FROM public.workspace_entities a WHERE a.user_id=p_owner AND (
      (a.collection=p_collection AND a.entity_id<>p_key AND a.data->>'id'=p_key)
      OR (a.collection='projects' AND a.entity_id<>p_project AND a.data->>'id'=p_project)
    )
  ) THEN RETURN; END IF;

  primary_field:=CASE p_collection WHEN 'services' THEN 'name' WHEN 'audits' THEN 'summary' ELSE 'title' END;
  secondary_field:=CASE p_collection WHEN 'services' THEN 'description' WHEN 'content' THEN 'markdown' END;
  IF jsonb_typeof(v_data->primary_field) IS DISTINCT FROM 'string'
    OR length(btrim(v_data->>primary_field)) NOT BETWEEN 1 AND 4000 THEN RETURN; END IF;
  projection:=jsonb_build_object('id',p_key,'projectId',p_project,primary_field,v_data->>primary_field);
  IF secondary_field IS NOT NULL AND v_data ? secondary_field THEN
    IF jsonb_typeof(v_data->secondary_field) IS DISTINCT FROM 'string'
      OR octet_length(v_data->>secondary_field)>100000 THEN RETURN; END IF;
    projection:=projection||jsonb_build_object(secondary_field,v_data->>secondary_field);
  END IF;
  -- Bind the projection too, so expanding the exposed fields cannot silently reuse consent.
  version_hash:=sha256(convert_to(jsonb_build_array('review_v1',v_data,projection)::text,'UTF8'));
  SELECT c.generation,c.grant_until INTO generation,grant_until FROM pilot_life.choice c
    WHERE c.grant_id=p_grant AND c.owner_id=p_owner AND c.project_id=p_project
      AND c.client_id=p_client AND c.closed_at IS NULL AND c.grant_until>clock_timestamp();
  IF FOUND THEN RETURN NEXT; END IF;
END;
$$;

-- Owner-only operation. No list, wildcard, automatic child enumeration or grants on preview.
CREATE FUNCTION pilot_life.preview_record(
  p_owner uuid,p_project text,p_client text,p_grant uuid,p_collection text,p_key text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v record; v_ticket uuid; v_scope text:=pilot_life.record_scope(p_collection); v_end timestamptz;
BEGIN
  SELECT * INTO v FROM pilot_life.record_snapshot(p_owner,p_project,p_client,p_grant,p_collection,p_key);
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE pilot_life.record_choice SET closed_at=clock_timestamp()
    WHERE grant_id=p_grant AND collection=p_collection AND entity_id=p_key
      AND approved_at IS NULL AND closed_at IS NULL AND decide_until<=clock_timestamp();
  v_end:=least(v.grant_until,clock_timestamp()+interval '10 minutes');
  IF v_end<=clock_timestamp() THEN RETURN NULL; END IF;
  INSERT INTO pilot_life.record_choice(grant_id,generation,owner_id,project_id,collection,entity_id,scope,version_hash,decide_until)
    VALUES(p_grant,v.generation,p_owner,p_project,p_collection,p_key,v_scope,v.version_hash,v_end)
    ON CONFLICT DO NOTHING RETURNING ticket INTO v_ticket;
  IF NOT FOUND THEN RETURN NULL; END IF;
  RETURN jsonb_build_object('ticket',v_ticket,'projectId',p_project,'clientId',p_client,
    'collection',p_collection,'scope',v_scope,'record',v.projection,'decideUntil',v_end,'grantUntil',v.grant_until);
END;
$$;

-- Approval is a single explicit boolean for one pending ticket, bound to the displayed row.
CREATE FUNCTION pilot_life.decide_record(
  p_owner uuid,p_project text,p_client text,p_grant uuid,p_collection text,p_key text,p_ticket uuid,p_include boolean
) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v record; v_now timestamptz;
BEGIN
  IF p_include IS NULL THEN RETURN false; END IF;
  SELECT * INTO v FROM pilot_life.record_snapshot(p_owner,p_project,p_client,p_grant,p_collection,p_key);
  IF NOT FOUND THEN RETURN false; END IF;
  PERFORM 1 FROM pilot_life.record_choice r WHERE r.ticket=p_ticket AND r.owner_id=p_owner
    AND r.project_id=p_project AND r.grant_id=p_grant AND r.generation=v.generation
    AND r.collection=p_collection AND r.entity_id=p_key AND r.version_hash=v.version_hash
    AND r.approved_at IS NULL AND r.closed_at IS NULL FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RETURN false; END IF;
  v_now:=clock_timestamp();
  UPDATE pilot_life.record_choice SET approved_at=CASE WHEN p_include THEN v_now END,
    closed_at=CASE WHEN NOT p_include THEN v_now END
    WHERE ticket=p_ticket AND approved_at IS NULL AND closed_at IS NULL
      AND v_now<decide_until AND v_now<v.grant_until;
  RETURN FOUND;
END;
$$;

CREATE FUNCTION pilot_life.revoke_record(p_owner uuid,p_ticket uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  UPDATE pilot_life.record_choice SET closed_at=clock_timestamp()
    WHERE ticket=p_ticket AND owner_id=p_owner AND closed_at IS NULL;
  RETURN FOUND;
END;
$$;

-- This is the only connector-facing simulation. Require a pre-existing, approved ticket
-- before inspecting any customer row. Return the previewed fields or an opaque null.
CREATE FUNCTION pilot_life.read_record(
  p_owner uuid,p_project text,p_client text,p_grant uuid,p_collection text,p_key text,p_scope text
) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE v record; v_ticket uuid;
BEGIN
  SELECT r.ticket INTO v_ticket FROM pilot_life.record_choice r
    WHERE r.owner_id=p_owner AND r.project_id=p_project AND r.grant_id=p_grant
      AND r.collection=p_collection AND r.entity_id=p_key AND r.scope=p_scope
      AND r.closed_at IS NULL AND r.approved_at IS NOT NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO v FROM pilot_life.record_snapshot(p_owner,p_project,p_client,p_grant,p_collection,p_key);
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM pilot_life.record_choice r WHERE r.ticket=v_ticket
    AND r.generation=v.generation AND r.version_hash=v.version_hash
    AND r.approved_at IS NOT NULL AND r.closed_at IS NULL FOR SHARE NOWAIT;
  IF NOT FOUND OR clock_timestamp()>=v.grant_until THEN RETURN NULL; END IF;
  RETURN v.projection;
END;
$$;

REVOKE ALL ON FUNCTION pilot_life.record_scope(text),pilot_life.forget_record(),
  pilot_life.pin_alias_target(),
  pilot_life.record_snapshot(uuid,text,text,uuid,text,text),
  pilot_life.preview_record(uuid,text,text,uuid,text,text),
  pilot_life.decide_record(uuid,text,text,uuid,text,text,uuid,boolean),
  pilot_life.revoke_record(uuid,uuid),
  pilot_life.read_record(uuid,text,text,uuid,text,text,text)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION pilot_life.preview_record(uuid,text,text,uuid,text,text),
  pilot_life.decide_record(uuid,text,text,uuid,text,text,uuid,boolean),
  pilot_life.revoke_record(uuid,uuid),
  pilot_life.read_record(uuid,text,text,uuid,text,text,text)
  TO service_role;
COMMIT;
