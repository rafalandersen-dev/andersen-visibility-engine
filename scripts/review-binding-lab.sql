-- Private transaction experiment only. Never include this file in migrations.
-- The test runner must own a freshly initialized, disposable cluster or use
-- in-memory PGlite. These identity checks supplement that isolation. Install
-- only from the session that created the ordinary temporary marker table.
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

DO $$ BEGIN
 IF slot_transition.enforcing() IS NOT TRUE OR NOT EXISTS(
  SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='public.publication_evidence'::regclass
  AND tgname='transition_receipt' AND tgenabled IN ('O','A'))
  OR EXISTS(SELECT 1 FROM public.scheduled_publishes)
  OR EXISTS(SELECT 1 FROM public.publication_approvals)
 THEN RAISE EXCEPTION 'empty_active_fixture_required'; END IF;
END; $$;

CREATE SCHEMA review_trial;
REVOKE ALL ON SCHEMA review_trial FROM PUBLIC,anon,authenticated,service_role;
-- A second grant write in one transaction can recheck the parent FK. Defer
-- this one reference to commit so a direct grant writer does not take a key
-- share on the workspace ahead of the normal workspace-first lock sequence.
CREATE TABLE review_trial.generation (
 user_id uuid REFERENCES public.workspace_meta(user_id) ON DELETE CASCADE DEFERRABLE INITIALLY DEFERRED,
 project_id text, asset_id text, epoch uuid NOT NULL UNIQUE,
 PRIMARY KEY(user_id,project_id,asset_id)
);
CREATE TABLE review_trial.decision (
 epoch uuid PRIMARY KEY, user_id uuid NOT NULL REFERENCES public.workspace_meta(user_id) ON DELETE CASCADE,
 project_id text NOT NULL, asset_id text NOT NULL, version_hash text NOT NULL,
 actor_id uuid NOT NULL, kind text NOT NULL CHECK(kind IN ('owner','delegate')),
 review_id uuid NOT NULL, after_review uuid, target jsonb NOT NULL,
 membership_revision bigint, policy_revision bigint,
 UNIQUE(user_id,review_id),
 CHECK ((kind='owner' AND actor_id=user_id AND membership_revision IS NULL AND policy_revision IS NULL)
 OR (kind='delegate' AND actor_id<>user_id AND membership_revision IS NOT NULL AND policy_revision IS NOT NULL))
);
CREATE TABLE review_trial.slot (
 queue_id uuid PRIMARY KEY REFERENCES slot_transition.binding(queue_id) ON DELETE CASCADE,
 epoch uuid NOT NULL REFERENCES review_trial.decision(epoch)
);
CREATE TABLE review_trial.admitted (
 user_id uuid, project_id text, attempt_id uuid,
 queue_id uuid NOT NULL, epoch uuid NOT NULL REFERENCES review_trial.decision(epoch),
 PRIMARY KEY (user_id,project_id,attempt_id),
 FOREIGN KEY (user_id,project_id,attempt_id) REFERENCES public.publication_evidence(user_id,project_id,id) ON DELETE CASCADE
);
ALTER TABLE review_trial.generation ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_trial.decision ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_trial.slot ENABLE ROW LEVEL SECURITY;
ALTER TABLE review_trial.admitted ENABLE ROW LEVEL SECURITY;

-- Every write invalidates the previous decision even at identical hash and time.
-- Keep a tombstone on grant deletion. Never promote old, scheduled or generic approvals.
CREATE FUNCTION review_trial.rotate() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE u uuid; p text; a text;
BEGIN
 IF TG_OP='DELETE' THEN
  u:=OLD.user_id; p:=OLD.project_id; a:=OLD.asset_id;
 ELSE
  u:=NEW.user_id; p:=NEW.project_id; a:=NEW.asset_id;
 END IF;
 IF TG_TABLE_NAME IN ('publication_send_reviews','publication_absence_reviews') THEN
  IF EXISTS(SELECT 1 FROM review_trial.decision WHERE user_id=u AND review_id=NEW.review_id)
  OR EXISTS(SELECT 1 FROM public.project_team_approval_history WHERE owner_id=u AND review_id=NEW.review_id)
  OR (TG_TABLE_NAME='publication_send_reviews' AND EXISTS(SELECT 1 FROM public.publication_absence_reviews WHERE user_id=u AND review_id=NEW.review_id))
  OR (TG_TABLE_NAME='publication_absence_reviews' AND EXISTS(SELECT 1 FROM public.publication_send_reviews WHERE user_id=u AND review_id=NEW.review_id))
  THEN RAISE EXCEPTION 'review_id_reused'; END IF;
 END IF;
 IF EXISTS(SELECT 1 FROM public.workspace_meta WHERE user_id=u) THEN
  INSERT INTO review_trial.generation VALUES(u,p,a,pg_catalog.gen_random_uuid())
  ON CONFLICT (user_id,project_id,asset_id) DO UPDATE SET epoch=excluded.epoch;
 END IF;
 RETURN NULL;
END; $$;
CREATE TRIGGER review_rotate AFTER INSERT OR UPDATE OR DELETE ON public.publication_approvals
 FOR EACH ROW EXECUTE FUNCTION review_trial.rotate();
CREATE TRIGGER review_inspected AFTER INSERT ON public.publication_send_reviews
 FOR EACH ROW EXECUTE FUNCTION review_trial.rotate();
CREATE TRIGGER review_inspected AFTER INSERT ON public.publication_absence_reviews
 FOR EACH ROW EXECUTE FUNCTION review_trial.rotate();

CREATE FUNCTION review_trial.latest(u uuid,p text,a text) RETURNS uuid LANGUAGE plpgsql SET search_path='' AS $$
DECLARE ids uuid[];
BEGIN
 SELECT array_agg(review_id) INTO ids FROM (
  SELECT review_id,recorded_at FROM public.publication_send_reviews WHERE user_id=u AND project_id=p AND asset_id=a
  UNION ALL
  SELECT review_id,recorded_at FROM public.publication_absence_reviews WHERE user_id=u AND project_id=p AND asset_id=a
  ORDER BY recorded_at DESC FETCH FIRST 1 ROW WITH TIES
 ) r;
 IF cardinality(ids)>1 THEN RAISE EXCEPTION 'ambiguous_inspection'; END IF;
 RETURN ids[1];
END; $$;
CREATE FUNCTION review_trial.dispatch(u uuid,p text,a text) RETURNS jsonb LANGUAGE sql SET search_path='' AS $$
 SELECT public.publication_dispatch_binding(c.data,e.data)
 FROM public.workspace_entities c JOIN public.workspace_entities e ON e.user_id=c.user_id
 WHERE c.user_id=u AND c.collection='content' AND c.entity_id=a AND c.data->>'projectId'=p
 AND e.collection='projects' AND e.entity_id=p
$$;
CREATE FUNCTION review_trial.account(u uuid) RETURNS void LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
 PERFORM 1 FROM auth.users WHERE id=u AND deleted_at IS NULL
 AND (banned_until IS NULL OR banned_until<=clock_timestamp()) FOR SHARE NOWAIT;
 IF NOT FOUND THEN RAISE EXCEPTION 'review_account_unavailable'; END IF;
END; $$;

-- Lab contract only. The authenticated owner handler must verify the exact
-- reviewed content and destination on the server. No general scheduler access.
CREATE FUNCTION public.record_owner_publication_review_v1(p_user uuid,p_project text,p_asset text,p_expected bigint,
 p_hash text,p_review uuid,p_prior uuid,p_after_review uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE prior uuid; fresh uuid;
BEGIN
 PERFORM public.assert_knowledge_project(p_user,p_project,true);
 PERFORM review_trial.account(p_user);
 PERFORM 1 FROM public.publication_approvals WHERE user_id=p_user AND project_id=p_project AND asset_id=p_asset FOR UPDATE NOWAIT;
 SELECT epoch INTO prior FROM review_trial.generation
 WHERE user_id=p_user AND project_id=p_project AND asset_id=p_asset FOR UPDATE NOWAIT;
 IF p_review IS NULL OR prior IS DISTINCT FROM p_prior
 OR p_after_review IS DISTINCT FROM review_trial.latest(p_user,p_project,p_asset)
 OR EXISTS(SELECT 1 FROM public.project_team_approval_history WHERE owner_id=p_user AND review_id=p_review)
 OR EXISTS(SELECT 1 FROM review_trial.decision WHERE user_id=p_user AND review_id=p_review)
 OR EXISTS(SELECT 1 FROM public.publication_send_reviews WHERE user_id=p_user AND review_id=p_review)
 OR EXISTS(SELECT 1 FROM public.publication_absence_reviews WHERE user_id=p_user AND review_id=p_review)
 THEN RAISE EXCEPTION 'review_decision_changed'; END IF;
 IF public.set_publication_approval(p_user,p_project,p_asset,p_expected,p_hash,true) IS NOT TRUE
 THEN RAISE EXCEPTION 'review_unavailable'; END IF;
 SELECT epoch INTO STRICT fresh FROM review_trial.generation
 WHERE user_id=p_user AND project_id=p_project AND asset_id=p_asset;
 IF fresh IS NOT DISTINCT FROM prior THEN RAISE EXCEPTION 'review_generation_unchanged'; END IF;
 INSERT INTO review_trial.decision VALUES(fresh,p_user,p_project,p_asset,p_hash,p_user,'owner',
  p_review,p_after_review,review_trial.dispatch(p_user,p_project,p_asset),NULL,NULL);
 RETURN true;
END; $$;
REVOKE ALL ON FUNCTION public.record_owner_publication_review_v1(uuid,text,text,bigint,text,uuid,uuid,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.record_owner_publication_review_v1(uuid,text,text,bigint,text,uuid,uuid,uuid) TO service_role;

-- A delegate preserving another actor's grant does not establish a new decision.
CREATE FUNCTION review_trial.team() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF EXISTS(SELECT 1 FROM review_trial.decision WHERE user_id=NEW.owner_id AND review_id=NEW.review_id)
 OR EXISTS(SELECT 1 FROM public.publication_send_reviews WHERE user_id=NEW.owner_id AND review_id=NEW.review_id)
 OR EXISTS(SELECT 1 FROM public.publication_absence_reviews WHERE user_id=NEW.owner_id AND review_id=NEW.review_id)
 THEN RAISE EXCEPTION 'review_id_reused'; END IF;
 IF NOT NEW.approved OR NEW.actor_id=NEW.owner_id
 OR review_trial.latest(NEW.owner_id,NEW.project_id,NEW.asset_id) IS NOT NULL THEN RETURN NULL; END IF;
 INSERT INTO review_trial.decision
 SELECT g.epoch,g.user_id,g.project_id,g.asset_id,NEW.version_hash,NEW.actor_id,'delegate',NEW.review_id,
 NULL,review_trial.dispatch(g.user_id,g.project_id,g.asset_id),NEW.membership_revision,NEW.policy_revision
 FROM review_trial.generation g JOIN public.publication_approvals r USING(user_id,project_id,asset_id)
 WHERE (g.user_id,g.project_id,g.asset_id)=(NEW.owner_id,NEW.project_id,NEW.asset_id)
 AND r.approved AND r.version_hash=NEW.version_hash AND r.delegate_actor_id=NEW.actor_id
 AND r.delegate_membership_revision=NEW.membership_revision AND r.delegate_policy_revision=NEW.policy_revision
 AND public.read_publication_approval(g.user_id,g.project_id,g.asset_id,r.version_hash);
 RETURN NULL;
END; $$;
CREATE TRIGGER review_team AFTER INSERT ON public.project_team_approval_history
 FOR EACH ROW EXECUTE FUNCTION review_trial.team();

CREATE FUNCTION review_trial.require_decision(b slot_transition.binding, expected uuid) RETURNS uuid
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE d review_trial.decision; r public.publication_approvals; current_epoch uuid;
BEGIN
 SELECT * INTO r FROM public.publication_approvals
 WHERE (user_id,project_id,asset_id)=(b.user_id,b.project_id,b.asset_id) FOR SHARE NOWAIT;
 SELECT epoch INTO current_epoch FROM review_trial.generation
 WHERE (user_id,project_id,asset_id)=(b.user_id,b.project_id,b.asset_id) FOR SHARE NOWAIT;
 IF expected IS NOT NULL AND current_epoch IS DISTINCT FROM expected THEN RAISE EXCEPTION 'review_decision_changed'; END IF;
 SELECT * INTO d FROM review_trial.decision WHERE epoch=current_epoch FOR SHARE NOWAIT;
 IF NOT FOUND OR (d.user_id,d.project_id,d.asset_id,d.version_hash,d.target)
 IS DISTINCT FROM (b.user_id,b.project_id,b.asset_id,b.version_hash,b.target)
 OR d.after_review IS DISTINCT FROM review_trial.latest(b.user_id,b.project_id,b.asset_id)
 OR d.target IS DISTINCT FROM review_trial.dispatch(b.user_id,b.project_id,b.asset_id)
 OR r.delegate_actor_id IS DISTINCT FROM (CASE WHEN d.kind='delegate' THEN d.actor_id END)
 OR r.delegate_membership_revision IS DISTINCT FROM d.membership_revision
 OR r.delegate_policy_revision IS DISTINCT FROM d.policy_revision
 THEN RAISE EXCEPTION 'review_human_required'; END IF;
 PERFORM review_trial.account(d.user_id);
 IF d.kind='delegate' THEN
  PERFORM 1 FROM public.project_team_members WHERE owner_id=d.user_id AND project_id=d.project_id AND actor_id=d.actor_id FOR SHARE NOWAIT;
  PERFORM 1 FROM public.project_team_approval_policy WHERE owner_id=d.user_id AND project_id=d.project_id FOR SHARE NOWAIT;
  PERFORM review_trial.account(d.actor_id);
 END IF;
 IF public.read_publication_approval(b.user_id,b.project_id,b.asset_id,b.version_hash) IS NOT TRUE
 THEN RAISE EXCEPTION 'review_human_required'; END IF;
 RETURN current_epoch;
END; $$;
CREATE FUNCTION review_trial.pin() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NEW.saved_mode IS NULL THEN RAISE EXCEPTION 'review_mode_unknown'; END IF;
 IF NEW.saved_mode='review' THEN
  IF NEW.source<>'schedule_approved_publication' THEN RAISE EXCEPTION 'review_source_invalid'; END IF;
  INSERT INTO review_trial.slot VALUES(NEW.queue_id,review_trial.require_decision(NEW,NULL));
 END IF;
 RETURN NULL;
END; $$;
CREATE TRIGGER review_pin AFTER INSERT ON slot_transition.binding FOR EACH ROW EXECUTE FUNCTION review_trial.pin();

CREATE FUNCTION review_trial.admit() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE b slot_transition.binding; pinned uuid; mode_now text;
BEGIN
 IF NEW.snapshot ?| ARRAY['scheduledReview','approvalDecision','reviewEpoch','approvalEpoch','reviewDecision','actorId','approverId','approverKind','reviewId','approvedAt','reviewerId']
 THEN RAISE EXCEPTION 'review_reserved'; END IF;
 IF NOT (NEW.snapshot ? 'scheduledQueueId') THEN RETURN NULL; END IF;
 SELECT * INTO STRICT b FROM slot_transition.binding
 WHERE queue_id=(NEW.snapshot->>'scheduledQueueId')::uuid FOR SHARE NOWAIT;
 IF (b.user_id,b.project_id,b.asset_id,b.version_hash,b.target)
 IS DISTINCT FROM (NEW.user_id,NEW.project_id,NEW.asset_id,NEW.version_hash,NEW.snapshot#>'{destination,binding}')
 THEN RAISE EXCEPTION 'review_slot_changed'; END IF;
 SELECT slot_transition.preparation(data->'autoScheduler') INTO mode_now FROM public.workspace_entities
 WHERE user_id=b.user_id AND collection='projects' AND entity_id=b.project_id;
 IF mode_now IS NULL OR b.saved_mode IS NULL THEN RAISE EXCEPTION 'review_mode_unknown'; END IF;
 IF b.saved_mode='review' THEN
  SELECT epoch INTO pinned FROM review_trial.slot WHERE queue_id=b.queue_id FOR SHARE NOWAIT;
  IF pinned IS NULL THEN RAISE EXCEPTION 'review_rebook_required'; END IF;
  INSERT INTO review_trial.admitted VALUES(NEW.user_id,NEW.project_id,NEW.id,b.queue_id,
   review_trial.require_decision(b,pinned));
 ELSIF mode_now='review' THEN RAISE EXCEPTION 'review_rebook_required'; END IF;
 RETURN NULL;
END; $$;
CREATE TRIGGER review_admit AFTER INSERT ON public.publication_evidence FOR EACH ROW EXECUTE FUNCTION review_trial.admit();
REVOKE ALL ON ALL TABLES IN SCHEMA review_trial FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA review_trial FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
