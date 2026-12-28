-- Disposable staging only. Use with the worker that stamps scheduledQueueId on
-- every scheduled evidence request. No cron, broadcasts, historical backfill or sends.
BEGIN;
SET LOCAL lock_timeout='3s';
LOCK TABLE public.scheduled_publishes IN SHARE ROW EXCLUSIVE MODE;
DO $$
BEGIN
  IF EXISTS(SELECT 1 FROM public.scheduled_publishes WHERE status IN ('pending','publishing'))
    THEN RAISE EXCEPTION 'scheduled_origin_drain_active_queue'; END IF;
  IF to_regclass('public.publication_send_holds') IS NULL OR NOT EXISTS(
      SELECT 1 FROM pg_trigger WHERE tgrelid='public.scheduled_publishes'::regclass
      AND tgname='hold_unapproved_scheduled_publish' AND tgenabled IN ('A','O'))
    THEN RAISE EXCEPTION 'scheduled_origin_existing_guards_required'; END IF;
END; $$;

CREATE SCHEMA scheduled_origin;
REVOKE ALL ON SCHEMA scheduled_origin FROM PUBLIC,anon,authenticated,service_role;

-- A one-shot, transaction-private proof of which RPC performed the INSERT.
-- Neither request JSON, workspace mirrors nor custom session settings supply it.
CREATE TABLE scheduled_origin.admission (
  tx xid8 PRIMARY KEY, user_id uuid NOT NULL, project_id text NOT NULL,
  asset_id text NOT NULL, publish_at timestamptz NOT NULL,
  source text NOT NULL CHECK(source IN ('schedule_approved_publication','arm_scheduler_publication'))
);
CREATE TABLE scheduled_origin.booking (
  queue_id uuid PRIMARY KEY REFERENCES public.scheduled_publishes(id) ON DELETE CASCADE,
  user_id uuid NOT NULL, project_id text NOT NULL, asset_id text NOT NULL,
  publish_at timestamptz NOT NULL,
  source text NOT NULL CHECK(source IN ('schedule_approved_publication','arm_scheduler_publication')),
  saved_mode text CHECK(saved_mode IN ('manual','review','autopilot')),
  CHECK(source='schedule_approved_publication' OR saved_mode IS NOT DISTINCT FROM 'autopilot')
);
CREATE INDEX scheduled_origin_project ON scheduled_origin.booking(user_id,project_id)
  WHERE source='arm_scheduler_publication';
-- Withdrawal is a separate, one-way event. The original observation never changes.
CREATE TABLE scheduled_origin.withdrawal (
  queue_id uuid PRIMARY KEY REFERENCES scheduled_origin.booking(queue_id) ON DELETE CASCADE
);
ALTER TABLE scheduled_origin.admission ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduled_origin.booking ENABLE ROW LEVEL SECURITY;
ALTER TABLE scheduled_origin.withdrawal ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON ALL TABLES IN SCHEMA scheduled_origin FROM PUBLIC,anon,authenticated,service_role;

-- Mirror the saved preparation switch, not publishMode (a separate live consent).
-- Missing settings use the UI defaults. Malformed settings remain unclassified.
CREATE FUNCTION scheduled_origin.preparation(cfg jsonb) RETURNS text
LANGUAGE sql IMMUTABLE SET search_path='' AS $$
  SELECT CASE
    WHEN cfg IS NULL OR cfg='null'::jsonb THEN 'manual'
    WHEN jsonb_typeof(cfg)<>'object' THEN NULL
    WHEN NOT (cfg ? 'enabled') OR cfg->'enabled'='false'::jsonb THEN 'manual'
    WHEN cfg->'enabled'='true'::jsonb AND cfg->>'mode'='auto_publish' THEN 'autopilot'
    WHEN cfg->'enabled'='true'::jsonb AND (NOT (cfg ? 'mode') OR cfg->>'mode'='approve_first') THEN 'review'
    ELSE NULL END;
$$;

-- Keep the existing security-definer implementations intact. Only the matching
-- wrappers below may invoke them. All original revision, approval and lease
-- checks still execute and still lock workspace_meta before the queue INSERT.
ALTER FUNCTION public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz)
  SET SCHEMA scheduled_origin;
ALTER FUNCTION public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid)
  SET SCHEMA scheduled_origin;

CREATE FUNCTION public.schedule_approved_publication(p_user uuid,p_project text,p_asset text,p_expected bigint,p_hash text,p_publish timestamptz)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE result jsonb;
BEGIN
  INSERT INTO scheduled_origin.admission VALUES
    (pg_current_xact_id(),p_user,p_project,p_asset,p_publish,'schedule_approved_publication');
  result:=scheduled_origin.schedule_approved_publication(p_user,p_project,p_asset,p_expected,p_hash,p_publish);
  IF EXISTS(SELECT 1 FROM scheduled_origin.admission WHERE tx=pg_current_xact_id())
    THEN RAISE EXCEPTION 'scheduled_origin_missing'; END IF;
  RETURN result;
END; $$;

CREATE FUNCTION public.arm_scheduler_publication(p_user uuid,p_project text,p_asset text,p_expected bigint,p_hash text,p_publish timestamptz,p_token uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE result boolean;
BEGIN
  INSERT INTO scheduled_origin.admission VALUES
    (pg_current_xact_id(),p_user,p_project,p_asset,p_publish,'arm_scheduler_publication');
  result:=scheduled_origin.arm_scheduler_publication(p_user,p_project,p_asset,p_expected,p_hash,p_publish,p_token);
  IF result AND EXISTS(SELECT 1 FROM scheduled_origin.admission WHERE tx=pg_current_xact_id())
    THEN RAISE EXCEPTION 'scheduled_origin_missing'; END IF;
  -- The original RPC may decline a conflicting slot without inserting anything.
  DELETE FROM scheduled_origin.admission WHERE tx=pg_current_xact_id();
  RETURN result;
END; $$;
REVOKE ALL ON FUNCTION public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz),
  public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.schedule_approved_publication(uuid,text,text,bigint,text,timestamptz),
  public.arm_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid) TO service_role;

CREATE FUNCTION scheduled_origin.freeze() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE rpc text; mode text;
BEGIN
  -- AFTER INSERT sees the final result of approval/version checks. A legacy
  -- insertion already converted to a review hold gets no provenance.
  IF NEW.status NOT IN ('pending','publishing') THEN RETURN NEW; END IF;
  DELETE FROM scheduled_origin.admission a
    WHERE a.tx=pg_current_xact_id() AND a.user_id=NEW.user_id AND a.project_id=NEW.project_id
      AND a.asset_id=NEW.asset_id AND a.publish_at=NEW.publish_at RETURNING a.source INTO rpc;
  IF NOT FOUND OR NEW.status<>'pending' THEN RAISE EXCEPTION 'scheduled_origin_missing'; END IF;
  SELECT scheduled_origin.preparation(e.data->'autoScheduler') INTO STRICT mode
    FROM public.workspace_entities e WHERE e.user_id=NEW.user_id AND e.collection='projects'
      AND e.entity_id=NEW.project_id;
  IF rpc='arm_scheduler_publication' AND (mode IS DISTINCT FROM 'autopilot' OR EXISTS(
      SELECT 1 FROM public.project_scheduler_control c WHERE c.user_id=NEW.user_id
      AND c.project_id=NEW.project_id AND c.engine='paused'))
    THEN RAISE EXCEPTION 'scheduled_origin_disabled'; END IF;
  INSERT INTO scheduled_origin.booking VALUES
    (NEW.id,NEW.user_id,NEW.project_id,NEW.asset_id,NEW.publish_at,rpc,mode);
  RETURN NEW;
END; $$;
CREATE TRIGGER scheduled_origin_freeze AFTER INSERT ON public.scheduled_publishes
  FOR EACH ROW EXECUTE FUNCTION scheduled_origin.freeze();

CREATE FUNCTION scheduled_origin.guard_queue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF EXISTS(SELECT 1 FROM scheduled_origin.booking WHERE queue_id=OLD.id) THEN
    IF (NEW.id,NEW.user_id,NEW.project_id,NEW.asset_id,NEW.publish_at) IS DISTINCT FROM
        (OLD.id,OLD.user_id,OLD.project_id,OLD.asset_id,OLD.publish_at)
      THEN RAISE EXCEPTION 'scheduled_origin_identity_changed'; END IF;
    IF NEW.status IN ('pending','publishing') AND OLD.status NOT IN ('pending','publishing')
      THEN RAISE EXCEPTION 'scheduled_origin_spent'; END IF;
  ELSIF NEW.status IN ('pending','publishing') THEN RAISE EXCEPTION 'scheduled_origin_missing';
  END IF;
  RETURN NEW;
END; $$;
CREATE TRIGGER scheduled_origin_guard BEFORE UPDATE ON public.scheduled_publishes
  FOR EACH ROW EXECUTE FUNCTION scheduled_origin.guard_queue();

-- Re-enabling automation does not silently re-authorize an older automatic slot.
-- No prior queue, approval, content, or workspace record is modified here.
CREATE FUNCTION scheduled_origin.withdraw() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE project text;
BEGIN
  IF TG_TABLE_NAME='workspace_entities' THEN
    IF scheduled_origin.preparation(NEW.data->'autoScheduler')='autopilot' THEN RETURN NEW; END IF;
    project:=NEW.entity_id;
  ELSE
    IF NEW.engine<>'paused' THEN RETURN NEW; END IF;
    project:=NEW.project_id;
  END IF;
  INSERT INTO scheduled_origin.withdrawal(queue_id)
    SELECT b.queue_id FROM scheduled_origin.booking b
    JOIN public.scheduled_publishes q ON q.id=b.queue_id
    WHERE b.user_id=NEW.user_id AND b.project_id=project AND b.source='arm_scheduler_publication'
      AND q.status IN ('pending','publishing')
    ON CONFLICT DO NOTHING;
  RETURN NEW;
END; $$;
CREATE TRIGGER scheduled_origin_project AFTER UPDATE OF data ON public.workspace_entities
  FOR EACH ROW WHEN (NEW.collection='projects' AND
    (NEW.data->'autoScheduler') IS DISTINCT FROM (OLD.data->'autoScheduler'))
  EXECUTE FUNCTION scheduled_origin.withdraw();
CREATE TRIGGER scheduled_origin_engine AFTER INSERT OR UPDATE OF engine ON public.project_scheduler_control
  FOR EACH ROW EXECUTE FUNCTION scheduled_origin.withdraw();

-- begin_publication_evidence already holds the workspace lock. Read the actual
-- publishing row under lock, then check the frozen facts at the last database
-- admission point. A refusal rolls back the receipt and send hold atomically.
CREATE FUNCTION scheduled_origin.check_evidence() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b scheduled_origin.booking%ROWTYPE; current_mode text;
BEGIN
  IF NEW.snapshot ? 'scheduledOrigin' THEN RAISE EXCEPTION 'scheduled_origin_supplied'; END IF;
  IF NOT (NEW.snapshot ? 'scheduledQueueId') THEN
    IF EXISTS(SELECT 1 FROM public.scheduled_publishes q WHERE q.user_id=NEW.user_id
       AND q.project_id=NEW.project_id AND q.asset_id=NEW.asset_id AND q.status='publishing')
      THEN RAISE EXCEPTION 'scheduled_origin_claim_required'; END IF;
    RETURN NEW;
  END IF;
  SELECT o.* INTO b FROM scheduled_origin.booking o
    JOIN public.scheduled_publishes q ON q.id=o.queue_id
    WHERE q.id=(NEW.snapshot->>'scheduledQueueId')::uuid AND q.status='publishing'
      AND q.user_id=NEW.user_id AND q.project_id=NEW.project_id AND q.asset_id=NEW.asset_id
      AND (o.user_id,o.project_id,o.asset_id,o.publish_at)=(q.user_id,q.project_id,q.asset_id,q.publish_at)
    FOR UPDATE OF q;
  IF NOT FOUND THEN RAISE EXCEPTION 'scheduled_origin_claim_changed'; END IF;
  IF b.source='arm_scheduler_publication' THEN
    SELECT scheduled_origin.preparation(e.data->'autoScheduler') INTO current_mode
      FROM public.workspace_entities e WHERE e.user_id=b.user_id AND e.collection='projects'
        AND e.entity_id=b.project_id;
    IF b.saved_mode IS DISTINCT FROM 'autopilot' OR current_mode IS DISTINCT FROM 'autopilot'
      OR EXISTS(SELECT 1 FROM scheduled_origin.withdrawal WHERE queue_id=b.queue_id)
      OR EXISTS(SELECT 1 FROM public.project_scheduler_control c WHERE c.user_id=b.user_id
        AND c.project_id=b.project_id AND c.engine='paused')
      THEN RAISE EXCEPTION 'scheduled_origin_withdrawn'; END IF;
  END IF;
  NEW.snapshot:=NEW.snapshot || jsonb_build_object('scheduledOrigin',
    jsonb_build_object('admission',b.source,'savedPreparation',b.saved_mode));
  RETURN NEW;
END; $$;
CREATE TRIGGER scheduled_origin_evidence BEFORE INSERT ON public.publication_evidence
  FOR EACH ROW EXECUTE FUNCTION scheduled_origin.check_evidence();
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA scheduled_origin FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
