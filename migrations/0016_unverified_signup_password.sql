-- Account pre-hijacking fix. A repeated signup for an address that is not yet verified previously re-sent the
-- verification link but kept the password chosen by the FIRST signup, so whoever registered an address first
-- (without access to its inbox) could sign in once the real owner verified it. The latest signup now sets the
-- password of an unverified account; issue_auth_token already invalidates every earlier verification link, so
-- only the newest link verifies, and it verifies the newest password. Verified and disabled accounts are never
-- changed here.
CREATE OR REPLACE FUNCTION feltus_base.replace_unverified_password(p_user_id uuid, p_password_hash text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog, feltus_base
AS $$
BEGIN
  IF p_user_id IS NULL OR p_password_hash IS NULL
     OR p_password_hash !~ '^scrypt\$[0-9]+\$[0-9]+\$[0-9]+\$[A-Fa-f0-9]+\$[A-Fa-f0-9]+$' THEN
    RAISE EXCEPTION 'Invalid password credential.' USING ERRCODE = '22023';
  END IF;
  UPDATE feltus_base.users AS account
     SET password_hash = p_password_hash, updated_at = now()
   WHERE account.id = p_user_id
     AND account.email_verified_at IS NULL
     AND account.disabled_at IS NULL;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION feltus_base.replace_unverified_password(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION feltus_base.replace_unverified_password(uuid, text) TO feltus_base_runtime;
