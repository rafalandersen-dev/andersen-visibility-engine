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

-- Separate synthetic extension. No production installation or automatic publication.
DO $$ BEGIN
 IF slot_transition.enforcing() IS NOT TRUE OR pg_catalog.to_regclass('review_trial.contexts') IS NULL
 OR EXISTS(SELECT 1 FROM public.scheduled_publishes)
 OR EXISTS(SELECT 1 FROM public.publication_approvals)
 THEN RAISE EXCEPTION 'empty_context_fixture_required'; END IF;
END; $$;

CREATE FUNCTION review_trial.reject_handle() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF NEW.snapshot ?| ARRAY['contextId','reviewContext','reviewContextId','reviewHandle']
 THEN RAISE EXCEPTION 'review_reserved'; END IF;
 RETURN NEW;
END; $$;
CREATE TRIGGER review_forbid_handle BEFORE INSERT ON public.publication_evidence
 FOR EACH ROW EXECUTE FUNCTION review_trial.reject_handle();
REVOKE ALL ON FUNCTION review_trial.reject_handle() FROM PUBLIC,anon,authenticated,service_role;

-- The locked preview distinguishes the existing generic grant (can withdraw)
-- from actual Review eligibility (can schedule). It creates no editorial save.
REVOKE ALL ON FUNCTION public.open_owner_review_trial(uuid,text,text,bigint,text),
 public.decide_owner_review_trial(uuid,text,text,bigint,text,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
-- Reading a badge never opens a preview or authorizes delivery.
CREATE FUNCTION public.read_editor_review_trial(p_user uuid,p_project text,p_asset text,p_expected bigint,p_hash text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
 IF p_expected IS NULL OR p_expected IS DISTINCT FROM (SELECT rev FROM public.workspace_meta WHERE user_id=p_user)
 THEN RAISE EXCEPTION 'review_context_changed'; END IF;
 RETURN EXISTS(
   SELECT 1 FROM review_trial.generation g
   JOIN review_trial.decision d ON d.epoch=g.epoch AND (d.user_id,d.project_id,d.asset_id)=(g.user_id,g.project_id,g.asset_id)
   JOIN public.publication_approvals r ON (r.user_id,r.project_id,r.asset_id)=(g.user_id,g.project_id,g.asset_id)
   JOIN auth.users u ON u.id=g.user_id AND u.deleted_at IS NULL AND (u.banned_until IS NULL OR u.banned_until<=clock_timestamp())
   WHERE (g.user_id,g.project_id,g.asset_id)=(p_user,p_project,p_asset)
     AND d.version_hash=p_hash AND r.approved AND r.version_hash=p_hash
     AND r.delegate_actor_id IS NOT DISTINCT FROM (CASE WHEN d.kind='delegate' THEN d.actor_id END)
     AND r.delegate_membership_revision IS NOT DISTINCT FROM d.membership_revision
     AND r.delegate_policy_revision IS NOT DISTINCT FROM d.policy_revision
     AND d.after_review IS NOT DISTINCT FROM review_trial.latest(p_user,p_project,p_asset)
     AND d.target=review_trial.dispatch(p_user,p_project,p_asset)
     AND public.read_publication_approval(p_user,p_project,p_asset,p_hash)
 );
END; $$;
REVOKE ALL ON FUNCTION public.read_editor_review_trial(uuid,text,text,bigint,text) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.read_editor_review_trial(uuid,text,text,bigint,text) TO service_role;
CREATE FUNCTION public.preview_editor_review_trial(p_user uuid,p_project text,p_asset text,p_expected bigint,p_hash text)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE handle uuid; granted boolean; ready boolean:=false; binding slot_transition.binding;
 ctx review_trial.contexts; inspection jsonb;
BEGIN
 handle:=public.open_owner_review_trial(p_user,p_project,p_asset,p_expected,p_hash);
 granted:=public.read_publication_approval(p_user,p_project,p_asset,p_hash);
 IF granted AND EXISTS(
 SELECT 1 FROM review_trial.contexts c JOIN review_trial.decision d ON d.epoch=c.prior
 WHERE c.context_id=handle AND (d.user_id,d.project_id,d.asset_id,d.version_hash,d.target)
  =(c.user_id,c.project_id,c.asset_id,c.version_hash,c.target)
  AND d.after_review IS NOT DISTINCT FROM c.after_review) THEN
  binding.user_id:=p_user; binding.project_id:=p_project; binding.asset_id:=p_asset;
  binding.version_hash:=p_hash; binding.target:=review_trial.dispatch(p_user,p_project,p_asset);
  ready:=review_trial.require_decision(binding,NULL) IS NOT NULL;
 END IF;
 SELECT * INTO STRICT ctx FROM review_trial.contexts WHERE context_id=handle AND user_id=p_user
  AND project_id=p_project AND asset_id=p_asset;
 IF ctx.after_review IS NOT NULL THEN
  SELECT jsonb_build_object('decision',i.decision,'checkedAt',i.checked_at)
   INTO STRICT inspection FROM (
    SELECT decision,checked_at FROM public.publication_send_reviews
     WHERE user_id=p_user AND project_id=p_project AND asset_id=p_asset AND review_id=ctx.after_review
    UNION ALL
    SELECT 'verified_absent'::text,checked_at FROM public.publication_absence_reviews
     WHERE user_id=p_user AND project_id=p_project AND asset_id=p_asset AND review_id=ctx.after_review
   ) i;
 END IF;
 RETURN jsonb_build_object('contextId',handle,'approved',granted,'reviewReady',ready,
   'inspection',inspection,'expiresAt',ctx.expires_at);
END; $$;
CREATE FUNCTION public.commit_editor_review_trial(p_user uuid,p_project text,p_asset text,p_expected bigint,p_hash text,
 p_context uuid,p_approved boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE item public.workspace_entities; task public.workspace_entities; asset jsonb; job jsonb;
 linked text; changes jsonb; revised bigint; before_target jsonb; approval_epoch uuid;
BEGIN
 PERFORM public.assert_knowledge_project(p_user,p_project,true);
 SELECT * INTO item FROM public.workspace_entities WHERE user_id=p_user AND collection='content' AND entity_id=p_asset FOR UPDATE NOWAIT;
 IF NOT FOUND OR item.data->>'projectId' IS DISTINCT FROM p_project OR item.data->>'id' IS DISTINCT FROM p_asset
 OR coalesce(item.data->>'status','') NOT IN ('Approved','Draft','In Review','Rejected','Exported')
 THEN RAISE EXCEPTION 'review_asset_changed'; END IF;
 before_target:=review_trial.dispatch(p_user,p_project,p_asset);
 linked:=coalesce(item.data->>'opportunityId',item.data->>'sourceOpportunityId');
 IF linked IS NOT NULL THEN
  -- Lock only a single, unambiguous task that belongs to this article and
  -- project. Never follow a conflicting fallback into another task.
  SELECT * INTO task FROM public.workspace_entities
   WHERE user_id=p_user AND collection='opportunities' AND entity_id=linked
    AND btrim(linked)<>'' AND data->'id'=to_jsonb(linked) AND data->'projectId'=to_jsonb(p_project)
    AND NOT EXISTS(SELECT 1 FROM public.workspace_entities alt WHERE alt.user_id=p_user
      AND alt.collection='opportunities' AND alt.entity_id<>linked AND alt.data->>'id'=linked)
    AND (item.data->>'opportunityId' IS NULL OR item.data->'opportunityId'=to_jsonb(linked))
    AND (item.data->>'sourceOpportunityId' IS NULL OR item.data->'sourceOpportunityId'=to_jsonb(linked))
    AND (data->>'currentContentAssetId' IS NULL OR data->'currentContentAssetId'=to_jsonb(p_asset))
    AND data->>'status' IN ('captured','prioritized','scheduled','drafting','in_review','approved','published')
   FOR UPDATE NOWAIT;
  IF NOT FOUND THEN
   -- Only withdrawal of a current grant can proceed without its task.
   -- The locked context, exact hash, expiry, actor and revision still have
   -- to pass decide_owner_review_trial below. Never infer a fresh approval.
   IF p_approved IS NOT FALSE OR public.read_publication_approval(p_user,p_project,p_asset,p_hash) IS NOT TRUE
    THEN RAISE EXCEPTION 'review_link_changed'; END IF;
   linked:=NULL;
  END IF;
 END IF;
 IF public.decide_owner_review_trial(p_user,p_project,p_asset,p_expected,p_hash,p_context,p_approved) IS NOT TRUE
 THEN RAISE EXCEPTION 'review_decision_failed'; END IF;
 SELECT epoch INTO STRICT approval_epoch FROM review_trial.generation WHERE user_id=p_user AND project_id=p_project AND asset_id=p_asset;
 -- A status-only save leaves the reviewed text, schedule, image and live IDs intact.
 asset:=item.data||jsonb_build_object('status',CASE WHEN p_approved THEN 'Approved' ELSE 'In Review' END,
   'updatedAt',to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'));
 changes:=jsonb_build_array(jsonb_build_object('collection','content','entity_id',p_asset,'ord',item.ord,
  'expected_data',item.data,'data',asset));
 IF linked IS NOT NULL THEN
  job:=task.data;
  IF job->>'status'<>'published' THEN
   job:=task.data||jsonb_build_object('status',CASE WHEN p_approved THEN 'approved' ELSE 'in_review' END,'currentContentAssetId',p_asset);
   changes:=changes||jsonb_build_array(jsonb_build_object('collection','opportunities','entity_id',linked,'ord',task.ord,'data',job));
  END IF;
 END IF;
 revised:=public.apply_workspace_entity_batch(p_user,changes,'[]'::jsonb,'{}'::jsonb,p_expected);
 IF revised IS DISTINCT FROM p_expected+1 OR (SELECT rev FROM public.workspace_meta WHERE user_id=p_user) IS DISTINCT FROM revised
 OR (SELECT data FROM public.workspace_entities WHERE user_id=p_user AND collection='content' AND entity_id=p_asset) IS DISTINCT FROM asset
 OR (linked IS NOT NULL AND (SELECT data FROM public.workspace_entities WHERE user_id=p_user AND collection='opportunities' AND entity_id=linked) IS DISTINCT FROM job)
 OR public.read_publication_approval(p_user,p_project,p_asset,p_hash) IS DISTINCT FROM p_approved
 OR review_trial.dispatch(p_user,p_project,p_asset) IS DISTINCT FROM before_target
 OR (p_approved AND NOT EXISTS(SELECT 1 FROM review_trial.generation g JOIN review_trial.decision d USING(epoch)
  WHERE g.user_id=p_user AND g.project_id=p_project AND g.asset_id=p_asset AND g.epoch=approval_epoch AND d.kind='owner'))
 THEN RAISE EXCEPTION 'review_editor_unconfirmed'; END IF;
 RETURN true;
END; $$;
REVOKE ALL ON FUNCTION public.preview_editor_review_trial(uuid,text,text,bigint,text),
 public.commit_editor_review_trial(uuid,text,text,bigint,text,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.preview_editor_review_trial(uuid,text,text,bigint,text),
 public.commit_editor_review_trial(uuid,text,text,bigint,text,uuid,boolean) TO service_role;
COMMIT;
