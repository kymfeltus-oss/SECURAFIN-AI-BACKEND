CREATE OR REPLACE FUNCTION feltus_base.list_project_members(p_project_id uuid)
RETURNS TABLE(user_id uuid, email text, role text, status text, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  IF NOT feltus_base.has_project_role(p_project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Project administrator access is required.' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT account.id, account.email, membership.role, membership.status, membership.created_at
      FROM feltus_base.project_memberships AS membership
      JOIN feltus_base.users AS account ON account.id = membership.user_id
     WHERE membership.project_id = p_project_id
     ORDER BY CASE membership.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'editor' THEN 2 ELSE 3 END, account.email;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.upsert_project_member(p_project_id uuid, p_email text, p_role text)
RETURNS TABLE(user_id uuid, email text, role text, status text, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  target_id uuid;
BEGIN
  IF actor_id IS NULL OR NOT feltus_base.has_project_role(p_project_id, actor_id, ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Project administrator access is required.' USING ERRCODE = '42501';
  END IF;
  IF p_email IS NULL OR length(btrim(p_email)) = 0 OR length(btrim(p_email)) > 254 OR p_role IS NULL OR p_role NOT IN ('admin', 'editor', 'viewer') THEN
    RAISE EXCEPTION 'Project membership details are invalid.' USING ERRCODE = '22023';
  END IF;
  SELECT account.id INTO target_id
    FROM feltus_base.users AS account
   WHERE account.email = lower(btrim(p_email))
     AND account.email_verified_at IS NOT NULL
     AND account.disabled_at IS NULL;
  IF target_id IS NULL THEN
    RAISE EXCEPTION 'A verified account was not found.' USING ERRCODE = 'P0002';
  END IF;
  INSERT INTO feltus_base.project_memberships(project_id, user_id, role, status)
  VALUES (p_project_id, target_id, p_role, 'active')
  ON CONFLICT (project_id, user_id) DO UPDATE
    SET role = EXCLUDED.role, status = 'active'
    WHERE feltus_base.project_memberships.role <> 'owner';
  IF NOT FOUND THEN
    RAISE EXCEPTION 'The project owner membership cannot be changed.' USING ERRCODE = '22023';
  END IF;
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id, details)
  VALUES (p_project_id, actor_id, 'user', 'project.member.upsert', 'user', target_id::text, jsonb_build_object('role', p_role));
  RETURN QUERY
    SELECT membership.user_id, account.email, membership.role, membership.status, membership.created_at
      FROM feltus_base.project_memberships AS membership
      JOIN feltus_base.users AS account ON account.id = membership.user_id
     WHERE membership.project_id = p_project_id AND membership.user_id = target_id;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.remove_project_member(p_project_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  owner_id uuid;
BEGIN
  IF actor_id IS NULL OR NOT feltus_base.has_project_role(p_project_id, actor_id, ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Project administrator access is required.' USING ERRCODE = '42501';
  END IF;
  SELECT project.owner_user_id INTO owner_id FROM feltus_base.projects AS project WHERE project.id = p_project_id;
  IF p_user_id = owner_id THEN
    RAISE EXCEPTION 'The project owner cannot be removed.' USING ERRCODE = '22023';
  END IF;
  DELETE FROM feltus_base.project_memberships WHERE project_id = p_project_id AND user_id = p_user_id;
  IF FOUND THEN
    INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id)
    VALUES (p_project_id, actor_id, 'user', 'project.member.remove', 'user', p_user_id::text);
  END IF;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION feltus_base.list_project_members(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.upsert_project_member(uuid, text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.remove_project_member(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.list_project_members(uuid) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.upsert_project_member(uuid, text, text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.remove_project_member(uuid, uuid) TO feltus_base_runtime;
