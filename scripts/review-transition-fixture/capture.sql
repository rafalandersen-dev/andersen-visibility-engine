-- Guarded fixture from 147642f45cea6c94913c7da3f03d98794dc60ddf. Never install on a shared database.
-- Isolated simulation only. Capture NEW admissions. The original queue shape,
-- worker, send checks and all existing rows stay untouched at this phase.
BEGIN;
SET LOCAL search_path = pg_catalog;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_class c
    WHERE c.oid=pg_catalog.to_regclass('pg_temp.milo_atomic_fixture')
      AND c.relnamespace=pg_catalog.pg_my_temp_schema()
      AND c.relkind='r' AND c.relpersistence='t'
  ) THEN RAISE EXCEPTION 'fixture_only'; END IF;
  IF (pg_catalog.version() LIKE '%(PGlite %wasm32-%') IS NOT TRUE AND (
       pg_catalog.current_database() = 'milo_booking_lab'
       AND pg_catalog.current_setting('listen_addresses') = ''
       AND pg_catalog.inet_client_addr() IS NULL
       AND current_user = 'milo_lab' AND session_user = 'milo_lab'
       AND pg_catalog.current_setting('milo.fixture', true) = 'disposable'
     ) IS NOT TRUE THEN RAISE EXCEPTION 'fixture_only'; END IF;
END; $$;
SET LOCAL search_path = public, pg_catalog;
SET LOCAL lock_timeout='750ms';
LOCK TABLE public.scheduled_publishes, public.workspace_entities,
  public.project_scheduler_control IN SHARE ROW EXCLUSIVE MODE NOWAIT;
DO $$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.scheduled_publishes'::regclass
   AND tgname='hold_unapproved_scheduled_publish' AND tgenabled IN ('A','O'))
   OR NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid='public.publication_evidence'::regclass
   AND tgname='publication_guard_outcome' AND tgenabled IN ('A','O'))
   OR to_regnamespace('scheduled_origin') IS NOT NULL
   OR EXISTS(SELECT 1 FROM pg_attribute WHERE attrelid='public.scheduled_publishes'::regclass
     AND attname='approved_version_hash' AND NOT attisdropped)
   THEN RAISE EXCEPTION 'transition_requires_original_guards'; END IF;
END; $$;
CREATE SCHEMA slot_transition;
REVOKE ALL ON SCHEMA slot_transition FROM PUBLIC,anon,authenticated,service_role;

CREATE TABLE slot_transition.binding (
  queue_id uuid PRIMARY KEY REFERENCES public.scheduled_publishes(id) ON DELETE CASCADE,
  user_id uuid NOT NULL, project_id text NOT NULL, asset_id text NOT NULL, publish_at timestamptz NOT NULL,
  version_hash text NOT NULL CHECK (version_hash ~ '^[0-9a-f]{64}$'),
  target jsonb NOT NULL CHECK (jsonb_typeof(target)='object' AND target ?& ARRAY['targetHash','stateHash']),
  is_update boolean NOT NULL,
  source text NOT NULL CHECK(source IN ('schedule_approved_publication','arm_scheduler_publication')),
  saved_mode text CHECK(saved_mode IN ('manual','review','autopilot')),
  CHECK(source='schedule_approved_publication' OR saved_mode IS NOT DISTINCT FROM 'autopilot')
);
CREATE INDEX binding_project ON slot_transition.binding(user_id,project_id,asset_id);
CREATE TABLE slot_transition.withdrawn (
  queue_id uuid PRIMARY KEY REFERENCES slot_transition.binding(queue_id) ON DELETE CASCADE
);
-- A sticky flag makes a missed observation visible even after the slot expires.
-- Never store user input, raw database errors or account identifiers here.
CREATE TABLE slot_transition.capture_error (occurred boolean PRIMARY KEY CHECK(occurred));
ALTER TABLE slot_transition.capture_error ENABLE ROW LEVEL SECURITY;
ALTER TABLE slot_transition.binding ENABLE ROW LEVEL SECURITY;
ALTER TABLE slot_transition.withdrawn ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA slot_transition FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION slot_transition.preparation(cfg jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
 SELECT CASE
   WHEN cfg IS NULL OR cfg='null'::jsonb THEN 'manual'
   WHEN jsonb_typeof(cfg)<>'object' THEN NULL
   WHEN NOT (cfg ? 'enabled') OR cfg->'enabled'='false'::jsonb THEN 'manual'
   WHEN cfg->'enabled'='true'::jsonb AND cfg->>'mode'='auto_publish' THEN 'autopilot'
   WHEN cfg->'enabled'='true'::jsonb AND (NOT (cfg ? 'mode') OR cfg->>'mode'='approve_first') THEN 'review'
   ELSE NULL END;
$$;

-- Replaced in the locked cutover transaction. No client-controlled mode flag.
CREATE FUNCTION slot_transition.enforcing() RETURNS boolean
LANGUAGE sql STABLE SET search_path='' AS $$ SELECT false $$;

-- Only the definer wrappers call this in the original admission transaction.
-- A true automatic result means a new row by the unique active asset index.
-- A manual result additionally supplies its exact returned queue ID.
CREATE FUNCTION slot_transition.capture(u uuid,p text,a text,h text,t timestamptz,k uuid,rpc text)
RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
 INSERT INTO slot_transition.binding
 SELECT q.id,u,p,a,t,h,public.publication_dispatch_binding(c.data,e.data),
   coalesce(c.data->>'livePublishStatus'='published' OR
    (c.data->>'livePublishStatus'='failed' AND
     (concat(c.data->>'liveUrl',c.data->>'wordpressPostId',c.data->>'shopifyArticleGid')<>''
      OR (coalesce(c.data->>'livePublishedAt','')<>'' AND coalesce(c.data->>'publishExternalId','')<>''))),false),
   rpc,slot_transition.preparation(e.data->'autoScheduler')
 FROM public.scheduled_publishes q
 JOIN public.workspace_entities c ON c.user_id=u AND c.collection='content'
   AND c.entity_id=a AND c.data->>'projectId'=p
 JOIN public.workspace_entities e ON e.user_id=u AND e.collection='projects' AND e.entity_id=p
 WHERE q.user_id=u AND q.project_id=p AND q.asset_id=a AND q.publish_at=t AND q.status='pending'
   AND ((rpc='schedule_approved_publication' AND q.id=k) OR
       (rpc='arm_scheduler_publication' AND k IS NULL AND NOT EXISTS(
          SELECT 1 FROM public.project_scheduler_control WHERE user_id=u AND project_id=p AND engine='paused')))
   AND public.read_publication_approval(u,p,a,h);
 IF NOT FOUND THEN RAISE EXCEPTION 'transition_missing_binding'; END IF;
EXCEPTION WHEN OTHERS THEN
 -- No guessing and no partial record. The anti-join will block cutover.
 -- Under enforcement, an unbound booking must abort the original transaction.
 IF slot_transition.enforcing() THEN RAISE; END IF;
 INSERT INTO slot_transition.capture_error VALUES(true) ON CONFLICT DO NOTHING;
END; $$;

ALTER FUNCTION public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz)
  SET SCHEMA slot_transition;
ALTER FUNCTION public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid)
  SET SCHEMA slot_transition;
CREATE FUNCTION public.schedule_approved_publication(p_user uuid,p_project text,p_asset text,p_expected bigint,p_hash text,p_publish timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE result jsonb;
BEGIN
 result:=slot_transition.schedule_approved_publication(p_user,p_project,p_asset,p_expected,p_hash,p_publish);
 PERFORM slot_transition.capture(p_user,p_project,p_asset,p_hash,p_publish,(result->>'id')::uuid,'schedule_approved_publication');
 RETURN result;
END; $$;
CREATE FUNCTION public.arm_scheduler_publication(p_user uuid,p_project text,p_asset text,p_expected bigint,p_hash text,p_publish timestamptz,p_token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE result boolean;
BEGIN
 result:=slot_transition.arm_scheduler_publication(p_user,p_project,p_asset,p_expected,p_hash,p_publish,p_token);
 IF result THEN PERFORM slot_transition.capture(p_user,p_project,p_asset,p_hash,p_publish,NULL,'arm_scheduler_publication'); END IF;
 RETURN result;
END; $$;
REVOKE ALL ON FUNCTION public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz),
 public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz),
 public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid) TO service_role;

-- Removing the target invalidates its old booking even after re-creation.
-- Automatic preparation withdrawal is one-way. An explicit booking survives a pause.
CREATE FUNCTION slot_transition.withdraw() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE owner_id uuid; project text; asset text; automatic_only boolean:=true;
BEGIN
 IF TG_OP='DELETE' THEN
   owner_id:=OLD.user_id;
   IF OLD.collection='projects' THEN project:=OLD.entity_id;
   ELSE asset:=OLD.entity_id; END IF;
   automatic_only:=false;
 ELSIF TG_TABLE_NAME='project_scheduler_control' THEN
   IF NEW.engine<>'paused' THEN RETURN NULL; END IF;
   owner_id:=NEW.user_id; project:=NEW.project_id;
 ELSE
   IF slot_transition.preparation(NEW.data->'autoScheduler')='autopilot' THEN RETURN NULL; END IF;
   owner_id:=NEW.user_id; project:=NEW.entity_id;
 END IF;
 INSERT INTO slot_transition.withdrawn
  SELECT b.queue_id FROM slot_transition.binding b JOIN public.scheduled_publishes q ON q.id=b.queue_id
  WHERE b.user_id=owner_id AND (project IS NULL OR b.project_id=project)
    AND (asset IS NULL OR b.asset_id=asset)
    AND (NOT automatic_only OR b.source='arm_scheduler_publication')
    AND q.status IN ('pending','publishing') ON CONFLICT DO NOTHING;
 RETURN NULL;
END; $$;
CREATE TRIGGER transition_delete AFTER DELETE ON public.workspace_entities
 FOR EACH ROW WHEN (OLD.collection IN ('content','projects')) EXECUTE FUNCTION slot_transition.withdraw();
CREATE TRIGGER transition_mode AFTER UPDATE OF data ON public.workspace_entities
 FOR EACH ROW WHEN (NEW.collection='projects' AND
  (NEW.data->'autoScheduler') IS DISTINCT FROM (OLD.data->'autoScheduler')) EXECUTE FUNCTION slot_transition.withdraw();
CREATE TRIGGER transition_engine AFTER INSERT OR UPDATE OF engine ON public.project_scheduler_control
 FOR EACH ROW EXECUTE FUNCTION slot_transition.withdraw();

-- Owner-only, aggregate rehearsal gates. A retained successful receipt is not
-- an unresolved attempt. A separate review can resolve started/unknown evidence.
CREATE VIEW slot_transition.readiness AS
 SELECT count(*) FILTER(WHERE q.status='pending') AS pending,
  count(*) FILTER(WHERE q.status='publishing') AS in_flight,
  count(*) FILTER(WHERE q.status='pending' AND b.queue_id IS NULL) AS missing,
  count(*) FILTER(WHERE q.status='pending' AND w.queue_id IS NOT NULL) AS withdrawn,
  (SELECT count(*) FROM public.publication_evidence e WHERE e.outcome IN ('started','unknown')
    AND NOT EXISTS(SELECT 1 FROM public.publication_send_reviews r
      WHERE r.user_id=e.user_id AND r.project_id=e.project_id AND r.attempt_id=e.id)) AS unresolved
 FROM public.scheduled_publishes q LEFT JOIN slot_transition.binding b
  ON b.queue_id=q.id AND (b.user_id,b.project_id,b.asset_id,b.publish_at)=(q.user_id,q.project_id,q.asset_id,q.publish_at)
 LEFT JOIN slot_transition.withdrawn w ON w.queue_id=b.queue_id
 WHERE q.status IN ('pending','publishing');
REVOKE ALL ON slot_transition.readiness FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA slot_transition FROM PUBLIC,anon,authenticated,service_role;
COMMIT;

