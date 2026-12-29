-- Guarded fixture from 147642f45cea6c94913c7da3f03d98794dc60ddf. Never install on a shared database.
-- Isolated simulation. Old workers must be drained before this step.
-- Disallow a stale preflight decision. A writer racing this step wins or we
-- commit under the locks. Neither case starts a real job.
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
LOCK TABLE public.scheduled_publishes, public.publication_evidence,
 public.publication_send_reviews, public.publication_send_holds, public.workspace_entities,
 public.project_team_members,public.project_team_approval_policy, public.project_scheduler_control, slot_transition.binding, slot_transition.withdrawn
 IN SHARE ROW EXCLUSIVE MODE NOWAIT;
DO $$
DECLARE status slot_transition.readiness%ROWTYPE;
BEGIN
 IF slot_transition.enforcing() THEN RAISE EXCEPTION 'transition_already_active'; END IF;
 SELECT * INTO STRICT status FROM slot_transition.readiness;
 IF EXISTS(SELECT 1 FROM slot_transition.capture_error) THEN RAISE EXCEPTION 'transition_capture_error'; END IF;
 IF status.in_flight<>0 OR status.unresolved<>0 OR status.missing<>0 OR status.withdrawn<>0
   THEN RAISE EXCEPTION 'transition_not_ready'; END IF;
 IF EXISTS(SELECT 1 FROM (VALUES
   ('public.workspace_entities'::regclass,'withdraw_publication_approval'),
   ('public.workspace_entities'::regclass,'cancel_deleted_workspace_schedules'),
   ('public.workspace_entities'::regclass,'preserve_schedule_review_hold'),
   ('public.project_team_members'::regclass,'invalidate_project_team_approvals'),
   ('public.project_team_approval_policy'::regclass,'invalidate_project_team_approvals'),
   ('public.workspace_entities'::regclass,'transition_delete'),
   ('public.workspace_entities'::regclass,'transition_mode'),
   ('public.project_scheduler_control'::regclass,'transition_engine'),
   ('public.scheduled_publishes'::regclass,'hold_unapproved_scheduled_publish'),
   ('public.publication_evidence'::regclass,'publication_guard_outcome')
 ) expected(rel,trigger_name) WHERE NOT EXISTS (SELECT 1 FROM pg_trigger t WHERE
    t.tgrelid=expected.rel AND t.tgname=expected.trigger_name AND t.tgenabled IN ('A','O')))
   THEN RAISE EXCEPTION 'transition_incomplete_guards'; END IF;
END; $$;

CREATE OR REPLACE FUNCTION slot_transition.enforcing() RETURNS boolean
LANGUAGE sql STABLE SET search_path='' AS $$ SELECT true $$;

-- The existing boolean admission holds the workspace lock and inserts a
-- unique active asset only on true. Resolve its binding before either commits.
CREATE FUNCTION public.arm_identified_scheduler_publication(p_user uuid,p_project text,p_asset text,p_expected bigint,p_hash text,p_publish timestamptz,p_token uuid)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE admitted boolean; fresh_id uuid;
BEGIN
 admitted:=public.arm_scheduler_publication(p_user,p_project,p_asset,p_expected,p_hash,p_publish,p_token);
 IF admitted IS FALSE THEN RETURN NULL; END IF;
 BEGIN
  SELECT q.id INTO STRICT fresh_id
  FROM public.scheduled_publishes q JOIN slot_transition.binding b ON b.queue_id=q.id
  WHERE admitted IS TRUE AND q.status='pending'
    AND (q.user_id,q.project_id,q.asset_id,q.publish_at)=(p_user,p_project,p_asset,p_publish)
    AND (b.user_id,b.project_id,b.asset_id,b.publish_at)=(q.user_id,q.project_id,q.asset_id,q.publish_at)
    AND b.source='arm_scheduler_publication' AND b.saved_mode='autopilot' AND b.version_hash=p_hash
    AND NOT EXISTS(SELECT 1 FROM slot_transition.withdrawn w WHERE w.queue_id=q.id)
  FOR UPDATE OF q,b;
 EXCEPTION WHEN no_data_found OR too_many_rows THEN
  RAISE EXCEPTION 'transition_scheduler_identity_changed';
 END;
 RETURN fresh_id;
END; $$;
REVOKE ALL ON FUNCTION public.arm_identified_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.arm_identified_scheduler_publication(uuid,text,text,bigint,text,timestamptz,uuid) TO service_role;

-- Keep the existing fair-claim algorithm and its original ABI private.
-- A stale public worker cannot claim a job once the new caller takes over.
ALTER FUNCTION public.claim_scheduled_publishes(integer,integer) SET SCHEMA slot_transition;
REVOKE ALL ON FUNCTION slot_transition.claim_scheduled_publishes(integer,integer)
 FROM PUBLIC,anon,authenticated,service_role;
CREATE FUNCTION public.claim_bound_scheduled_publishes(batch_size integer DEFAULT 20,max_attempts integer DEFAULT 3)
RETURNS SETOF jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE q public.scheduled_publishes%ROWTYPE; b slot_transition.binding%ROWTYPE;
BEGIN
 FOR q IN SELECT * FROM slot_transition.claim_scheduled_publishes(batch_size,max_attempts) LOOP
   SELECT * INTO STRICT b FROM slot_transition.binding
   WHERE queue_id=q.id AND (user_id,project_id,asset_id,publish_at)=(q.user_id,q.project_id,q.asset_id,q.publish_at);
   IF q.status IS DISTINCT FROM 'publishing' OR q.claimed_at IS NULL THEN RAISE EXCEPTION 'transition_invalid_claim'; END IF;
   RETURN NEXT to_jsonb(q)||jsonb_build_object('approved_version_hash',b.version_hash,
     'approved_dispatch',jsonb_build_object('isUpdate',b.is_update));
 END LOOP;
END; $$;
REVOKE ALL ON FUNCTION public.claim_bound_scheduled_publishes(integer,integer)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.claim_bound_scheduled_publishes(integer,integer) TO service_role;

CREATE FUNCTION slot_transition.guard_queue() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF (NEW.id,NEW.user_id,NEW.project_id,NEW.asset_id,NEW.publish_at)
   IS DISTINCT FROM (OLD.id,OLD.user_id,OLD.project_id,OLD.asset_id,OLD.publish_at)
   THEN RAISE EXCEPTION 'transition_identity_changed'; END IF;
 IF NEW.status IN ('pending','publishing') AND (OLD.status NOT IN ('pending','publishing')
   OR NOT EXISTS(SELECT 1 FROM slot_transition.binding WHERE queue_id=NEW.id))
   THEN RAISE EXCEPTION 'transition_inactive'; END IF;
 IF OLD.status='publishing' AND NEW.status='publishing' AND NEW.claimed_at IS DISTINCT FROM OLD.claimed_at
   THEN RAISE EXCEPTION 'transition_replaced_claim'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER transition_queue BEFORE UPDATE ON public.scheduled_publishes
 FOR EACH ROW EXECUTE FUNCTION slot_transition.guard_queue();

-- The normal wrapper observes the row just after the original insert, so the
-- commit boundary is the first point that can check both records. Never allow
-- a legacy writer to poison a later multi-project batch with a missing binding.
CREATE FUNCTION slot_transition.guard_insert() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NEW.status='publishing' OR (NEW.status='pending' AND NOT EXISTS(
   SELECT 1 FROM slot_transition.binding WHERE queue_id=NEW.id
   AND (user_id,project_id,asset_id,publish_at)=(NEW.user_id,NEW.project_id,NEW.asset_id,NEW.publish_at)))
   THEN RAISE EXCEPTION 'transition_unbound_insert'; END IF;
 RETURN NULL;
END; $$;
CREATE CONSTRAINT TRIGGER transition_insert AFTER INSERT ON public.scheduled_publishes
 DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION slot_transition.guard_insert();

-- Recheck the locked claim, version, original destination, workspace and mode
-- in the same transaction that admits the send. No clock-based approximation.
CREATE FUNCTION slot_transition.guard_receipt() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b slot_transition.binding%ROWTYPE;
BEGIN
 IF NEW.snapshot ? 'scheduledOrigin' THEN RAISE EXCEPTION 'transition_supplied_origin'; END IF;
 IF NOT (NEW.snapshot ? 'scheduledQueueId') THEN
  IF NEW.snapshot ?| ARRAY['scheduledWorkspaceRevision','scheduledClaimedAt']
    OR EXISTS(SELECT 1 FROM public.scheduled_publishes WHERE user_id=NEW.user_id AND project_id=NEW.project_id
      AND asset_id=NEW.asset_id AND status='publishing')
    THEN RAISE EXCEPTION 'transition_claim_required'; END IF;
  RETURN NEW;
 END IF;
 IF NOT EXISTS(SELECT 1 FROM public.workspace_meta m WHERE m.user_id=NEW.user_id
   AND to_jsonb(m.rev)=NEW.snapshot->'scheduledWorkspaceRevision') THEN RAISE EXCEPTION 'transition_workspace_changed'; END IF;
 SELECT o.* INTO b FROM slot_transition.binding o JOIN public.scheduled_publishes q ON q.id=o.queue_id
 WHERE q.id=(NEW.snapshot->>'scheduledQueueId')::uuid AND q.status='publishing'
   AND q.claimed_at=(NEW.snapshot->>'scheduledClaimedAt')::timestamptz
   AND (q.user_id,q.project_id,q.asset_id)=(NEW.user_id,NEW.project_id,NEW.asset_id)
   AND (o.user_id,o.project_id,o.asset_id,o.publish_at)=(q.user_id,q.project_id,q.asset_id,q.publish_at)
   AND o.version_hash=NEW.version_hash AND o.target=NEW.snapshot#>'{destination,binding}' FOR UPDATE OF q;
 IF NOT FOUND THEN RAISE EXCEPTION 'transition_claim_changed'; END IF;
 IF EXISTS(SELECT 1 FROM slot_transition.withdrawn WHERE queue_id=b.queue_id)
    OR (b.source='arm_scheduler_publication' AND
      (NOT EXISTS(SELECT 1 FROM public.workspace_entities e WHERE e.user_id=b.user_id
       AND e.collection='projects' AND e.entity_id=b.project_id
       AND slot_transition.preparation(e.data->'autoScheduler')='autopilot')
       OR EXISTS(SELECT 1 FROM public.project_scheduler_control c WHERE c.user_id=b.user_id
          AND c.project_id=b.project_id AND c.engine='paused')))
    THEN RAISE EXCEPTION 'transition_withdrawn'; END IF;
 NEW.snapshot:=NEW.snapshot||jsonb_build_object('scheduledOrigin',
   jsonb_build_object('admission',b.source,'savedPreparation',b.saved_mode));
 RETURN NEW;
END; $$;
CREATE TRIGGER transition_receipt BEFORE INSERT ON public.publication_evidence
 FOR EACH ROW EXECUTE FUNCTION slot_transition.guard_receipt();
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA slot_transition FROM PUBLIC,anon,authenticated,service_role;
COMMIT;

