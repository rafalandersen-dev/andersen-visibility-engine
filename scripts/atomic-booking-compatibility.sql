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

-- Install after the exact booking lab, publication evidence, send holds and
-- knowledge review triggers in this synthetic database. No production RPC,
-- queue migration, scheduler, provider or access to a shared cluster.
DO $$
BEGIN
  IF pg_catalog.to_regprocedure('atomic_booking_lab.commit_booking(text,uuid,text,text,bigint,jsonb,uuid,timestamptz,text,timestamptz,text,text,uuid)') IS NULL
     OR pg_catalog.to_regclass('public.publication_send_holds') IS NULL
     OR pg_catalog.to_regclass('public.publication_send_reviews') IS NULL
     OR pg_catalog.to_regprocedure('public.invalidate_output_knowledge_review()') IS NULL
    THEN RAISE EXCEPTION 'fixture_incomplete'; END IF;
END; $$;

-- Existing unresolved history predates the hold table in some workspaces.
-- An independent review settles its own attempt only. A published receipt
-- retains a hold until the original evidence routine validates the live target.
-- A completed publication is not itself an in-flight send.
CREATE FUNCTION atomic_booking_lab.unsettled(p_user uuid,p_project text,p_asset text)
RETURNS boolean LANGUAGE sql VOLATILE SET search_path='' AS $$
  SELECT EXISTS (
    SELECT 1 FROM public.publication_evidence e
    WHERE e.user_id=p_user AND (p_project IS NULL OR e.project_id=p_project)
      AND (p_asset IS NULL OR e.asset_id=p_asset)
      AND e.outcome IN ('started','unknown')
      AND NOT EXISTS (
        SELECT 1 FROM public.publication_send_reviews r
        WHERE r.user_id=e.user_id AND r.project_id=e.project_id
          AND r.asset_id=e.asset_id AND r.attempt_id=e.id)
  )
$$;
REVOKE ALL ON FUNCTION atomic_booking_lab.unsettled(uuid,text,text)
  FROM PUBLIC,anon,authenticated,service_role;

-- Both existing booking RPCs lock workspace_meta before inserting their new
-- pending row. Abort the whole transaction, including replacement cancellation
-- or automatic approval, if a competing manual attempt got there first.
CREATE FUNCTION atomic_booking_lab.protect_publication() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  owner_id uuid;
  project text;
  article text;
BEGIN
  IF TG_TABLE_SCHEMA='public' AND TG_TABLE_NAME='scheduled_publishes'
    AND TG_LEVEL='ROW' AND TG_WHEN='AFTER' AND TG_OP='INSERT' THEN
    owner_id:=NEW.user_id;
    article:=NEW.asset_id;
  ELSIF TG_TABLE_SCHEMA='public' AND TG_TABLE_NAME='workspace_entities'
    AND TG_LEVEL='ROW' AND TG_WHEN='BEFORE' AND TG_OP='DELETE'
    AND OLD.collection IN ('content','projects') THEN
    owner_id:=OLD.user_id;
    -- Match the active-booking trigger: preserve original account erasure.
    IF NOT EXISTS (SELECT 1 FROM auth.users WHERE id=owner_id) THEN RETURN OLD; END IF;
    IF OLD.collection='projects' THEN project:=OLD.entity_id;
    ELSE article:=OLD.entity_id; END IF;
  ELSE
    RAISE EXCEPTION 'wrong_trigger_scope';
  END IF;
  PERFORM 1 FROM public.workspace_meta WHERE user_id=owner_id FOR UPDATE NOWAIT;
  IF NOT FOUND THEN RAISE EXCEPTION 'no_workspace'; END IF;
  IF atomic_booking_lab.unsettled(owner_id,project,article) THEN
    RAISE EXCEPTION 'publication_in_flight' USING ERRCODE='40001';
  END IF;
  IF TG_OP='DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION atomic_booking_lab.protect_publication()
  FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER lab_protect_unresolved_publication AFTER INSERT ON public.scheduled_publishes
  FOR EACH ROW WHEN (NEW.status='pending')
  EXECUTE FUNCTION atomic_booking_lab.protect_publication();
CREATE TRIGGER lab_protect_unresolved_publication BEFORE DELETE ON public.workspace_entities
  FOR EACH ROW WHEN (OLD.collection IN ('content','projects'))
  EXECUTE FUNCTION atomic_booking_lab.protect_publication();

-- Retain the actual admission implementation, including its approval, prior
-- receipt and unresolved-attempt checks. Only the two entry points below may
-- reach it. This change of schema is confined to this disposable rehearsal.
ALTER FUNCTION public.begin_publication_evidence(uuid,text,text,uuid,text,jsonb)
  SET SCHEMA atomic_booking_lab;
ALTER FUNCTION atomic_booking_lab.begin_publication_evidence(uuid,text,text,uuid,text,jsonb)
  RENAME TO admit_evidence;
REVOKE ALL ON FUNCTION atomic_booking_lab.admit_evidence(uuid,text,text,uuid,text,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;

-- A manual request that saw an empty queue before a concurrent booking must
-- check again under the same workspace lock used by commit_booking.
CREATE FUNCTION public.begin_publication_evidence(
  p_user uuid,p_project text,p_asset text,p_id uuid,p_hash text,p_snapshot jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM public.assert_knowledge_project(p_user,p_project,true);
  IF EXISTS (
    SELECT 1 FROM public.scheduled_publishes
    WHERE user_id=p_user AND asset_id=p_asset
      AND status IN ('pending','publishing','review_required')
  ) OR atomic_booking_lab.unsettled(p_user,NULL,p_asset) THEN RETURN false; END IF;
  RETURN atomic_booking_lab.admit_evidence(p_user,p_project,p_asset,p_id,p_hash,p_snapshot);
END; $$;
REVOKE ALL ON FUNCTION public.begin_publication_evidence(uuid,text,text,uuid,text,jsonb)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.begin_publication_evidence(uuid,text,text,uuid,text,jsonb)
  TO service_role;

-- A worker must supply the original claim, independently of its evidence ID.
-- Lock in workspace/queue order. NOWAIT refuses a competing status transition
-- rather than deadlocking with a review hold that updates the workspace.
CREATE FUNCTION atomic_booking_lab.begin_claimed_publication(
  p_user uuid,p_project text,p_asset text,p_id uuid,p_hash text,p_snapshot jsonb,
  p_queue_id uuid,p_publish_at timestamptz,p_claimed_at timestamptz)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  saved jsonb;
  live boolean;
  intent jsonb;
BEGIN
  IF p_queue_id IS NULL OR p_publish_at IS NULL OR p_claimed_at IS NULL
    OR NOT isfinite(p_publish_at) OR NOT isfinite(p_claimed_at)
    OR p_publish_at>p_claimed_at THEN RETURN false; END IF;
  PERFORM public.assert_knowledge_project(p_user,p_project,true);
  SELECT data INTO saved FROM public.workspace_entities
    WHERE user_id=p_user AND collection='content' AND entity_id=p_asset
      AND data->>'projectId'=p_project FOR UPDATE NOWAIT;
  IF NOT FOUND OR saved->>'id' IS DISTINCT FROM p_asset
    OR saved->>'scheduledPublishStatus' IS DISTINCT FROM 'pending'
    OR coalesce(saved->>'scheduledPublishAt','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-](0[0-9]|1[0-5]):?[0-5][0-9])$'
    OR (saved ? 'scheduledPublishQueueId' AND saved->>'scheduledPublishQueueId' IS DISTINCT FROM p_queue_id::text)
    THEN RETURN false; END IF;
  IF (saved->>'scheduledPublishAt')::timestamptz IS DISTINCT FROM p_publish_at THEN RETURN false; END IF;
  PERFORM 1 FROM public.scheduled_publishes
    WHERE id=p_queue_id AND user_id=p_user AND project_id=p_project AND asset_id=p_asset
      AND status='publishing' AND publish_at=p_publish_at AND claimed_at=p_claimed_at
    FOR UPDATE NOWAIT;
  IF NOT FOUND OR atomic_booking_lab.unsettled(p_user,NULL,p_asset) THEN RETURN false; END IF;

  -- Keep legacy first-send mirrors with no queue UUID, but never interpret a
  -- previous publication as permission to edit the live object.
  live:=coalesce(saved->>'livePublishStatus','')='published' OR
    (coalesce(saved->>'livePublishStatus','')='failed' AND
     (concat(saved->>'liveUrl',saved->>'wordpressPostId',saved->>'shopifyArticleGid')<>''
      OR (coalesce(saved->>'livePublishedAt','')<>'' AND coalesce(saved->>'publishExternalId','')<>'')));
  intent:=saved->'scheduledPublishedUpdate';
  IF live IS DISTINCT FROM (intent IS NOT NULL) THEN RETURN false; END IF;
  IF live AND (
    intent->>'queueId' IS DISTINCT FROM p_queue_id::text
    OR intent->>'versionHash' IS DISTINCT FROM p_hash
    OR jsonb_typeof(intent->'identity') IS DISTINCT FROM 'string'
    OR (intent->>'identity')::jsonb IS DISTINCT FROM jsonb_build_array(
      coalesce(saved->>'publishPlatform',''),coalesce(saved->>'liveUrl',''),
      coalesce(saved->>'publishExternalId',''),coalesce(nullif(saved->'wordpressPostId','null'::jsonb),'""'::jsonb),
      coalesce(saved->>'wordpressPostType',''),coalesce(saved->>'shopifyArticleGid',''),
      coalesce(nullif(saved->>'publishSlug',''),saved->>'slug',''),coalesce(saved->>'publishDestinationType','')))
    THEN RETURN false; END IF;
  RETURN atomic_booking_lab.admit_evidence(p_user,p_project,p_asset,p_id,p_hash,p_snapshot);
END; $$;
REVOKE ALL ON FUNCTION atomic_booking_lab.begin_claimed_publication(uuid,text,text,uuid,text,jsonb,uuid,timestamptz,timestamptz)
  FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION atomic_booking_lab.begin_claimed_publication(uuid,text,text,uuid,text,jsonb,uuid,timestamptz,timestamptz)
  TO service_role;

-- Same withdrawal rule as 20260911010000, extending its schedule metadata
-- exception only. Never reactivate an old review or modify its timestamps.
CREATE OR REPLACE FUNCTION public.invalidate_output_knowledge_review()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  ignored CONSTANT text[]:=ARRAY['status','updatedAt','scheduledPublishAt','sourceHeldPublishAt',
    'scheduledPublishQueueId','scheduledPublishStatus','scheduledPublishError','scheduledPublishedUpdate','scheduledUpdateFailure'];
BEGIN
  IF NEW.data IS NOT DISTINCT FROM OLD.data THEN RETURN NEW; END IF;
  IF OLD.collection='content' THEN
    IF (NEW.data-ignored) IS NOT DISTINCT FROM (OLD.data-ignored) THEN RETURN NEW; END IF;
    UPDATE public.output_knowledge_reviews SET active=false,withdrawn_at=clock_timestamp()
      WHERE user_id=OLD.user_id AND asset_id=OLD.entity_id AND active;
  ELSIF OLD.collection='projects' THEN
    IF (NEW.data-'updatedAt') IS NOT DISTINCT FROM (OLD.data-'updatedAt') THEN RETURN NEW; END IF;
    UPDATE public.output_knowledge_reviews SET active=false,withdrawn_at=clock_timestamp()
      WHERE user_id=OLD.user_id AND project_id=OLD.entity_id AND active;
  END IF;
  RETURN NEW;
END; $$;
REVOKE ALL ON FUNCTION public.invalidate_output_knowledge_review()
  FROM PUBLIC,anon,authenticated,service_role;
COMMIT;
