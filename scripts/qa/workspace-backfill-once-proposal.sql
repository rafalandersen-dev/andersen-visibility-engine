-- A delayed legacy read must never repopulate rows after another tab migrated
-- and deleted them. The capacity trigger (20261114130000) must see NO marker
-- while carrying over existing legacy project ids, even after a downgrade.
-- Serialize the claim before touching entities. The marker still commits in
-- the same transaction, and CREATE OR REPLACE preserves the existing ACL.
CREATE OR REPLACE FUNCTION public.backfill_workspace_entities(
  p_user_id uuid, p_entities jsonb, p_meta jsonb
) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = ''
AS $$
DECLARE actor uuid := auth.uid();
BEGIN
  IF p_user_id IS NULL OR (actor IS NOT NULL AND actor <> p_user_id)
     OR (actor IS NULL AND (current_setting('role') = 'authenticated' OR session_user = 'authenticated')) THEN
    RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtextextended('milo.workspace.backfill:' || p_user_id::text, 0));
  IF EXISTS (SELECT 1 FROM public.workspace_meta WHERE user_id = p_user_id) THEN
    RETURN false;
  END IF;

  INSERT INTO public.workspace_entities (user_id, collection, entity_id, ord, data)
  SELECT p_user_id, u->>'collection', u->>'entity_id',
         COALESCE((u->>'ord')::int, 0), u->'data'
  FROM jsonb_array_elements(COALESCE(p_entities, '[]'::jsonb)) AS u
  ON CONFLICT (user_id, collection, entity_id) DO NOTHING;

  INSERT INTO public.workspace_meta (user_id, active_project_id, subscription, billing_profile, extras)
  VALUES (p_user_id, COALESCE(p_meta->>'activeProjectId', ''), p_meta->'subscription',
          p_meta->'billingProfile', COALESCE(p_meta->'extras', '{}'::jsonb))
  ON CONFLICT (user_id) DO NOTHING;
  -- A writer outside this lock must never leave a partial import committed.
  IF NOT FOUND THEN
    RAISE EXCEPTION 'workspace_conflict' USING ERRCODE = '40001';
  END IF;
  RETURN true;
END;
$$;
