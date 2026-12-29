-- Bind the owner's confirmation to the complete slot, not a single surviving
-- request. Workspace, scheduler and stage writers use the same account lock.
CREATE FUNCTION public.cancel_reviewed_weekly_slot(p_user uuid, p_project text, p_review jsonb)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path='' AS $$
DECLARE
  v_week text := p_review->>'weekStart';
  v_slot timestamptz;
  v_zone text;
  v_revision integer;
  v_lease public.auto_scheduler_leases%ROWTYPE;
  v_entries jsonb;
  v_valid boolean;
  v_lease_matches boolean;
  v_changed integer;
BEGIN
  IF jsonb_typeof(p_review) IS DISTINCT FROM 'object'
    OR octet_length(p_review::text) > 4096
    OR p_review->>'projectId' IS DISTINCT FROM p_project
    OR coalesce(v_week,'') !~ '^[1-9][0-9]{3}-[0-9]{2}-[0-9]{2}$'
    OR coalesce(p_review->>'publishAt','') !~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{3}Z$'
  THEN RETURN false; END IF;
  BEGIN
    IF extract(isodow FROM v_week::date) <> 1 THEN RETURN false; END IF;
    v_slot := (p_review->>'publishAt')::timestamptz;
  EXCEPTION WHEN invalid_datetime_format OR datetime_field_overflow THEN
    RETURN false;
  END;

  PERFORM public.assert_knowledge_project(p_user,p_project,true);
  IF NOT EXISTS(SELECT 1 FROM public.workspace_meta WHERE user_id=p_user AND rev IS NOT NULL)
    THEN RETURN false; END IF;
  -- Match the scheduler's trimmed project time zone and Stockholm default.
  -- Historical periods are stored on stages, not inferred from today's zone.
  SELECT coalesce(nullif(regexp_replace(data->'autoScheduler'->>'timeZone',
      '^[[:space:]]+|[[:space:]]+$','','g'),''),'Europe/Stockholm')
    INTO v_zone FROM public.workspace_entities
    WHERE user_id=p_user AND collection='projects' AND entity_id=p_project
      AND coalesce(jsonb_typeof(data->'autoScheduler'->'timeZone'),'null') IN ('string','null')
    FOR UPDATE;
  IF v_zone IS NULL OR length(v_zone)>128 OR v_zone IS DISTINCT FROM p_review->>'timeZone'
    THEN RETURN false; END IF;
  BEGIN
    PERFORM v_slot AT TIME ZONE v_zone;
  EXCEPTION WHEN invalid_parameter_value THEN
    RETURN false;
  END;
  SELECT revision INTO v_revision FROM public.project_scheduler_control
    WHERE user_id=p_user AND project_id=p_project FOR UPDATE;
  SELECT * INTO v_lease FROM public.auto_scheduler_leases
    WHERE user_id=p_user AND project_id=p_project FOR UPDATE;
  IF v_lease.status='active' AND v_lease.lease_until>clock_timestamp() THEN RETURN false; END IF;

  -- The delivery trigger writes content before stages. Hold the asset stable
  -- for the same outputChanged check as read_weekly_preparation_stages.
  PERFORM 1 FROM public.workspace_entities e
    JOIN public.weekly_preparation_stages s ON e.user_id=s.user_id AND e.entity_id=s.output_id::text
    WHERE s.user_id=p_user AND s.project_id=p_project AND s.publish_at=v_slot
      AND s.stage='content' AND e.collection='content' FOR SHARE OF e;
  -- No period filter here. The original cancellation changes every stage
  -- at this instant, even if one belongs to a different preparation week.
  PERFORM 1 FROM public.weekly_preparation_stages s
    WHERE s.user_id=p_user AND s.project_id=p_project AND s.publish_at=v_slot
    ORDER BY s.stage FOR UPDATE;

  SELECT bool_and(s.period='week:'||v_week AND s.state IN ('unknown','retained','running')
      AND s.stage IN ('research','content','image')
      AND (s.delivered_at IS NULL OR (isfinite(s.delivered_at)
        AND extract(year FROM s.delivered_at) BETWEEN 1 AND 9999))),
    bool_or(s.lease_token=v_lease.token),
    jsonb_agg(jsonb_build_object(
      'requestId',s.request_id, 'outputId',s.output_id, 'stage',s.stage,
      -- There is no live lease under the lock, so running reads as unknown.
      'state',CASE WHEN s.state='running' THEN 'unknown' ELSE s.state END,
      'deliveredAt',s.delivered_at,
      'outputChanged',s.stage='content' AND s.delivery_hash IS NOT NULL AND EXISTS (
        SELECT 1 FROM public.workspace_entities e WHERE e.user_id=s.user_id
          AND e.collection='content' AND e.entity_id=s.output_id::text
          AND md5(e.data::text)<>s.delivery_hash
      )
    ) ORDER BY CASE s.stage WHEN 'research' THEN 1 WHEN 'content' THEN 2 ELSE 3 END)
    INTO v_valid,v_lease_matches,v_entries FROM public.weekly_preparation_stages s
    WHERE s.user_id=p_user AND s.project_id=p_project AND s.publish_at=v_slot;
  -- Exact JSON equality checks required fields, types, array order and
  -- cardinality, rejecting extra keys and any stale delivery evidence.
  IF v_valid IS NOT TRUE OR p_review IS DISTINCT FROM jsonb_build_object(
    'projectId',p_project, 'weekStart',v_week, 'timeZone',v_zone,
    'revision',coalesce(v_revision,0),
    'publishAt',to_char(v_slot AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    'entries',v_entries
  ) THEN RETURN false; END IF;

  -- Preserve the queue guard from cancel_weekly_preparation_slot. That
  -- legacy function releases *any* weekly lease on the project, including
  -- unrelated attempts, so it cannot perform this narrower transition.
  IF EXISTS(SELECT 1 FROM public.scheduled_publishes
    WHERE user_id=p_user AND project_id=p_project AND publish_at=v_slot
      AND status IN ('pending','publishing','review_required'))
    THEN RAISE EXCEPTION 'weekly_cancel_queue_first'; END IF;

  UPDATE public.weekly_preparation_stages SET state='cancelled',finished_at=clock_timestamp()
    WHERE user_id=p_user AND project_id=p_project AND publish_at=v_slot AND period='week:'||v_week;
  GET DIAGNOSTICS v_changed=ROW_COUNT;
  IF v_changed<>jsonb_array_length(v_entries) THEN RAISE EXCEPTION 'weekly_stage_unavailable'; END IF;

  -- A different attempt (even in the same week) may require its own
  -- reconciliation without having created any stages. Preserve that hold.
  IF v_lease_matches AND NOT EXISTS(SELECT 1 FROM public.weekly_preparation_stages
    WHERE user_id=p_user AND project_id=p_project AND state IN ('running','unknown')) THEN
    UPDATE public.auto_scheduler_leases SET status='released',finished_at=clock_timestamp()
      WHERE user_id=p_user AND project_id=p_project AND planned_period='week:'||v_week
        AND token=v_lease.token AND (status='unknown' OR (status='active' AND lease_until<=clock_timestamp()));
  END IF;
  -- Invalidate notification reads even when the lease was already released.
  UPDATE public.workspace_meta SET rev=rev+1 WHERE user_id=p_user;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.cancel_reviewed_weekly_slot(uuid,text,jsonb) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.cancel_reviewed_weekly_slot(uuid,text,jsonb) TO service_role;
