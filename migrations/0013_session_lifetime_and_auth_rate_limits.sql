-- Bound a session family to one absolute lifetime and revoke descendants if a rotated token is replayed.
ALTER TABLE feltus_base.auth_sessions
  ADD COLUMN session_family_id uuid,
  ADD COLUMN absolute_expires_at timestamptz;

UPDATE feltus_base.auth_sessions
   SET session_family_id = id,
       absolute_expires_at = created_at + interval '90 days',
       expires_at = LEAST(expires_at, created_at + interval '90 days');

ALTER TABLE feltus_base.auth_sessions
  ALTER COLUMN session_family_id SET NOT NULL,
  ALTER COLUMN absolute_expires_at SET NOT NULL,
  ADD CONSTRAINT auth_sessions_absolute_expiry_check CHECK (expires_at <= absolute_expires_at);

CREATE INDEX auth_sessions_family_idx ON feltus_base.auth_sessions(session_family_id) WHERE revoked_at IS NULL;

CREATE OR REPLACE FUNCTION feltus_base.create_session(p_user_id uuid, p_token_hash text, p_expires_at timestamptz)
RETURNS TABLE(session_id uuid, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  new_session_id uuid := gen_random_uuid();
  absolute_expiry timestamptz := now() + interval '90 days';
  requested_expiry timestamptz := LEAST(p_expires_at, now() + interval '30 days');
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
    INSERT INTO feltus_base.auth_sessions AS session(id, user_id, token_hash, expires_at, session_family_id, absolute_expires_at)
    VALUES (new_session_id, p_user_id, lower(p_token_hash), LEAST(requested_expiry, absolute_expiry), new_session_id, absolute_expiry)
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
       AND session.absolute_expires_at > now()
       AND account.disabled_at IS NULL
       AND account.email_verified_at IS NOT NULL
    RETURNING account.id, account.email, session.expires_at;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.rotate_session(p_old_token_hash text, p_new_token_hash text, p_expires_at timestamptz)
RETURNS TABLE(user_id uuid, email text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  old_session feltus_base.auth_sessions%ROWTYPE;
  new_expiry timestamptz;
BEGIN
  IF p_old_token_hash !~ '^[A-Fa-f0-9]{64}$'
     OR p_new_token_hash !~ '^[A-Fa-f0-9]{64}$'
     OR p_expires_at <= now()
     OR p_expires_at > now() + interval '31 days' THEN
    RAISE EXCEPTION 'Invalid session renewal.' USING ERRCODE = '22023';
  END IF;

  SELECT * INTO old_session
    FROM feltus_base.auth_sessions AS session
   WHERE session.token_hash = lower(p_old_token_hash)
   FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  -- Any attempted reuse of a consumed refresh token invalidates all descendants in its family.
  IF old_session.revoked_at IS NOT NULL THEN
    UPDATE feltus_base.auth_sessions
       SET revoked_at = COALESCE(revoked_at, now())
     WHERE session_family_id = old_session.session_family_id;
    RETURN;
  END IF;
  IF old_session.expires_at <= now() OR old_session.absolute_expires_at <= now() THEN RETURN; END IF;
  IF NOT EXISTS (
    SELECT 1 FROM feltus_base.users AS account
     WHERE account.id = old_session.user_id
       AND account.disabled_at IS NULL
       AND account.email_verified_at IS NOT NULL
  ) THEN
    UPDATE feltus_base.auth_sessions SET revoked_at = now() WHERE session_family_id = old_session.session_family_id;
    RETURN;
  END IF;

  new_expiry := LEAST(p_expires_at, now() + interval '30 days', old_session.absolute_expires_at);
  UPDATE feltus_base.auth_sessions SET revoked_at = now() WHERE id = old_session.id;
  RETURN QUERY
    INSERT INTO feltus_base.auth_sessions AS session(user_id, token_hash, expires_at, session_family_id, absolute_expires_at)
    VALUES (old_session.user_id, lower(p_new_token_hash), new_expiry, old_session.session_family_id, old_session.absolute_expires_at)
    RETURNING session.user_id,
      (SELECT account.email FROM feltus_base.users AS account WHERE account.id = session.user_id),
      session.expires_at;
END
$$;

CREATE OR REPLACE FUNCTION feltus_base.renew_session(p_token_hash text)
RETURNS TABLE(user_id uuid, email text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  RETURN QUERY
    UPDATE feltus_base.auth_sessions AS session
       SET last_seen_at = now(), expires_at = LEAST(now() + interval '30 days', session.absolute_expires_at)
      FROM feltus_base.users AS account
     WHERE session.token_hash = lower(p_token_hash)
       AND session.user_id = account.id
       AND session.revoked_at IS NULL
       AND session.expires_at > now()
       AND session.absolute_expires_at > now()
       AND account.disabled_at IS NULL
       AND account.email_verified_at IS NOT NULL
    RETURNING account.id, account.email, session.expires_at;
END
$$;

-- Shared fixed-window limits are keyed by an application-side HMAC, never by a raw IP address.
CREATE TABLE feltus_base.auth_rate_limits (
  key_hash char(64) PRIMARY KEY CHECK (key_hash ~ '^[a-f0-9]{64}$'),
  hit_count integer NOT NULL CHECK (hit_count > 0),
  expires_at timestamptz NOT NULL
);
CREATE INDEX auth_rate_limits_expiry_idx ON feltus_base.auth_rate_limits(expires_at);
ALTER TABLE feltus_base.auth_rate_limits ENABLE ROW LEVEL SECURITY;
ALTER TABLE feltus_base.auth_rate_limits FORCE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION feltus_base.consume_auth_rate_limit(p_key_hash text, p_maximum integer, p_window_seconds integer)
RETURNS TABLE(allowed boolean, remaining integer, retry_after_seconds integer)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  entry feltus_base.auth_rate_limits%ROWTYPE;
BEGIN
  IF p_key_hash !~ '^[a-f0-9]{64}$'
     OR p_maximum NOT BETWEEN 1 AND 1000
     OR p_window_seconds NOT BETWEEN 1 AND 86400 THEN
    RAISE EXCEPTION 'Invalid rate-limit request.' USING ERRCODE = '22023';
  END IF;

  -- Keep the table bounded during normal traffic without making every request scan expired keys.
  DELETE FROM feltus_base.auth_rate_limits AS expired
   WHERE expired.key_hash IN (
     SELECT candidate.key_hash FROM feltus_base.auth_rate_limits AS candidate
      WHERE candidate.expires_at <= now()
      ORDER BY candidate.expires_at
      LIMIT 100
   );

  INSERT INTO feltus_base.auth_rate_limits AS current(key_hash, hit_count, expires_at)
  VALUES (lower(p_key_hash), 1, now() + make_interval(secs => p_window_seconds))
  ON CONFLICT (key_hash) DO UPDATE
    SET hit_count = CASE WHEN current.expires_at <= now() THEN 1 ELSE current.hit_count + 1 END,
        expires_at = CASE WHEN current.expires_at <= now() THEN now() + make_interval(secs => p_window_seconds) ELSE current.expires_at END
  RETURNING current.* INTO entry;

  allowed := entry.hit_count <= p_maximum;
  remaining := GREATEST(0, p_maximum - entry.hit_count);
  retry_after_seconds := CASE WHEN allowed THEN 0 ELSE GREATEST(1, CEIL(EXTRACT(EPOCH FROM (entry.expires_at - now())))::integer) END;
  RETURN NEXT;
END
$$;

REVOKE ALL ON TABLE feltus_base.auth_rate_limits FROM PUBLIC;
REVOKE ALL ON FUNCTION feltus_base.consume_auth_rate_limit(text, integer, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.consume_auth_rate_limit(text, integer, integer) TO feltus_base_runtime;
