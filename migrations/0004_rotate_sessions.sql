CREATE OR REPLACE FUNCTION feltus_base.rotate_session(p_old_token_hash text, p_new_token_hash text, p_expires_at timestamptz)
RETURNS TABLE(user_id uuid, email text, expires_at timestamptz)
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
DECLARE
  session_user_id uuid;
BEGIN
  IF p_old_token_hash !~ '^[A-Fa-f0-9]{64}$'
     OR p_new_token_hash !~ '^[A-Fa-f0-9]{64}$'
     OR p_expires_at <= now()
     OR p_expires_at > now() + interval '31 days' THEN
    RAISE EXCEPTION 'Invalid session renewal.' USING ERRCODE = '22023';
  END IF;
  UPDATE feltus_base.auth_sessions AS session
     SET revoked_at = now()
   WHERE session.token_hash = lower(p_old_token_hash)
     AND session.revoked_at IS NULL
     AND session.expires_at > now()
  RETURNING session.user_id INTO session_user_id;
  IF session_user_id IS NULL OR NOT EXISTS (
    SELECT 1 FROM feltus_base.users AS account
     WHERE account.id = session_user_id
       AND account.disabled_at IS NULL
       AND account.email_verified_at IS NOT NULL
  ) THEN
    RETURN;
  END IF;
  INSERT INTO feltus_base.auth_sessions(user_id, token_hash, expires_at)
  VALUES (session_user_id, lower(p_new_token_hash), p_expires_at);
  RETURN QUERY
    SELECT account.id, account.email, p_expires_at
      FROM feltus_base.users AS account
     WHERE account.id = session_user_id;
END
$$;

REVOKE ALL ON FUNCTION feltus_base.rotate_session(text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.rotate_session(text, text, timestamptz) TO feltus_base_runtime;
