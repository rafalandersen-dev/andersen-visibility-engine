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
CREATE SCHEMA atomic_booking_lab;
REVOKE ALL ON SCHEMA atomic_booking_lab FROM PUBLIC, anon, authenticated;
GRANT USAGE ON SCHEMA atomic_booking_lab TO service_role;

-- The trusted service supplies the exact reviewed row, publication hash and
-- optional liveIdentity string. No browser assertion is a publication grant.
-- As in schedule-approval.server, validate both wire timestamps via instantKey
-- before converting them to timestamptz. SQL alone cannot recover the input's
-- original precision or whether it had an explicit offset after that cast.
CREATE FUNCTION atomic_booking_lab.commit_booking(
  action text, owner_id uuid, project text, article text, expected bigint,
  saved jsonb, prior_id uuid, prior_at timestamptz, prior_state text,
  requested timestamptz, version_hash text, destination text, lease uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  item public.workspace_entities%ROWTYPE;
  q public.scheduled_publishes%ROWTYPE;
  site jsonb;
  admitted jsonb;
  live boolean;
  revised bigint;
  mirror jsonb;
  actual jsonb;
BEGIN
  IF action IS NULL OR action NOT IN ('manual','automatic','cancel')
    OR expected IS NULL OR expected NOT BETWEEN 0 AND 9007199254740990
    OR owner_id IS NULL OR NULLIF(btrim(article),'') IS NULL
    OR jsonb_typeof(saved) IS DISTINCT FROM 'object' THEN RAISE EXCEPTION 'invalid_request'; END IF;
  PERFORM public.assert_knowledge_project(owner_id,project,true);
  IF expected IS DISTINCT FROM (SELECT rev FROM public.workspace_meta WHERE user_id=owner_id)
    THEN RAISE EXCEPTION 'stale_revision'; END IF;
  SELECT data INTO site FROM public.workspace_entities WHERE user_id=owner_id
    AND collection='projects' AND entity_id=project FOR UPDATE NOWAIT;
  SELECT * INTO item FROM public.workspace_entities WHERE user_id=owner_id
    AND collection='content' AND entity_id=article FOR UPDATE NOWAIT;
  IF site->>'id' IS DISTINCT FROM project OR item.data IS DISTINCT FROM saved
    OR saved->>'id' IS DISTINCT FROM article OR saved->>'projectId' IS DISTINCT FROM project
    OR EXISTS (SELECT 1 FROM public.workspace_entities e WHERE e.user_id=owner_id
       AND ((e.collection='content' AND e.data->>'id'=article AND e.entity_id<>article)
        OR (e.collection='projects' AND e.data->>'id'=project AND e.entity_id<>project)))
    THEN RAISE EXCEPTION 'snapshot_changed'; END IF;

  -- Old manual RPC cancels by owner + asset, so refuse even an unexpected
  -- project collision. Never use SKIP LOCKED to conclude the queue is empty.
  SELECT * INTO q FROM public.scheduled_publishes WHERE user_id=owner_id
    AND asset_id=article AND status IN ('pending','publishing','review_required') FOR UPDATE NOWAIT;
  IF FOUND THEN
    IF action='automatic' OR q.project_id<>project OR q.status='publishing'
      OR q.id IS DISTINCT FROM prior_id OR q.publish_at IS DISTINCT FROM prior_at
      OR q.status IS DISTINCT FROM prior_state OR saved->>'scheduledPublishStatus' IS DISTINCT FROM q.status
      OR coalesce(saved->>'scheduledPublishAt','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-](0[0-9]|1[0-5]):?[0-5][0-9])$'
      OR (saved->>'scheduledPublishAt')::timestamptz IS DISTINCT FROM q.publish_at
      OR (saved ? 'scheduledPublishQueueId' AND saved->>'scheduledPublishQueueId' IS DISTINCT FROM q.id::text)
      OR (saved ? 'scheduledPublishedUpdate' AND saved#>>'{scheduledPublishedUpdate,queueId}' IS DISTINCT FROM q.id::text)
      THEN RAISE EXCEPTION 'booking_changed'; END IF;
  ELSIF action='cancel' OR prior_id IS NOT NULL OR prior_at IS NOT NULL OR prior_state IS NOT NULL
    OR saved ?| ARRAY['scheduledPublishAt','scheduledPublishQueueId','scheduledPublishedUpdate']
    OR coalesce(saved->>'scheduledPublishStatus','') NOT IN ('','cancelled','failed','published')
    THEN RAISE EXCEPTION 'booking_changed';
  END IF;

  mirror := saved - ARRAY['scheduledPublishAt','scheduledPublishQueueId','scheduledPublishStatus',
                           'scheduledPublishedUpdate','scheduledPublishError','sourceHeldPublishAt'];
  IF action='cancel' THEN
    IF requested IS NOT NULL OR version_hash IS NOT NULL OR destination IS NOT NULL OR lease IS NOT NULL
      THEN RAISE EXCEPTION 'invalid_cancel'; END IF;
    UPDATE public.scheduled_publishes SET status='cancelled',updated_at=clock_timestamp()
      WHERE user_id=owner_id AND project_id=project AND asset_id=article AND id=prior_id
        AND status=prior_state AND publish_at=prior_at RETURNING * INTO STRICT q;
  ELSE
    IF version_hash IS NULL OR version_hash !~ '^[0-9a-f]{64}$' OR requested IS NULL
      OR NOT isfinite(requested) OR coalesce(site->>'publishMode','') NOT IN ('manualLive','autoPublishApproved')
      THEN RAISE EXCEPTION 'invalid_booking'; END IF;
    live := coalesce(saved->>'livePublishStatus','')='published' OR
      (coalesce(saved->>'livePublishStatus','')='failed' AND
       (concat(saved->>'liveUrl', saved->>'wordpressPostId', saved->>'shopifyArticleGid')<>''
        OR (coalesce(saved->>'livePublishedAt','')<>'' AND coalesce(saved->>'publishExternalId','')<>'')));
    IF live IS DISTINCT FROM (destination IS NOT NULL) THEN RAISE EXCEPTION 'missing_or_unexpected_identity'; END IF;
    IF live AND (
      concat(saved->>'liveUrl',saved->>'publishExternalId',saved->>'wordpressPostId',saved->>'shopifyArticleGid')=''
      OR (site->>'connectorType'='wordpress' AND coalesce((saved->>'wordpressPostId')::bigint,0)<=0)
      OR (site->>'connectorType'='shopify' AND coalesce(btrim(saved->>'shopifyArticleGid'),'')='')
      OR destination::jsonb IS DISTINCT FROM jsonb_build_array(
        coalesce(saved->>'publishPlatform',''),coalesce(saved->>'liveUrl',''),
        coalesce(saved->>'publishExternalId',''),coalesce(nullif(saved->'wordpressPostId','null'::jsonb),'""'::jsonb),
        coalesce(saved->>'wordpressPostType',''),coalesce(saved->>'shopifyArticleGid',''),
        coalesce(nullif(saved->>'publishSlug',''),saved->>'slug',''),coalesce(saved->>'publishDestinationType','')))
      THEN RAISE EXCEPTION 'wrong_destination'; END IF;
    IF action='automatic' THEN
      IF live OR saved ?| ARRAY['sourceHeldPublishAt','scheduledPublishStatus','scheduledUpdateFailure']
        OR coalesce(saved->>'livePublishStatus','notPublished')<>'notPublished'
        OR coalesce(saved->>'liveUrl','')<>''
        OR coalesce(saved->>'autoSchedulerPlannedAt','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-](0[0-9]|1[0-5]):?[0-5][0-9])$'
        OR (saved->>'autoSchedulerPlannedAt')::timestamptz IS DISTINCT FROM requested
        THEN RAISE EXCEPTION 'not_a_fresh_draft'; END IF;
      PERFORM 1 FROM public.auto_scheduler_leases WHERE user_id=owner_id AND project_id=project
        AND token=lease AND status='active' AND lease_until>clock_timestamp() FOR UPDATE NOWAIT;
      IF NOT FOUND THEN RAISE EXCEPTION 'lease_not_active'; END IF;
      IF public.arm_scheduler_publication(owner_id,project,article,expected,version_hash,requested,lease)
        IS DISTINCT FROM true THEN RAISE EXCEPTION 'automatic_refused'; END IF;
    ELSE
      IF lease IS NOT NULL THEN RAISE EXCEPTION 'invalid_manual'; END IF;
      admitted := public.schedule_approved_publication(owner_id,project,article,expected,version_hash,requested);
    END IF;
    -- The prior row was locked before the call. Only this transaction can see
    -- its new uncommitted pending row. Capture its real UUID even for boolean arm.
    SELECT * INTO STRICT q FROM public.scheduled_publishes WHERE user_id=owner_id AND project_id=project
      AND asset_id=article AND status='pending' AND publish_at=requested AND attempts=0
      AND claimed_at IS NULL AND published_at IS NULL FOR UPDATE NOWAIT;
    IF action='manual' AND admitted IS DISTINCT FROM to_jsonb(q) THEN RAISE EXCEPTION 'booking_result_changed'; END IF;
    -- Only a committed replacement retires the prior incident on the article.
    -- The failed queue row and any recorded receipts remain unchanged.
    mirror := mirror - 'scheduledUpdateFailure';
    mirror := mirror || jsonb_build_object('scheduledPublishQueueId',q.id,
      'scheduledPublishAt',q.publish_at,'scheduledPublishStatus',q.status);
    IF live THEN
      mirror := mirror || jsonb_build_object('scheduledPublishedUpdate',
        jsonb_build_object('queueId',q.id,'identity',destination,'versionHash',version_hash));
    END IF;
  END IF;

  revised := public.apply_workspace_entity_batch(owner_id,
    jsonb_build_array(jsonb_build_object('collection','content','entity_id',article,'ord',item.ord,
       'expected_data',saved,'data',mirror)), '[]'::jsonb,'{}'::jsonb,expected);
  SELECT data INTO actual FROM public.workspace_entities WHERE user_id=owner_id AND collection='content' AND entity_id=article;
  IF revised IS DISTINCT FROM expected+1 OR actual IS DISTINCT FROM mirror
    OR (SELECT rev FROM public.workspace_meta WHERE user_id=owner_id) IS DISTINCT FROM revised
    OR NOT EXISTS (SELECT 1 FROM public.scheduled_publishes s WHERE s.id=q.id AND s.status=q.status
      AND s.user_id=owner_id AND s.project_id=project AND s.asset_id=article AND s.publish_at=q.publish_at)
    THEN RAISE EXCEPTION 'write_unconfirmed'; END IF;
  RETURN jsonb_build_object('id',q.id,'status',q.status,'publishAt',q.publish_at,'rev',revised);
END; $$;
REVOKE ALL ON FUNCTION atomic_booking_lab.commit_booking(text,uuid,text,text,bigint,jsonb,uuid,timestamptz,text,timestamptz,text,text,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION atomic_booking_lab.commit_booking(text,uuid,text,text,bigint,jsonb,uuid,timestamptz,text,timestamptz,text,text,uuid)
  TO service_role;

-- Keep account erasure intact. Queue admission uses the same workspace lock.
-- An active booking is enough to refuse deletion. Do not wait on a worker
-- applying a review hold to its queue row while we own the workspace lock.
CREATE FUNCTION public.lab_protect_active_booking() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  IF TG_TABLE_SCHEMA<>'public' OR TG_TABLE_NAME<>'workspace_entities'
    OR TG_OP<>'DELETE' OR TG_WHEN<>'BEFORE' OR TG_LEVEL<>'ROW' THEN
    RAISE EXCEPTION 'wrong_trigger_scope';
  END IF;
  -- The auth.users ON DELETE CASCADE sees its parent already gone. Let
  -- existing cascades and the registered schedule cleanup run unchanged.
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id=OLD.user_id) THEN RETURN OLD; END IF;
  PERFORM 1 FROM public.workspace_meta WHERE user_id=OLD.user_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'no_workspace'; END IF;
  PERFORM 1 FROM public.scheduled_publishes q
    WHERE q.user_id=OLD.user_id AND q.status IN ('pending','publishing','review_required')
      AND ((OLD.collection='content' AND q.asset_id=OLD.entity_id)
        OR (OLD.collection='projects' AND q.project_id=OLD.entity_id))
    LIMIT 1;
  IF FOUND THEN RAISE EXCEPTION 'active_booking' USING ERRCODE='40001'; END IF;
  RETURN OLD;
END; $$;
REVOKE ALL ON FUNCTION public.lab_protect_active_booking() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER lab_protect_active_booking BEFORE DELETE ON public.workspace_entities
  FOR EACH ROW WHEN (OLD.collection IN ('content','projects'))
  EXECUTE FUNCTION public.lab_protect_active_booking();

-- A browser can omit both revision and expected_data, including through the
-- SECURITY DEFINER batch RPC. Validate the final row after newer-wins and
-- review-hold processing, including the UPDATE side of an INSERT ON CONFLICT.
-- Do not lock the queue here. A hold can already own that lock and need this
-- article. Admission owns the workspace and article locks before creating a row.
CREATE FUNCTION public.lab_protect_booking_mirror() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  booked_project text;
  caller text := coalesce(nullif(current_setting('role',true),'none'),session_user::text);
BEGIN
  IF TG_TABLE_SCHEMA<>'public' OR TG_TABLE_NAME<>'workspace_entities'
    OR TG_OP NOT IN ('INSERT','UPDATE') OR TG_WHEN<>'AFTER' OR TG_LEVEL<>'ROW' THEN
    RAISE EXCEPTION 'wrong_trigger_scope';
  END IF;
  IF TG_OP='UPDATE' AND OLD.collection='content' THEN
    SELECT q.project_id INTO booked_project FROM public.scheduled_publishes q
      WHERE q.user_id=OLD.user_id AND q.asset_id=OLD.entity_id
        AND q.status IN ('pending','publishing','review_required');
    IF FOUND THEN
      IF (NEW.user_id,NEW.collection,NEW.entity_id) IS DISTINCT FROM
         (OLD.user_id,OLD.collection,OLD.entity_id)
        OR NEW.data->'id' IS DISTINCT FROM to_jsonb(OLD.entity_id)
        OR NEW.data->'projectId' IS DISTINCT FROM to_jsonb(booked_project)
        OR OLD.data->'projectId' IS DISTINCT FROM to_jsonb(booked_project)
        THEN RAISE EXCEPTION 'active_booking' USING ERRCODE='40001'; END IF;
      -- current_user alone identifies the routine owner. Only a service role
      -- or the direct disposable bootstrap session may perform worker writes.
      IF (auth.uid() IS NOT NULL OR NOT (
            caller='service_role' OR (caller=session_user::text AND caller=current_user::text)
          )) AND EXISTS (
            SELECT 1 FROM unnest(ARRAY['scheduledPublishAt','scheduledPublishQueueId',
              'scheduledPublishStatus','scheduledPublishedUpdate','scheduledUpdateFailure','scheduledPublishError',
              'sourceHeldPublishAt']) AS fields(key)
            WHERE OLD.data->fields.key IS DISTINCT FROM NEW.data->fields.key
          ) THEN RAISE EXCEPTION 'active_booking' USING ERRCODE='40001'; END IF;
    END IF;
  ELSIF TG_OP='UPDATE' AND OLD.collection='projects'
    AND ((NEW.user_id,NEW.collection,NEW.entity_id) IS DISTINCT FROM
         (OLD.user_id,OLD.collection,OLD.entity_id) OR NEW.data->'id' IS DISTINCT FROM to_jsonb(OLD.entity_id))
    AND EXISTS (SELECT 1 FROM public.scheduled_publishes q
      WHERE q.user_id=OLD.user_id AND q.project_id=OLD.entity_id
        AND q.status IN ('pending','publishing','review_required')) THEN
    RAISE EXCEPTION 'active_booking' USING ERRCODE='40001';
  END IF;
  -- A delayed unversioned save can also arrive AFTER the cancellation,
  -- including an INSERT after deletion. Do not let a terminal ticket
  -- reappear as an active one. Leave ordinary edits and historical fields
  -- intact when the caller did not change the schedule.
  IF NEW.collection='content'
    AND (auth.uid() IS NOT NULL OR NOT (
      caller='service_role' OR (caller=session_user::text AND caller=current_user::text)))
    AND (NEW.data ?| ARRAY['scheduledPublishAt','scheduledPublishQueueId','scheduledPublishedUpdate']
      OR NEW.data->>'scheduledPublishStatus' IN ('pending','publishing','review_required'))
    AND (TG_OP='INSERT' OR EXISTS (
      SELECT 1 FROM unnest(ARRAY['scheduledPublishAt','scheduledPublishQueueId',
        'scheduledPublishStatus','scheduledPublishedUpdate']) AS fields(key)
      WHERE OLD.data->fields.key IS DISTINCT FROM NEW.data->fields.key))
    AND EXISTS (SELECT 1 FROM public.scheduled_publishes q WHERE q.user_id=NEW.user_id
      AND q.asset_id=NEW.entity_id AND q.status IN ('cancelled','failed','published'))
    AND NOT EXISTS (SELECT 1 FROM public.scheduled_publishes q WHERE q.user_id=NEW.user_id
      AND q.asset_id=NEW.entity_id AND q.status IN ('pending','publishing','review_required'))
    THEN RAISE EXCEPTION 'inactive_booking' USING ERRCODE='40001'; END IF;
  -- Do not permit a second row to masquerade as the booked article or its
  -- project under a different storage key.
  IF NEW.collection IN ('content','projects') AND NEW.data->'id' IS DISTINCT FROM to_jsonb(NEW.entity_id)
    AND EXISTS (SELECT 1 FROM public.scheduled_publishes q
      WHERE q.user_id=NEW.user_id AND q.status IN ('pending','publishing','review_required')
        AND ((NEW.collection='content' AND q.asset_id IN (NEW.entity_id,NEW.data->>'id'))
          OR (NEW.collection='projects' AND q.project_id IN (NEW.entity_id,NEW.data->>'id')))) THEN
    RAISE EXCEPTION 'active_booking' USING ERRCODE='40001';
  END IF;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.lab_protect_booking_mirror() FROM PUBLIC, anon, authenticated, service_role;
CREATE TRIGGER lab_protect_booking_mirror AFTER INSERT OR UPDATE ON public.workspace_entities
  FOR EACH ROW EXECUTE FUNCTION public.lab_protect_booking_mirror();
COMMIT;
