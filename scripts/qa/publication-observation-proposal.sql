-- A project can change between the server's read and this write. Recheck the
-- complete saved import and uniqueness of its ID while holding the project lock.
CREATE OR REPLACE FUNCTION public.link_publication_observation(
  p_user uuid, p_project text, p_id uuid, p_import jsonb, p_observation jsonb
)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_import_id text := p_import->>'id';
  v_imports jsonb;
  v_matches bigint;
  v_exact boolean;
  v_digest text;
  v_old public.publication_observations%ROWTYPE;
BEGIN
  -- Same order as workspace changes: account metadata, then the project row.
  PERFORM public.assert_knowledge_project(p_user,p_project,true);
  IF NOT EXISTS (SELECT 1 FROM public.workspace_meta WHERE user_id=p_user AND rev IS NOT NULL)
    OR jsonb_typeof(p_import) IS DISTINCT FROM 'object'
    OR jsonb_typeof(p_import->'id') IS DISTINCT FROM 'string'
    OR v_import_id !~ '[^[:space:]]' OR length(v_import_id)>100
    OR octet_length(p_import::text)>2000000
    OR jsonb_typeof(p_observation) IS DISTINCT FROM 'object'
    OR octet_length(p_observation::text)>12000
  THEN RAISE EXCEPTION 'observation_source_changed'; END IF;

  SELECT e.data->'gscLite'->'imports' INTO v_imports
    FROM public.workspace_entities e
    WHERE e.user_id=p_user AND e.collection='projects' AND e.entity_id=p_project
    FOR UPDATE;
  IF jsonb_typeof(v_imports) IS DISTINCT FROM 'array'
    THEN RAISE EXCEPTION 'observation_source_changed'; END IF;

  -- Count by ID before testing equality. An identical copy alongside a changed
  -- row with the same ID is ambiguous, as are two identical copies.
  SELECT count(*), bool_and(i.value=p_import) INTO v_matches,v_exact
    FROM jsonb_array_elements(v_imports) AS i(value)
    WHERE i.value->>'id'=v_import_id;
  IF v_matches<>1 OR v_exact IS NOT TRUE
    OR NOT EXISTS (SELECT 1 FROM public.publication_evidence
      WHERE user_id=p_user AND project_id=p_project AND id=p_id AND outcome='published')
  THEN RAISE EXCEPTION 'observation_source_changed'; END IF;

  v_digest := encode(sha256(convert_to(p_import::text,'UTF8')),'hex');
  SELECT * INTO v_old FROM public.publication_observations
    WHERE user_id=p_user AND project_id=p_project AND publication_id=p_id AND import_id=v_import_id;
  IF FOUND THEN
    IF v_old.import_hash=v_digest AND v_old.observation=p_observation THEN RETURN true; END IF;
    RAISE EXCEPTION 'observation_immutable';
  END IF;
  IF (SELECT count(*) FROM public.publication_observations
      WHERE user_id=p_user AND project_id=p_project AND publication_id=p_id)>=20
    THEN RAISE EXCEPTION 'observation_capacity'; END IF;
  INSERT INTO public.publication_observations
    (user_id,project_id,publication_id,import_id,import_hash,observation)
    VALUES(p_user,p_project,p_id,v_import_id,v_digest,p_observation);
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.link_publication_observation(uuid,text,uuid,jsonb,jsonb)
  FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.link_publication_observation(uuid,text,uuid,jsonb,jsonb)
  TO service_role;
