ALTER TABLE feltus_base.project_api_keys
  ADD COLUMN last_used_at timestamptz;

CREATE TABLE feltus_base.user_profiles (
  user_id uuid PRIMARY KEY REFERENCES feltus_base.users(id) ON DELETE CASCADE,
  display_name text NOT NULL DEFAULT '' CHECK (length(display_name) <= 120),
  avatar_url text,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE feltus_base.users ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.users FORCE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.auth_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.auth_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.auth_tokens ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.auth_tokens FORCE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.project_api_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.project_api_keys FORCE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.user_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.user_profiles FORCE ROW LEVEL SECURITY;
CREATE POLICY user_profiles_self_access ON feltus_base.user_profiles FOR ALL TO feltus_base_runtime
  USING (user_id = feltus_base.current_user_id())
  WITH CHECK (user_id = feltus_base.current_user_id());
GRANT SELECT, UPDATE ON feltus_base.user_profiles TO feltus_base_runtime;

CREATE OR REPLACE FUNCTION feltus_base.create_user_profile()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  INSERT INTO feltus_base.user_profiles(user_id) VALUES (NEW.id);
  RETURN NEW;
END
$$;
CREATE TRIGGER users_create_profile AFTER INSERT ON feltus_base.users
  FOR EACH ROW EXECUTE FUNCTION feltus_base.create_user_profile();

CREATE OR REPLACE FUNCTION feltus_base.renew_session(p_token_hash text)
RETURNS TABLE(user_id uuid, email text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  RETURN QUERY
    UPDATE feltus_base.auth_sessions AS session
       SET last_seen_at = now(), expires_at = LEAST(now() + interval '30 days', session.created_at + interval '90 days')
      FROM feltus_base.users AS account
     WHERE session.token_hash = lower(p_token_hash)
       AND session.user_id = account.id
       AND session.revoked_at IS NULL
       AND session.expires_at > now()
       AND account.disabled_at IS NULL
       AND account.email_verified_at IS NOT NULL
    RETURNING account.id, account.email, session.expires_at;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.create_api_key(
  p_project_id uuid,
  p_name text,
  p_key_type text,
  p_key_prefix text,
  p_token_hash text,
  p_scopes text[],
  p_expires_at timestamptz DEFAULT NULL
)
RETURNS TABLE(key_id uuid, key_prefix text, key_type text, scopes text[], created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  created_key feltus_base.project_api_keys%ROWTYPE;
  allowed_scopes constant text[] := ARRAY['data:read', 'data:write', 'schema:read', 'schema:write', 'auth:signup', 'storage:read', 'storage:write', 'realtime:subscribe', 'project:admin', '*'];
BEGIN
  IF actor_id IS NULL OR NOT feltus_base.has_project_role(p_project_id, actor_id, ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Project administrator access is required.' USING ERRCODE = '42501';
  END IF;
  IF p_name IS NULL OR length(btrim(p_name)) NOT BETWEEN 1 AND 100
     OR p_key_type NOT IN ('public', 'service')
     OR p_key_prefix !~ '^fb_(pub|srv)_[A-Fa-f0-9]{8}$'
     OR (p_key_type = 'public' AND p_key_prefix !~ '^fb_pub_[A-Fa-f0-9]{8}$')
     OR (p_key_type = 'service' AND p_key_prefix !~ '^fb_srv_[A-Fa-f0-9]{8}$')
     OR p_token_hash !~ '^[A-Fa-f0-9]{64}$'
     OR p_scopes IS NULL OR cardinality(p_scopes) = 0
     OR EXISTS (SELECT 1 FROM unnest(p_scopes) AS scope WHERE scope <> ALL (allowed_scopes))
     OR (p_key_type = 'public' AND EXISTS (
       SELECT 1 FROM unnest(p_scopes) AS scope
        WHERE scope NOT IN ('data:read', 'schema:read', 'auth:signup', 'storage:read', 'realtime:subscribe')
     ))
     OR (p_key_type = 'service' AND '*' = ANY(p_scopes) AND cardinality(p_scopes) <> 1)
     OR (p_expires_at IS NOT NULL AND (p_expires_at <= now() OR p_expires_at > now() + interval '5 years')) THEN
    RAISE EXCEPTION 'Invalid project credential.' USING ERRCODE = '22023';
  END IF;
  INSERT INTO feltus_base.project_api_keys(project_id, name, key_type, key_prefix, token_hash, scopes, created_by, expires_at)
  VALUES (p_project_id, btrim(p_name), p_key_type, p_key_prefix, lower(p_token_hash), p_scopes, actor_id, p_expires_at)
  RETURNING * INTO created_key;
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id)
  VALUES (p_project_id, actor_id, 'user', 'api_key.create', 'api_key', created_key.id::text);
  RETURN QUERY SELECT created_key.id, created_key.key_prefix, created_key.key_type, created_key.scopes, created_key.created_at;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.list_api_keys(p_project_id uuid)
RETURNS TABLE(key_id uuid, name text, key_prefix text, key_type text, scopes text[], created_at timestamptz, expires_at timestamptz, revoked_at timestamptz, last_used_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  IF NOT feltus_base.has_project_role(p_project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Project administrator access is required.' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT credential.id, credential.name, credential.key_prefix, credential.key_type, credential.scopes, credential.created_at, credential.expires_at, credential.revoked_at, credential.last_used_at
      FROM feltus_base.project_api_keys AS credential
     WHERE credential.project_id = p_project_id
     ORDER BY credential.created_at DESC;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.revoke_api_key(p_project_id uuid, p_key_id uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  IF NOT feltus_base.has_project_role(p_project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']) THEN
    RAISE EXCEPTION 'Project administrator access is required.' USING ERRCODE = '42501';
  END IF;
  UPDATE feltus_base.project_api_keys AS credential
     SET revoked_at = COALESCE(credential.revoked_at, now())
   WHERE credential.project_id = p_project_id AND credential.id = p_key_id AND credential.revoked_at IS NULL;
  IF FOUND THEN
    INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id)
    VALUES (p_project_id, feltus_base.current_user_id(), 'user', 'api_key.revoke', 'api_key', p_key_id::text);
  END IF;
  RETURN FOUND;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.authenticate_api_key(p_token_hash text)
RETURNS TABLE(project_id uuid, key_type text, scopes text[], owner_user_id uuid)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  IF p_token_hash !~ '^[A-Fa-f0-9]{64}$' THEN RETURN; END IF;
  RETURN QUERY
    UPDATE feltus_base.project_api_keys AS credential
       SET last_used_at = now()
      FROM feltus_base.projects AS project
     WHERE credential.project_id = project.id
       AND credential.token_hash = lower(p_token_hash)
       AND credential.revoked_at IS NULL
       AND (credential.expires_at IS NULL OR credential.expires_at > now())
       AND project.status = 'active'
    RETURNING credential.project_id, credential.key_type, credential.scopes, project.owner_user_id;
END
$$;

REVOKE ALL ON TABLE feltus_base.user_profiles FROM PUBLIC;
REVOKE ALL ON TABLE feltus_base.project_api_keys FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.create_user_profile() FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.renew_session(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.create_api_key(uuid, text, text, text, text, text[], timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.list_api_keys(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.revoke_api_key(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.authenticate_api_key(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.renew_session(text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.create_api_key(uuid, text, text, text, text, text[], timestamptz) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.list_api_keys(uuid) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.revoke_api_key(uuid, uuid) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.authenticate_api_key(text) TO feltus_base_runtime;
