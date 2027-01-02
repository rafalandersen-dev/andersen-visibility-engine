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

-- Test only fixture entry points. The internal implementation
-- stays in the fixture schema; it is never added to a hosted API's schema list.
DO $$
BEGIN
  IF pg_catalog.to_regprocedure('atomic_booking_lab.commit_booking(text,uuid,text,text,bigint,jsonb,uuid,timestamptz,text,timestamptz,text,text,uuid)') IS NULL
    OR pg_catalog.to_regprocedure('atomic_booking_lab.begin_claimed_publication(uuid,text,text,uuid,text,jsonb,uuid,timestamptz,timestamptz)') IS NULL
    OR pg_catalog.to_regclass('public.scheduled_publishes') IS NULL
    OR pg_catalog.to_regclass('public.workspace_meta') IS NULL
    THEN RAISE EXCEPTION 'fixture_incomplete'; END IF;
END; $$;

-- Fixture only. Refuse an in-flight switch and exclude competing writers
-- until the transaction has installed both worker entry points.
LOCK TABLE public.scheduled_publishes IN SHARE ROW EXCLUSIVE MODE NOWAIT;
DO $$
BEGIN
  IF EXISTS (SELECT FROM public.scheduled_publishes WHERE status='publishing')
    THEN RAISE EXCEPTION 'worker_drain_required'; END IF;
END; $$;

CREATE FUNCTION public.commit_publication_booking_v1(
  action text, owner_id uuid, project text, article text, expected bigint,
  saved jsonb, prior_id uuid, prior_at timestamptz, prior_state text,
  requested timestamptz, version_hash text, destination text, lease uuid)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  receipt jsonb;
  booking public.scheduled_publishes%ROWTYPE;
  revised bigint;
BEGIN
  -- Invoke once. All checks still run inside the same transaction, so a failed
  -- acknowledgement rolls back the queue, approval and workspace together.
  receipt := atomic_booking_lab.commit_booking(
    action,owner_id,project,article,expected,saved,prior_id,prior_at,prior_state,
    requested,version_hash,destination,lease);
  SELECT s.* INTO booking FROM public.scheduled_publishes s
    WHERE s.id=(receipt->>'id')::uuid AND s.user_id=owner_id
      AND s.project_id=project AND s.asset_id=article
      AND s.status=CASE WHEN action='cancel' THEN 'cancelled' ELSE 'pending' END
      AND s.publish_at=CASE WHEN action='cancel' THEN prior_at ELSE requested END
    FOR UPDATE NOWAIT;
  IF NOT FOUND OR NOT isfinite(booking.created_at) OR NOT isfinite(booking.publish_at)
    OR booking.attempts<0 OR booking.published_at IS NOT NULL
    THEN RAISE EXCEPTION 'write_unconfirmed'; END IF;

  SELECT m.rev INTO revised FROM public.workspace_meta m WHERE m.user_id=owner_id;
  IF revised IS NULL OR revised IS DISTINCT FROM expected+1
    OR receipt IS DISTINCT FROM jsonb_build_object(
      'id',booking.id,'status',booking.status,'publishAt',booking.publish_at,'rev',revised)
    THEN RAISE EXCEPTION 'write_unconfirmed'; END IF;
  IF action='cancel' THEN
    IF booking.id IS DISTINCT FROM prior_id OR EXISTS (
      SELECT 1 FROM public.scheduled_publishes s WHERE s.user_id=owner_id AND s.asset_id=article
        AND s.status IN ('pending','review_required','publishing'))
      THEN RAISE EXCEPTION 'write_unconfirmed'; END IF;
  ELSE
    IF booking.attempts<>0 OR booking.claimed_at IS NOT NULL OR booking.last_error IS NOT NULL
      OR (prior_id IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM public.scheduled_publishes prior WHERE prior.user_id=owner_id
          AND prior.project_id=project AND prior.asset_id=article AND prior.id=prior_id
          AND prior.publish_at=prior_at AND prior.status='cancelled'))
      THEN RAISE EXCEPTION 'write_unconfirmed'; END IF;
  END IF;

  RETURN jsonb_build_object('id',booking.id,'status',booking.status,
    'publish_at',booking.publish_at,'created_at',booking.created_at,
    'attempts',booking.attempts,'user_id',booking.user_id,'asset_id',booking.asset_id,
    'project_id',booking.project_id,'rev',revised);
END; $$;
REVOKE ALL ON FUNCTION public.commit_publication_booking_v1(text,uuid,text,text,bigint,jsonb,uuid,timestamptz,text,timestamptz,text,text,uuid)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.commit_publication_booking_v1(text,uuid,text,text,bigint,jsonb,uuid,timestamptz,text,timestamptz,text,text,uuid)
  TO service_role;

CREATE FUNCTION public.begin_claimed_publication_v1(
  p_user uuid,p_project text,p_asset text,p_id uuid,p_hash text,p_snapshot jsonb,
  p_queue_id uuid,p_publish_at timestamptz,p_claimed_at timestamptz)
RETURNS boolean LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path='' AS $$
  SELECT atomic_booking_lab.begin_claimed_publication(
    p_user,p_project,p_asset,p_id,p_hash,p_snapshot,p_queue_id,p_publish_at,p_claimed_at)
$$;
REVOKE ALL ON FUNCTION public.begin_claimed_publication_v1(uuid,text,text,uuid,text,jsonb,uuid,timestamptz,timestamptz)
  FROM PUBLIC, anon, authenticated, service_role;
GRANT EXECUTE ON FUNCTION public.begin_claimed_publication_v1(uuid,text,text,uuid,text,jsonb,uuid,timestamptz,timestamptz)
  TO service_role;
-- Resolve only this claim. A stale writer gets zero rows. The caller must
-- check the returned state because a retry can be parked by the approval trigger.
CREATE FUNCTION public.finish_claimed_publication_v1(
  p_id uuid, p_user uuid, p_project text, p_asset text,
  p_slot timestamptz, p_claim timestamptz, p_attempt integer,
  p_outcome text, p_recorded timestamptz, p_published timestamptz,
  p_error text, p_capacity boolean, p_retry timestamptz
) RETURNS TABLE(id uuid, status text)
LANGUAGE sql VOLATILE SECURITY DEFINER SET search_path = '' AS $$
  UPDATE public.scheduled_publishes AS s SET
    -- The worker's snapshot can cross the deadline in transit. End a
    -- confirmed preflight failure without consuming another delivery.
    status = CASE WHEN p_capacity AND p_outcome='pending'
      AND s.preflight_started_at<=statement_timestamp()-interval '24 hours'
      THEN 'failed' ELSE p_outcome END,
    updated_at = p_recorded,
    published_at = p_published,
    last_error = CASE WHEN p_outcome='review_required' THEN s.last_error ELSE p_error END,
    attempts = CASE WHEN p_outcome='pending' AND p_capacity
      AND (s.preflight_started_at IS NULL OR s.preflight_started_at>statement_timestamp()-interval '24 hours')
      THEN s.attempts-1 ELSE s.attempts END,
    preflight_attempts = CASE WHEN p_capacity THEN least(s.preflight_attempts+1,12)
      ELSE s.preflight_attempts END,
    preflight_started_at = CASE WHEN p_capacity THEN coalesce(s.preflight_started_at,statement_timestamp())
      ELSE s.preflight_started_at END,
    retry_after = CASE WHEN p_outcome<>'pending'
      OR (p_capacity AND s.preflight_started_at<=statement_timestamp()-interval '24 hours') THEN NULL
      WHEN p_capacity THEN p_retry ELSE s.retry_after END
  WHERE s.id=p_id AND s.user_id=p_user AND s.project_id=p_project AND s.asset_id=p_asset
    AND s.publish_at=p_slot AND s.claimed_at=p_claim AND s.attempts=p_attempt
    AND s.status='publishing' AND s.published_at IS NULL
    AND isfinite(p_slot) AND isfinite(p_claim) AND p_slot<=p_claim
    AND p_attempt BETWEEN 1 AND 3 AND isfinite(p_recorded) AND p_capacity IS NOT NULL
    AND CASE p_outcome
      WHEN 'published' THEN
        isfinite(p_published) AND p_error IS NULL AND p_retry IS NULL AND NOT p_capacity
      WHEN 'review_required' THEN
        p_published IS NULL AND p_error IS NULL AND p_retry IS NULL AND NOT p_capacity
      WHEN 'failed' THEN
        p_published IS NULL AND p_retry IS NULL AND p_error ~ '[^[:space:]]'
      WHEN 'pending' THEN
        p_published IS NULL AND p_error ~ '[^[:space:]]'
        AND CASE WHEN p_capacity THEN
          isfinite(p_retry) AND p_retry>clock_timestamp() AND p_retry<=clock_timestamp()+interval '61 minutes'
          AND s.preflight_attempts BETWEEN 0 AND 10
          AND (s.preflight_started_at IS NULL OR (isfinite(s.preflight_started_at)
             AND s.preflight_started_at<=statement_timestamp()))
        ELSE p_retry IS NULL AND p_attempt<3 END
      ELSE false END
  RETURNING s.id,s.status;
$$;
REVOKE ALL ON FUNCTION public.finish_claimed_publication_v1(
  uuid,uuid,text,text,timestamptz,timestamptz,integer,text,timestamptz,timestamptz,text,boolean,timestamptz
) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.finish_claimed_publication_v1(
  uuid,uuid,text,text,timestamptz,timestamptz,integer,text,timestamptz,timestamptz,text,boolean,timestamptz
) TO service_role;
-- Only the versioned cleanup transaction may retire a pending mirror.
-- Never use the reaper's owner/article-only response as proof of identity.
CREATE FUNCTION atomic_booking_lab.reconcile_interruption() RETURNS trigger
LANGUAGE plpgsql SET search_path='' AS $$
DECLARE
  project jsonb;
  article jsonb;
  slot text;
  armed jsonb;
  replacement jsonb;
  actual jsonb;
  expected bigint;
BEGIN
  IF TG_OP<>'UPDATE' OR TG_WHEN<>'AFTER' OR TG_LEVEL<>'ROW'
     OR TG_RELID<>'public.scheduled_publishes'::regclass
     OR OLD.status<>'publishing' OR NEW.status<>'failed'
     OR current_setting('milo.fixture_sweep',true) IS DISTINCT FROM 'prepare-v1'
     OR (NEW.id,NEW.user_id,NEW.project_id,NEW.asset_id,NEW.publish_at,NEW.claimed_at,NEW.attempts)
        IS DISTINCT FROM (OLD.id,OLD.user_id,OLD.project_id,OLD.asset_id,OLD.publish_at,OLD.claimed_at,OLD.attempts)
     OR OLD.published_at IS NOT NULL OR NEW.published_at IS NOT NULL
     OR OLD.claimed_at IS NULL OR NOT isfinite(OLD.claimed_at) OR NOT isfinite(OLD.publish_at)
     OR OLD.attempts NOT BETWEEN 1 AND 3 OR OLD.publish_at>OLD.claimed_at
     OR OLD.claimed_at>=now()-interval '15 minutes' OR nullif(NEW.last_error,'') IS NULL
  THEN RETURN NULL; END IF;

  -- The reaper owns the queue row. Never wait for a competing workspace
  -- writer in reverse lock order. Roll back this sweep if that owner is busy.
  SELECT m.rev INTO expected FROM public.workspace_meta m
    WHERE m.user_id=OLD.user_id FOR UPDATE NOWAIT;
  IF expected IS NULL OR expected NOT BETWEEN 0 AND 9007199254740990 THEN RETURN NULL; END IF;
  SELECT e.data INTO project FROM public.workspace_entities e WHERE e.user_id=OLD.user_id
    AND e.collection='projects' AND e.entity_id=OLD.project_id FOR UPDATE NOWAIT;
  SELECT e.data INTO article FROM public.workspace_entities e WHERE e.user_id=OLD.user_id
    AND e.collection='content' AND e.entity_id=OLD.asset_id FOR UPDATE NOWAIT;
  -- A connector receipt can commit before the corresponding editor write.
  -- Never classify that editor entry from queue state alone. An existing
  -- hold only vetoes repair. It cannot prove delivery for this booking.
  IF EXISTS (SELECT 1 FROM public.publication_send_holds h
             WHERE h.user_id=OLD.user_id AND h.asset_id=OLD.asset_id)
     OR atomic_booking_lab.unsettled(OLD.user_id,NULL,OLD.asset_id)
    THEN RETURN NULL; END IF;
  IF project->'id' IS DISTINCT FROM to_jsonb(OLD.project_id)
    OR article->'id' IS DISTINCT FROM to_jsonb(OLD.asset_id)
    OR article->'projectId' IS DISTINCT FROM to_jsonb(OLD.project_id)
    OR article->>'scheduledPublishStatus' IS DISTINCT FROM 'pending'
    OR jsonb_typeof(article->'scheduledPublishAt') IS DISTINCT FROM 'string'
    OR EXISTS (SELECT 1 FROM public.workspace_entities e WHERE e.user_id=OLD.user_id
       AND ((e.collection='projects' AND e.entity_id<>OLD.project_id AND e.data->>'id'=OLD.project_id)
        OR (e.collection='content' AND e.entity_id<>OLD.asset_id AND e.data->>'id'=OLD.asset_id)))
    OR EXISTS (SELECT 1 FROM public.scheduled_publishes s WHERE s.user_id=OLD.user_id
       AND s.asset_id=OLD.asset_id AND s.id<>OLD.id AND s.status IN ('pending','publishing','review_required'))
  THEN RETURN NULL; END IF;

  slot:=article->>'scheduledPublishAt';
  IF slot !~ '^[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{1,6})?(Z|[+-](0[0-9]|1[0-5]):?[0-5][0-9])$'
    OR left(slot,4)='0000' THEN RETURN NULL; END IF;
  BEGIN
    IF slot::timestamptz IS DISTINCT FROM OLD.publish_at THEN RETURN NULL; END IF;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_time_zone_displacement_value
    THEN RETURN NULL;
  END;
  armed:=article->'scheduledPublishedUpdate';
  IF NOT (article ?| ARRAY['scheduledPublishQueueId','scheduledPublishedUpdate'])
    OR (article ? 'scheduledPublishQueueId' AND article->'scheduledPublishQueueId' IS DISTINCT FROM to_jsonb(OLD.id))
    OR (armed IS NOT NULL AND armed->'queueId' IS DISTINCT FROM to_jsonb(OLD.id))
    OR article ? 'scheduledUpdateFailure'
  THEN RETURN NULL; END IF;
  IF armed IS NULL THEN
    IF article->>'livePublishStatus'='published' OR
       concat(article->>'liveUrl',article->>'publishExternalId',article->>'wordpressPostId',
              article->>'shopifyArticleGid',article->>'livePublishedAt')<>'' THEN RETURN NULL; END IF;
  ELSE
    IF coalesce(article->>'livePublishStatus','') NOT IN ('published','failed')
      OR coalesce(armed->>'versionHash','') !~ '^[a-f0-9]{64}$'
      OR jsonb_typeof(armed->'identity') IS DISTINCT FROM 'string'
      OR length(armed->>'identity')>8192
      OR concat(article->>'liveUrl',article->>'publishExternalId',article->>'wordpressPostId',article->>'shopifyArticleGid')=''
      THEN RETURN NULL; END IF;
    BEGIN
      IF (armed->>'identity')::jsonb IS DISTINCT FROM jsonb_build_array(
        coalesce(article->>'publishPlatform',''),coalesce(article->>'liveUrl',''),
        coalesce(article->>'publishExternalId',''),coalesce(nullif(article->'wordpressPostId','null'::jsonb),'""'::jsonb),
        coalesce(article->>'wordpressPostType',''),coalesce(article->>'shopifyArticleGid',''),
        coalesce(nullif(article->>'publishSlug',''),article->>'slug',''),coalesce(article->>'publishDestinationType',''))
        THEN RETURN NULL; END IF;
    EXCEPTION WHEN data_exception THEN RETURN NULL;
    END;
  END IF;
  replacement:=(article-ARRAY['scheduledPublishAt','scheduledPublishQueueId','scheduledPublishedUpdate'])
    ||jsonb_build_object('scheduledPublishStatus','failed','scheduledPublishError',NEW.last_error);
  IF armed IS NOT NULL THEN
    replacement:=replacement||jsonb_build_object('scheduledUpdateFailure',
      jsonb_build_object('queueId',OLD.id,'publishAt',OLD.publish_at));
  END IF;
  UPDATE public.workspace_entities e SET data=replacement
    WHERE e.user_id=OLD.user_id AND e.collection='content' AND e.entity_id=OLD.asset_id AND e.data=article
    RETURNING e.data INTO actual;
  IF actual IS DISTINCT FROM replacement THEN RAISE EXCEPTION 'mirror_write_unconfirmed'; END IF;
  UPDATE public.workspace_meta m SET rev=m.rev+1 WHERE m.user_id=OLD.user_id AND m.rev=expected;
  IF NOT FOUND THEN RAISE EXCEPTION 'mirror_revision_changed'; END IF;
  RETURN NULL;
END; $$;
REVOKE ALL ON FUNCTION atomic_booking_lab.reconcile_interruption() FROM PUBLIC,anon,authenticated,service_role;
CREATE TRIGGER lab_reconcile_interruption AFTER UPDATE OF status ON public.scheduled_publishes
  FOR EACH ROW WHEN (OLD.status='publishing' AND NEW.status='failed')
  EXECUTE FUNCTION atomic_booking_lab.reconcile_interruption();
-- Prevent legacy cleanup from bypassing mirror recovery and older workers
-- from consuming jobs that now need a bound admission proof.
REVOKE EXECUTE ON FUNCTION public.claim_scheduled_publishes(integer,integer)
  FROM PUBLIC,anon,authenticated,service_role;
REVOKE EXECUTE ON FUNCTION public.reap_stale_scheduled_publishes(interval)
  FROM PUBLIC,anon,authenticated,service_role;

-- Check the service role explicitly, never the definer.
CREATE FUNCTION atomic_booking_lab.assert_worker_protocol() RETURNS void
LANGUAGE plpgsql SET search_path='' AS $$
BEGIN
  IF has_function_privilege('service_role','public.claim_scheduled_publishes(integer,integer)','EXECUTE')
    OR has_function_privilege('service_role','public.reap_stale_scheduled_publishes(interval)','EXECUTE')
    THEN RAISE EXCEPTION 'legacy_worker_active'; END IF;
  IF NOT has_function_privilege('service_role',
    'public.finish_claimed_publication_v1(uuid,uuid,text,text,timestamptz,timestamptz,integer,text,timestamptz,timestamptz,text,boolean,timestamptz)',
    'EXECUTE') THEN RAISE EXCEPTION 'outcome_writer_unavailable'; END IF;
  IF NOT has_function_privilege('service_role',
    'public.begin_claimed_publication_v1(uuid,text,text,uuid,text,jsonb,uuid,timestamptz,timestamptz)',
    'EXECUTE') THEN RAISE EXCEPTION 'admission_unavailable'; END IF;
END; $$;
REVOKE ALL ON FUNCTION atomic_booking_lab.assert_worker_protocol() FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.claim_scheduled_publishes_v1(batch_size integer,max_attempts integer)
RETURNS SETOF public.scheduled_publishes
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM atomic_booking_lab.assert_worker_protocol();
  IF batch_size IS NULL OR batch_size NOT BETWEEN 1 AND 20 OR max_attempts IS NULL OR max_attempts NOT BETWEEN 1 AND 3
    THEN RAISE EXCEPTION 'invalid_worker_bounds'; END IF;
  RETURN QUERY SELECT r.* FROM public.claim_scheduled_publishes(batch_size,max_attempts) AS r;
END; $$;
REVOKE ALL ON FUNCTION public.claim_scheduled_publishes_v1(integer,integer) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.claim_scheduled_publishes_v1(integer,integer) TO service_role;

CREATE FUNCTION public.prepare_scheduled_publishes_v1()
RETURNS TABLE(user_id uuid,asset_id text,last_error text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
BEGIN
  PERFORM atomic_booking_lab.assert_worker_protocol();
  IF NOT has_function_privilege('service_role','public.claim_scheduled_publishes_v1(integer,integer)','EXECUTE')
    THEN RAISE EXCEPTION 'claim_unavailable'; END IF;
  PERFORM set_config('milo.fixture_sweep','prepare-v1',true);
  RETURN QUERY SELECT r.user_id,r.asset_id,r.last_error
    FROM public.reap_stale_scheduled_publishes() AS r;
  PERFORM set_config('milo.fixture_sweep','',true);
END; $$;
REVOKE ALL ON FUNCTION public.prepare_scheduled_publishes_v1() FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.prepare_scheduled_publishes_v1() TO service_role;
COMMIT;
