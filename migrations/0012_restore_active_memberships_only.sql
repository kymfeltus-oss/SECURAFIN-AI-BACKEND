CREATE OR REPLACE FUNCTION feltus_base.restore_project_members(p_restore_id uuid, p_members jsonb)
RETURNS TABLE(user_id uuid, role text, restored boolean)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  job feltus_base.project_restores%ROWTYPE := feltus_base.require_restore_job(p_restore_id);
  item jsonb;
  member_id uuid;
  member_role text;
BEGIN
  IF p_members IS NULL OR jsonb_typeof(p_members) <> 'array' OR jsonb_array_length(p_members) > 10000 THEN
    RAISE EXCEPTION 'Restore members must be an array.' USING ERRCODE = '22023';
  END IF;
  FOR item IN SELECT value FROM jsonb_array_elements(p_members) LOOP
    member_id := NULLIF(item->>'user_id', '')::uuid;
    member_role := CASE WHEN item->>'role' = 'owner' THEN 'admin' ELSE item->>'role' END;
    IF member_id IS NULL OR member_role NOT IN ('admin', 'editor', 'viewer') OR item->>'status' IS NULL OR item->>'status' NOT IN ('active', 'invited', 'suspended') THEN
      RAISE EXCEPTION 'A restored membership is invalid.' USING ERRCODE = '22023';
    END IF;
    user_id := member_id;
    role := member_role;
    restored := false;
    -- Inactive or invited source access is never escalated during restore. Existing target memberships are untouched.
    IF item->>'status' = 'active'
       AND member_id <> job.requested_by
       AND EXISTS (SELECT 1 FROM feltus_base.users AS account WHERE account.id = member_id AND account.email_verified_at IS NOT NULL AND account.disabled_at IS NULL)
       AND NOT EXISTS (SELECT 1 FROM feltus_base.project_memberships AS membership WHERE membership.project_id = job.target_project_id AND membership.user_id = member_id) THEN
      INSERT INTO feltus_base.project_memberships(project_id, user_id, role, status) VALUES (job.target_project_id, member_id, member_role, 'active');
      restored := true;
    END IF;
    RETURN NEXT;
  END LOOP;
END
$$;
