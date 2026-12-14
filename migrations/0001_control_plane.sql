CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE SCHEMA IF NOT EXISTS feltus_base;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'feltus_base_runtime') THEN
    CREATE ROLE feltus_base_runtime NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

CREATE TABLE feltus_base.users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  email text NOT NULL,
  password_hash text NOT NULL,
  email_verified_at timestamptz,
  disabled_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_email_format CHECK (email = lower(email) AND email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
  CONSTRAINT users_password_hash_format CHECK (password_hash ~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[A-Fa-f0-9]+\$[A-Fa-f0-9]+$')
);
CREATE UNIQUE INDEX users_email_unique ON feltus_base.users (lower(email));

CREATE TABLE feltus_base.projects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_user_id uuid NOT NULL REFERENCES feltus_base.users(id) ON DELETE RESTRICT,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  schema_name text NOT NULL UNIQUE,
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'deleting')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE feltus_base.project_memberships (
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  user_id uuid NOT NULL REFERENCES feltus_base.users(id) ON DELETE RESTRICT,
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'editor', 'viewer')),
  status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'invited', 'suspended')),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, user_id)
);
CREATE INDEX project_memberships_user_idx ON feltus_base.project_memberships (user_id, project_id) WHERE status = 'active';

CREATE TABLE feltus_base.auth_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES feltus_base.users(id) ON DELETE CASCADE,
  token_hash char(64) NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_sessions_user_active_idx ON feltus_base.auth_sessions (user_id, expires_at) WHERE revoked_at IS NULL;

CREATE TABLE feltus_base.auth_tokens (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES feltus_base.users(id) ON DELETE CASCADE,
  token_type text NOT NULL CHECK (token_type IN ('email_verification', 'password_reset')),
  token_hash char(64) NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX auth_tokens_user_type_idx ON feltus_base.auth_tokens (user_id, token_type, expires_at) WHERE consumed_at IS NULL;

CREATE TABLE feltus_base.project_api_keys (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
  key_type text NOT NULL CHECK (key_type IN ('public', 'service')),
  key_prefix text NOT NULL,
  token_hash char(64) NOT NULL UNIQUE,
  scopes text[] NOT NULL DEFAULT '{}',
  created_by uuid NOT NULL REFERENCES feltus_base.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz,
  revoked_at timestamptz
);
CREATE INDEX project_api_keys_project_idx ON feltus_base.project_api_keys (project_id, created_at DESC);

CREATE TABLE feltus_base.models (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{0,39}$'),
  schema_name text NOT NULL,
  table_name text NOT NULL,
  created_by uuid NOT NULL REFERENCES feltus_base.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, name),
  UNIQUE (schema_name, table_name)
);

CREATE TABLE feltus_base.model_columns (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  model_id uuid NOT NULL REFERENCES feltus_base.models(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (name ~ '^[a-z][a-z0-9_]{0,39}$'),
  data_type text NOT NULL CHECK (data_type IN ('text', 'integer', 'bigint', 'numeric', 'boolean', 'date', 'timestamptz', 'uuid', 'jsonb')),
  nullable boolean NOT NULL DEFAULT true,
  ordinal integer NOT NULL CHECK (ordinal > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (model_id, name),
  UNIQUE (model_id, ordinal)
);

CREATE TABLE feltus_base.storage_buckets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  name text NOT NULL CHECK (name ~ '^[a-z0-9_-]{1,40}$'),
  is_public boolean NOT NULL DEFAULT false,
  max_file_bytes bigint NOT NULL DEFAULT 10485760 CHECK (max_file_bytes BETWEEN 1 AND 1073741824),
  allowed_mime_types text[] NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, name),
  UNIQUE (id, project_id)
);

CREATE TABLE feltus_base.storage_objects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  bucket_id uuid NOT NULL,
  object_key text NOT NULL CHECK (length(object_key) BETWEEN 1 AND 1024),
  owner_user_id uuid NOT NULL REFERENCES feltus_base.users(id) ON DELETE RESTRICT,
  mime_type text NOT NULL,
  size_bytes bigint NOT NULL CHECK (size_bytes >= 0),
  sha256 char(64) NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (bucket_id, project_id) REFERENCES feltus_base.storage_buckets(id, project_id) ON DELETE CASCADE,
  UNIQUE (bucket_id, object_key)
);
CREATE INDEX storage_objects_project_idx ON feltus_base.storage_objects (project_id, created_at DESC);

CREATE TABLE feltus_base.project_migrations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  name text NOT NULL,
  checksum char(64) NOT NULL,
  applied_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (project_id, name)
);

CREATE TABLE feltus_base.backups (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id uuid NOT NULL REFERENCES feltus_base.projects(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('queued', 'running', 'verified', 'failed', 'restored')),
  database_checksum char(64),
  storage_checksum char(64),
  manifest jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_by uuid NOT NULL REFERENCES feltus_base.users(id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  verified_at timestamptz,
  restored_at timestamptz
);

CREATE TABLE feltus_base.audit_events (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  project_id uuid REFERENCES feltus_base.projects(id) ON DELETE SET NULL,
  actor_user_id uuid REFERENCES feltus_base.users(id) ON DELETE SET NULL,
  actor_kind text NOT NULL CHECK (actor_kind IN ('user', 'service', 'system')),
  action text NOT NULL CHECK (length(action) BETWEEN 1 AND 120),
  resource_type text,
  resource_id text,
  details jsonb NOT NULL DEFAULT '{}'::jsonb,
  occurred_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_events_project_idx ON feltus_base.audit_events (project_id, occurred_at DESC);

CREATE OR REPLACE FUNCTION feltus_base.current_user_id()
RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT NULLIF(current_setting('feltus_base.user_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION feltus_base.current_project_id()
RETURNS uuid
LANGUAGE sql STABLE PARALLEL SAFE
AS $$ SELECT NULLIF(current_setting('feltus_base.project_id', true), '')::uuid $$;

CREATE OR REPLACE FUNCTION feltus_base.has_project_role(p_project_id uuid, p_user_id uuid, p_roles text[] DEFAULT NULL)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM feltus_base.project_memberships AS membership
     WHERE membership.project_id = p_project_id
       AND membership.user_id = p_user_id
       AND membership.status = 'active'
       AND (p_roles IS NULL OR membership.role = ANY (p_roles))
  )
$$;

CREATE OR REPLACE FUNCTION feltus_base.create_user(p_email text, p_password_hash text)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  created_user_id uuid;
BEGIN
  IF p_email IS NULL OR length(p_email) > 254 OR p_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
     OR p_email <> lower(p_email) OR p_password_hash !~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[A-Fa-f0-9]+\$[A-Fa-f0-9]+$' THEN
    RAISE EXCEPTION 'Invalid account registration.' USING ERRCODE = '22023';
  END IF;
  INSERT INTO feltus_base.users(email, password_hash)
  VALUES (p_email, p_password_hash)
  RETURNING id INTO created_user_id;
  RETURN created_user_id;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.get_user_for_auth(p_email text)
RETURNS TABLE(user_id uuid, email text, password_hash text, email_verified boolean, disabled boolean)
LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
  SELECT account.id, account.email, account.password_hash,
         account.email_verified_at IS NOT NULL, account.disabled_at IS NOT NULL
    FROM feltus_base.users AS account
   WHERE account.email = lower(p_email)
   LIMIT 1
$$;

CREATE OR REPLACE FUNCTION feltus_base.issue_auth_token(p_user_id uuid, p_type text, p_token_hash text, p_expires_at timestamptz)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  IF p_type NOT IN ('email_verification', 'password_reset') OR p_token_hash !~ '^[A-Fa-f0-9]{64}$'
     OR p_expires_at <= now() OR p_expires_at > now() + interval '2 days' THEN
    RAISE EXCEPTION 'Invalid authentication token.' USING ERRCODE = '22023';
  END IF;
  UPDATE feltus_base.auth_tokens
     SET consumed_at = now()
   WHERE user_id = p_user_id AND token_type = p_type AND consumed_at IS NULL;
  INSERT INTO feltus_base.auth_tokens(user_id, token_type, token_hash, expires_at)
  VALUES (p_user_id, p_type, lower(p_token_hash), p_expires_at);
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.verify_email(p_token_hash text)
RETURNS TABLE(user_id uuid, email text)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  token_user_id uuid;
BEGIN
  UPDATE feltus_base.auth_tokens AS token
     SET consumed_at = now()
   WHERE token.token_hash = lower(p_token_hash)
     AND token.token_type = 'email_verification'
     AND token.consumed_at IS NULL
     AND token.expires_at > now()
  RETURNING token.user_id INTO token_user_id;
  IF token_user_id IS NULL THEN RETURN; END IF;
  UPDATE feltus_base.users AS account
     SET email_verified_at = COALESCE(account.email_verified_at, now()), updated_at = now()
   WHERE account.id = token_user_id;
  RETURN QUERY SELECT account.id, account.email FROM feltus_base.users AS account WHERE account.id = token_user_id;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.reset_password(p_token_hash text, p_password_hash text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  token_user_id uuid;
BEGIN
  IF p_password_hash !~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[A-Fa-f0-9]+\$[A-Fa-f0-9]+$' THEN
    RAISE EXCEPTION 'Invalid password credential.' USING ERRCODE = '22023';
  END IF;
  UPDATE feltus_base.auth_tokens AS token
     SET consumed_at = now()
   WHERE token.token_hash = lower(p_token_hash)
     AND token.token_type = 'password_reset'
     AND token.consumed_at IS NULL
     AND token.expires_at > now()
  RETURNING token.user_id INTO token_user_id;
  IF token_user_id IS NULL THEN RETURN false; END IF;
  UPDATE feltus_base.users AS account
     SET password_hash = p_password_hash, updated_at = now()
   WHERE account.id = token_user_id AND account.disabled_at IS NULL;
  UPDATE feltus_base.auth_sessions SET revoked_at = now()
   WHERE user_id = token_user_id AND revoked_at IS NULL;
  RETURN FOUND;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.create_session(p_user_id uuid, p_token_hash text, p_expires_at timestamptz)
RETURNS TABLE(session_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  IF p_token_hash !~ '^[A-Fa-f0-9]{64}$' OR p_expires_at <= now() OR p_expires_at > now() + interval '31 days' THEN
    RAISE EXCEPTION 'Invalid session.' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (
    SELECT 1 FROM feltus_base.users AS account
     WHERE account.id = p_user_id AND account.email_verified_at IS NOT NULL AND account.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'Account cannot start a session.' USING ERRCODE = '28000';
  END IF;
  RETURN QUERY
    INSERT INTO feltus_base.auth_sessions AS session(user_id, token_hash, expires_at)
    VALUES (p_user_id, lower(p_token_hash), p_expires_at)
    RETURNING session.id, session.expires_at;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.read_session(p_token_hash text)
RETURNS TABLE(user_id uuid, email text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  RETURN QUERY
    UPDATE feltus_base.auth_sessions AS session
       SET last_seen_at = now()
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

CREATE OR REPLACE FUNCTION feltus_base.revoke_session(p_token_hash text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  UPDATE feltus_base.auth_sessions
     SET revoked_at = COALESCE(revoked_at, now())
   WHERE token_hash = lower(p_token_hash) AND revoked_at IS NULL;
  RETURN FOUND;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.create_project(p_name text)
RETURNS TABLE(project_id uuid, project_name text, created_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  actor_id uuid := feltus_base.current_user_id();
  new_id uuid := gen_random_uuid();
  generated_schema text := 'feltus_p_' || replace(new_id::text, '-', '');
BEGIN
  IF actor_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM feltus_base.users AS account
     WHERE account.id = actor_id AND account.email_verified_at IS NOT NULL AND account.disabled_at IS NULL
  ) THEN
    RAISE EXCEPTION 'A verified account is required.' USING ERRCODE = '28000';
  END IF;
  IF p_name IS NULL OR length(btrim(p_name)) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'Project name must contain 1 to 100 characters.' USING ERRCODE = '22023';
  END IF;
  INSERT INTO feltus_base.projects(id, owner_user_id, name, schema_name)
  VALUES (new_id, actor_id, btrim(p_name), generated_schema);
  INSERT INTO feltus_base.project_memberships(project_id, user_id, role)
  VALUES (new_id, actor_id, 'owner');
  EXECUTE format('CREATE SCHEMA %I', generated_schema);
  EXECUTE format('GRANT USAGE ON SCHEMA %I TO feltus_base_runtime', generated_schema);
  INSERT INTO feltus_base.audit_events(project_id, actor_user_id, actor_kind, action, resource_type, resource_id)
  VALUES (new_id, actor_id, 'user', 'project.create', 'project', new_id::text);
  RETURN QUERY SELECT new_id, btrim(p_name), now();
END
$$;

ALTER TABLE feltus_base.projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.projects FORCE ROW LEVEL SECURITY;
CREATE POLICY projects_member_read ON feltus_base.projects FOR SELECT TO feltus_base_runtime
  USING (feltus_base.has_project_role(id, feltus_base.current_user_id()));

ALTER TABLE feltus_base.project_memberships ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.project_memberships FORCE ROW LEVEL SECURITY;
CREATE POLICY project_memberships_member_read ON feltus_base.project_memberships FOR SELECT TO feltus_base_runtime
  USING (user_id = feltus_base.current_user_id()
    OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']));

ALTER TABLE feltus_base.models ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.models FORCE ROW LEVEL SECURITY;
CREATE POLICY models_member_read ON feltus_base.models FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id()));

ALTER TABLE feltus_base.model_columns ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.model_columns FORCE ROW LEVEL SECURITY;
CREATE POLICY model_columns_member_read ON feltus_base.model_columns FOR SELECT TO feltus_base_runtime
  USING (EXISTS (
    SELECT 1 FROM feltus_base.models AS model
     WHERE model.id = model_id
       AND model.project_id = feltus_base.current_project_id()
       AND feltus_base.has_project_role(model.project_id, feltus_base.current_user_id())
  ));

ALTER TABLE feltus_base.storage_buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.storage_buckets FORCE ROW LEVEL SECURITY;
CREATE POLICY storage_buckets_member_access ON feltus_base.storage_buckets FOR ALL TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id()))
  WITH CHECK (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor']));

ALTER TABLE feltus_base.storage_objects ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.storage_objects FORCE ROW LEVEL SECURITY;
CREATE POLICY storage_objects_owner_access ON feltus_base.storage_objects FOR ALL TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id())
    AND (owner_user_id = feltus_base.current_user_id()
      OR feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin'])))
  WITH CHECK (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin', 'editor'])
    AND owner_user_id = feltus_base.current_user_id());

ALTER TABLE feltus_base.project_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.project_migrations FORCE ROW LEVEL SECURITY;
CREATE POLICY project_migrations_admin_read ON feltus_base.project_migrations FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']));

ALTER TABLE feltus_base.backups ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.backups FORCE ROW LEVEL SECURITY;
CREATE POLICY backups_admin_read ON feltus_base.backups FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id(), ARRAY['owner', 'admin']));

ALTER TABLE feltus_base.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.audit_events FORCE ROW LEVEL SECURITY;
CREATE POLICY audit_events_member_read ON feltus_base.audit_events FOR SELECT TO feltus_base_runtime
  USING (project_id = feltus_base.current_project_id()
    AND feltus_base.has_project_role(project_id, feltus_base.current_user_id()));

GRANT USAGE ON SCHEMA feltus_base TO feltus_base_runtime;
GRANT SELECT ON feltus_base.projects, feltus_base.project_memberships,
  feltus_base.models, feltus_base.model_columns,
  feltus_base.storage_buckets, feltus_base.storage_objects,
  feltus_base.project_migrations, feltus_base.backups, feltus_base.audit_events
TO feltus_base_runtime;
GRANT INSERT, UPDATE, DELETE ON feltus_base.storage_buckets, feltus_base.storage_objects TO feltus_base_runtime;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA feltus_base TO feltus_base_runtime;

REVOKE ALL ON ALL TABLES IN SCHEMA feltus_base FROM PUBLIC;
REVOKE ALL ON ALL FUNCTIONS IN SCHEMA feltus_base FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.current_user_id() TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.current_project_id() TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.has_project_role(uuid, uuid, text[]) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.create_user(text, text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.get_user_for_auth(text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.issue_auth_token(uuid, text, text, timestamptz) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.verify_email(text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.reset_password(text, text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.create_session(uuid, text, timestamptz) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.read_session(text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.revoke_session(text) TO feltus_base_runtime;
GRANT EXECUTE ON FUNCTION feltus_base.create_project(text) TO feltus_base_runtime;
