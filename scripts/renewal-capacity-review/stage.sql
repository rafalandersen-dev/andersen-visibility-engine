-- Disposable database review only. The session fixture must be present.
-- Keep trigger identities, security-definer privileges, owner bypass and legacy data.
BEGIN;
SET LOCAL lock_timeout='750ms';
DO $check$
BEGIN
  -- Only the in-memory PGlite fixture or the private socket-only CI cluster.
  IF inet_server_addr() IS NOT NULL OR
    NOT (version() LIKE '%PGlite%' OR
      (current_setting('listen_addresses') = '' AND
       current_setting('data_directory') ~ '^/tmp/milo-renewal-[[:alnum:]]{6}/data$')) OR
    to_regclass('pg_temp.renewal_capacity_review') IS NULL OR
    to_regprocedure('public.project_team_seat_allowance(uuid)') IS NULL OR
    (SELECT count(*) FROM pg_proc WHERE oid IN (
       'public.workspace_entities_project_cap()'::regprocedure,
       'public.enforce_workspace_project_cap()'::regprocedure)
      AND prosecdef AND strpos(prosrc,'public.active_plan_id(NEW.user_id)')>0) <> 2
  THEN RAISE EXCEPTION 'renewal_capacity_review_precondition'; END IF;
END; $check$;

-- Both paths use the same lock order and post-lock clock as team admission.
-- Do not infer extra project capacity from a paid working-seat supplement.
CREATE OR REPLACE FUNCTION public.workspace_entities_project_cap()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE project_count int; max_allowed int;
BEGIN
  IF NEW.collection <> 'projects' THEN RETURN NEW; END IF;
  -- An existing id is an edit or an idempotent replay, never a new project.
  IF EXISTS (SELECT 1 FROM public.workspace_entities WHERE user_id=NEW.user_id
      AND collection='projects' AND entity_id=NEW.entity_id) THEN RETURN NEW; END IF;
  IF public.has_role(NEW.user_id,'owner') THEN RETURN NEW; END IF;
  SELECT a.projects INTO STRICT max_allowed
    FROM public.project_team_seat_allowance(NEW.user_id) cap
    CROSS JOIN LATERAL public.project_plan_allowance(cap.plan_id) a;
  IF NOT EXISTS (SELECT 1 FROM public.workspace_meta WHERE user_id=NEW.user_id) THEN
    -- Not migrated yet: backfill_workspace_entities may carry over the legacy blob's OWN project
    -- ids. Those ids also count as in use, so they never leave a spare slot for a new id.
    IF NEW.entity_id IN (SELECT p->>'id' FROM public.workspaces w, jsonb_array_elements(
        CASE WHEN jsonb_typeof(w.data->'projects')='array' THEN w.data->'projects' ELSE '[]'::jsonb END) p
        WHERE w.user_id=NEW.user_id) THEN RETURN NEW; END IF;
    SELECT count(*) INTO project_count FROM (
      SELECT entity_id FROM public.workspace_entities WHERE user_id=NEW.user_id AND collection='projects'
      UNION
      SELECT p->>'id' FROM public.workspaces w, jsonb_array_elements(
        CASE WHEN jsonb_typeof(w.data->'projects')='array' THEN w.data->'projects' ELSE '[]'::jsonb END) p
        WHERE w.user_id=NEW.user_id) ids;
  ELSE
    SELECT count(*) INTO project_count FROM public.workspace_entities
      WHERE user_id=NEW.user_id AND collection='projects';
  END IF;
  IF project_count >= max_allowed THEN
    RAISE EXCEPTION 'Project limit reached (%). Upgrade your plan to add more projects.', max_allowed
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END; $function$;

-- Legacy blob: an over-cap save that adds no project (no more entries, every id already
-- present) keeps saving, so a reduced plan never freezes edits or deletions.
CREATE OR REPLACE FUNCTION public.enforce_workspace_project_cap()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $function$
DECLARE project_count int; max_allowed int;
BEGIN
  IF NEW.data IS NULL OR jsonb_typeof(NEW.data->'projects') IS DISTINCT FROM 'array' THEN RETURN NEW; END IF;
  project_count := jsonb_array_length(NEW.data->'projects');
  IF public.has_role(NEW.user_id,'owner') THEN RETURN NEW; END IF;
  SELECT a.projects INTO STRICT max_allowed
    FROM public.project_team_seat_allowance(NEW.user_id) cap
    CROSS JOIN LATERAL public.project_plan_allowance(cap.plan_id) a;
  IF project_count <= max_allowed THEN RETURN NEW; END IF;
  IF TG_OP='UPDATE' AND jsonb_typeof(OLD.data->'projects')='array'
    AND project_count <= jsonb_array_length(OLD.data->'projects')
    AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(NEW.data->'projects') n
      WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements(OLD.data->'projects') o
        WHERE o->'id' IS NOT DISTINCT FROM n->'id'))
  THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'Project limit reached (%). Upgrade your plan to add more projects.', max_allowed
    USING ERRCODE = 'check_violation';
END; $function$;
COMMIT;
