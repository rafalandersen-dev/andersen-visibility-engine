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

-- Separate synthetic extension. A server-authenticated review screen requests a handle only for
-- a saved preview. Its opaque handle is scope-bound, single-use and distinct from audit identity.
DO $$ BEGIN
 IF slot_transition.enforcing() IS NOT TRUE OR NOT EXISTS(
  SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid='public.publication_evidence'::regclass
  AND tgname='review_admit' AND tgenabled IN ('O','A'))
  OR EXISTS(SELECT 1 FROM public.scheduled_publishes)
  OR EXISTS(SELECT 1 FROM public.publication_approvals)
 THEN RAISE EXCEPTION 'empty_review_fixture_required'; END IF;
END; $$;

CREATE TABLE review_trial.contexts (
 context_id uuid PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
 user_id uuid NOT NULL REFERENCES public.workspace_meta(user_id) ON DELETE CASCADE,
 project_id text NOT NULL, asset_id text NOT NULL, expected_rev bigint NOT NULL,
 version_hash text NOT NULL CHECK(version_hash ~ '^[0-9a-f]{64}$'), target jsonb NOT NULL,
 prior uuid, after_review uuid, expires_at timestamptz NOT NULL
);
CREATE INDEX contexts_account_expiry ON review_trial.contexts(user_id,expires_at);
ALTER TABLE review_trial.contexts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE review_trial.contexts FROM PUBLIC,anon,authenticated,service_role;

-- Both entry points lock in the same order. No client can supply the owner through
-- the body of the simulated handler. The server recomputes the content version.
CREATE FUNCTION review_trial.lock_preview(u uuid,p text,a text,rev_seen bigint,h text)
RETURNS uuid LANGUAGE plpgsql SET search_path='' AS $$
DECLARE prior uuid;
BEGIN
 PERFORM public.assert_knowledge_project(u,p,true);
 PERFORM review_trial.account(u);
 IF rev_seen IS NULL OR rev_seen IS DISTINCT FROM (SELECT rev FROM public.workspace_meta WHERE user_id=u)
 OR h IS NULL OR h !~ '^[a-f0-9]{64}$' OR review_trial.dispatch(u,p,a) IS NULL
 THEN RAISE EXCEPTION 'review_context_changed'; END IF;
 PERFORM 1 FROM public.publication_approvals WHERE user_id=u AND project_id=p AND asset_id=a FOR UPDATE NOWAIT;
 SELECT epoch INTO prior FROM review_trial.generation WHERE user_id=u AND project_id=p AND asset_id=a FOR UPDATE NOWAIT;
 RETURN prior;
END; $$;
REVOKE ALL ON FUNCTION review_trial.lock_preview(uuid,text,text,bigint,text) FROM PUBLIC,anon,authenticated,service_role;

CREATE FUNCTION public.open_owner_review_trial(p_user uuid,p_project text,p_asset text,p_expected bigint,p_hash text)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE prior_epoch uuid; handle uuid;
BEGIN
 prior_epoch:=review_trial.lock_preview(p_user,p_project,p_asset,p_expected,p_hash);
 DELETE FROM review_trial.contexts WHERE user_id=p_user AND expires_at<=clock_timestamp();
 IF (SELECT count(*) FROM review_trial.contexts WHERE user_id=p_user)>=32
 THEN RAISE EXCEPTION 'review_context_capacity'; END IF;
 INSERT INTO review_trial.contexts(user_id,project_id,asset_id,expected_rev,version_hash,target,prior,after_review,expires_at)
 VALUES(p_user,p_project,p_asset,p_expected,p_hash,review_trial.dispatch(p_user,p_project,p_asset),
  prior_epoch,review_trial.latest(p_user,p_project,p_asset),clock_timestamp()+interval '15 minutes')
 RETURNING context_id INTO handle;
 RETURN handle;
END; $$;

CREATE FUNCTION public.decide_owner_review_trial(p_user uuid,p_project text,p_asset text,p_expected bigint,p_hash text,
 p_context uuid,p_approved boolean) RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE view_row review_trial.contexts; prior_epoch uuid; saved boolean;
BEGIN
 prior_epoch:=review_trial.lock_preview(p_user,p_project,p_asset,p_expected,p_hash);
 SELECT * INTO view_row FROM review_trial.contexts WHERE context_id=p_context AND user_id=p_user
 AND project_id=p_project AND asset_id=p_asset FOR UPDATE NOWAIT;
 IF NOT FOUND OR p_approved IS NULL OR view_row.expires_at<=clock_timestamp()
 OR view_row.expected_rev IS DISTINCT FROM p_expected OR view_row.version_hash IS DISTINCT FROM p_hash
 OR view_row.target IS DISTINCT FROM review_trial.dispatch(p_user,p_project,p_asset)
 OR view_row.prior IS DISTINCT FROM prior_epoch
 OR view_row.after_review IS DISTINCT FROM review_trial.latest(p_user,p_project,p_asset)
 THEN RAISE EXCEPTION 'review_context_changed'; END IF;
 IF p_approved THEN
  saved:=public.record_owner_publication_review_v1(p_user,p_project,p_asset,p_expected,p_hash,
    pg_catalog.gen_random_uuid(),view_row.prior,view_row.after_review);
 ELSE
  saved:=public.set_publication_approval(p_user,p_project,p_asset,p_expected,p_hash,false);
 END IF;
 IF saved IS DISTINCT FROM true THEN RAISE EXCEPTION 'review_decision_failed'; END IF;
 -- Also retire sibling handles for the same article. A rollback restores all of them.
 DELETE FROM review_trial.contexts WHERE user_id=p_user AND project_id=p_project AND asset_id=p_asset;
 RETURN true;
END; $$;
REVOKE ALL ON FUNCTION public.record_owner_publication_review_v1(uuid,text,text,bigint,text,uuid,uuid,uuid)
 FROM PUBLIC,anon,authenticated,service_role;
REVOKE ALL ON FUNCTION public.open_owner_review_trial(uuid,text,text,bigint,text),
 public.decide_owner_review_trial(uuid,text,text,bigint,text,uuid,boolean) FROM PUBLIC,anon,authenticated,service_role;
GRANT EXECUTE ON FUNCTION public.open_owner_review_trial(uuid,text,text,bigint,text),
 public.decide_owner_review_trial(uuid,text,text,bigint,text,uuid,boolean) TO service_role;
COMMIT;
