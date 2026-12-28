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

-- Only the two public entry points are under test. The internal implementation
-- stays in the fixture schema; it is never added to a hosted API's schema list.
DO $$
BEGIN
  IF pg_catalog.to_regprocedure('atomic_booking_lab.commit_booking(text,uuid,text,text,bigint,jsonb,uuid,timestamptz,text,timestamptz,text,text,uuid)') IS NULL
    OR pg_catalog.to_regprocedure('atomic_booking_lab.begin_claimed_publication(uuid,text,text,uuid,text,jsonb,uuid,timestamptz,timestamptz)') IS NULL
    OR pg_catalog.to_regclass('public.scheduled_publishes') IS NULL
    OR pg_catalog.to_regclass('public.workspace_meta') IS NULL
    THEN RAISE EXCEPTION 'fixture_incomplete'; END IF;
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
COMMIT;
