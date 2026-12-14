import crypto from "node:crypto";
import { hashPassword, normalizeEmail, validatePassword, verifyPasswordOrDummy } from "./passwords.js";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;
const RESET_TTL_MS = 20 * 60 * 1000;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function digest(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function randomToken() {
  return crypto.randomBytes(32).toString("base64url");
}

function authError(code, status, message) {
  return Object.assign(new Error(message), { code, status });
}

function assertToken(value) {
  if (typeof value !== "string" || !TOKEN_PATTERN.test(value)) {
    throw authError("AUTH_TOKEN_INVALID", 400, "The authentication token is invalid or expired.");
  }
}

function verificationUrl(baseUrl, token, type) {
  const url = new URL(type === "email_verification" ? "/api/auth/verify" : "/api/auth/password", baseUrl);
  url.searchParams.set("token", token);
  return url.toString();
}

export function createAuthService({ database, emailDelivery = null, publicUrl, now = () => Date.now() }) {
  if (!database || typeof database.withTransaction !== "function") throw new TypeError("A database service is required.");
  if (typeof publicUrl !== "string" || !/^https?:\/\//i.test(publicUrl)) throw new TypeError("A valid public URL is required.");

  async function signup({ email: emailInput, password }) {
    const email = normalizeEmail(emailInput);
    if (!email) throw authError("AUTH_INPUT_INVALID", 400, "Enter a valid email address.");
    const passwordError = validatePassword(password);
    if (passwordError) throw authError("PASSWORD_INVALID", 400, passwordError);
    if (typeof emailDelivery?.sendVerification !== "function") {
      throw authError("EMAIL_DELIVERY_UNAVAILABLE", 503, "Email verification is not configured.");
    }
    const token = randomToken();
    // Hashed for every signup, before any lookup, so response time does not reveal whether an address is
    // already registered, and no database connection is held while scrypt runs.
    const passwordHash = await hashPassword(password);
    try {
      const created = await database.withTransaction({}, async client => {
        const existing = await client.query("SELECT * FROM feltus_base.get_user_for_auth($1)", [email]);
        const found = existing.rows[0];
        if (found && (found.email_verified || found.disabled)) return { send: false };
        let userId = found?.user_id;
        if (!found) {
          const inserted = await client.query("SELECT feltus_base.create_user($1, $2) AS id", [email, passwordHash]);
          userId = inserted.rows[0].id;
        } else {
          // The newest signup for an unverified address owns its password; issuing the token below invalidates
          // every earlier verification link (prevents account pre-hijacking).
          await client.query("SELECT feltus_base.replace_unverified_password($1, $2)", [userId, passwordHash]);
        }
        await client.query(
          "SELECT feltus_base.issue_auth_token($1, 'email_verification', $2, $3)",
          [userId, digest(token), new Date(now() + VERIFICATION_TTL_MS)]
        );
        return { send: true };
      });
      if (created.send) await emailDelivery.sendVerification({ to: email, url: verificationUrl(publicUrl, token, "email_verification") });
      return { accepted: true, verification_required: true };
    } catch (error) {
      if (error.code === "23505") return { accepted: true, verification_required: true };
      throw error;
    }
  }

  async function verifyEmail({ token }) {
    assertToken(token);
    return database.withTransaction({}, async client => {
      const result = await client.query("SELECT * FROM feltus_base.verify_email($1)", [digest(token)]);
      if (!result.rows[0]) throw authError("AUTH_TOKEN_INVALID", 400, "The authentication token is invalid or expired.");
      return { user: { id: result.rows[0].user_id, email: result.rows[0].email } };
    });
  }

  async function login({ email: emailInput, password }) {
    const email = normalizeEmail(emailInput) || "invalid@example.invalid";
    const result = await database.withTransaction({}, client => client.query("SELECT * FROM feltus_base.get_user_for_auth($1)", [email]));
    const account = result.rows[0] || null;
    const validPassword = await verifyPasswordOrDummy(password, account?.password_hash);
    if (!account || !validPassword || account.disabled || !account.email_verified) {
      throw authError("AUTH_INVALID_CREDENTIALS", 401, "Email or password is invalid.");
    }
    const token = randomToken();
    const session = await database.withTransaction({}, async client => {
      const created = await client.query(
        "SELECT * FROM feltus_base.create_session($1, $2, $3)",
        [account.user_id, digest(token), new Date(now() + SESSION_TTL_MS)]
      );
      return created.rows[0];
    });
    return { user: { id: account.user_id, email: account.email }, token, expires_at: session.expires_at };
  }

  async function authenticate(token) {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return null;
    const result = await database.withTransaction({}, client => client.query("SELECT * FROM feltus_base.read_session($1)", [digest(token)]));
    const session = result.rows[0];
    return session ? { id: session.user_id, email: session.email, expires_at: session.expires_at } : null;
  }

  async function refresh(token) {
    assertToken(token);
    const nextToken = randomToken();
    const result = await database.withTransaction({}, client => client.query(
      "SELECT * FROM feltus_base.rotate_session($1, $2, $3)",
      [digest(token), digest(nextToken), new Date(now() + SESSION_TTL_MS)]
    ));
    if (!result.rows[0]) throw authError("AUTH_TOKEN_INVALID", 401, "The session is invalid or expired.");
    return {
      user: { id: result.rows[0].user_id, email: result.rows[0].email },
      token: nextToken,
      expires_at: result.rows[0].expires_at
    };
  }

  async function logout(token) {
    if (typeof token !== "string" || !TOKEN_PATTERN.test(token)) return { revoked: false };
    const result = await database.withTransaction({}, client => client.query("SELECT feltus_base.revoke_session($1) AS revoked", [digest(token)]));
    return { revoked: result.rows[0]?.revoked === true };
  }

  async function requestPasswordReset({ email: emailInput }) {
    const email = normalizeEmail(emailInput);
    if (!email) return { accepted: true };
    if (typeof emailDelivery?.sendPasswordReset !== "function") {
      throw authError("EMAIL_DELIVERY_UNAVAILABLE", 503, "Email verification is not configured.");
    }
    const token = randomToken();
    const result = await database.withTransaction({}, async client => {
      const found = await client.query("SELECT * FROM feltus_base.get_user_for_auth($1)", [email]);
      const account = found.rows[0];
      if (!account || !account.email_verified || account.disabled) return false;
      await client.query(
        "SELECT feltus_base.issue_auth_token($1, 'password_reset', $2, $3)",
        [account.user_id, digest(token), new Date(now() + RESET_TTL_MS)]
      );
      return true;
    });
    if (result) await emailDelivery.sendPasswordReset({ to: email, url: verificationUrl(publicUrl, token, "password_reset") });
    return { accepted: true };
  }

  async function resetPassword({ token, password }) {
    assertToken(token);
    const passwordError = validatePassword(password);
    if (passwordError) throw authError("PASSWORD_INVALID", 400, passwordError);
    const passwordHash = await hashPassword(password);
    const result = await database.withTransaction({}, client => client.query("SELECT feltus_base.reset_password($1, $2) AS changed", [digest(token), passwordHash]));
    if (result.rows[0]?.changed !== true) throw authError("AUTH_TOKEN_INVALID", 400, "The authentication token is invalid or expired.");
    return { changed: true };
  }

  async function profile(userId) {
    return database.withUserTransaction({ userId }, async client => {
      const result = await client.query("SELECT user_id, display_name, avatar_url, metadata, created_at, updated_at FROM feltus_base.user_profiles WHERE user_id = $1", [userId]);
      return result.rows[0] || null;
    });
  }

  async function updateProfile(userId, input) {
    const displayName = typeof input?.display_name === "string" ? input.display_name.trim() : undefined;
    const avatarUrl = typeof input?.avatar_url === "string" ? input.avatar_url.trim() : undefined;
    if (displayName !== undefined && displayName.length > 120) throw authError("PROFILE_INVALID", 400, "Display name is too long.");
    if (avatarUrl !== undefined && avatarUrl.length > 2048) throw authError("PROFILE_INVALID", 400, "Avatar URL is too long.");
    if (avatarUrl && !/^https:\/\//i.test(avatarUrl)) throw authError("PROFILE_INVALID", 400, "Avatar URL must use HTTPS.");
    return database.withUserTransaction({ userId }, async client => {
      const result = await client.query(
        "UPDATE feltus_base.user_profiles SET display_name = COALESCE($2, display_name), avatar_url = COALESCE($3, avatar_url), updated_at = now() WHERE user_id = $1 RETURNING user_id, display_name, avatar_url, metadata, created_at, updated_at",
        [userId, displayName ?? null, avatarUrl ?? null]
      );
      return result.rows[0] || null;
    });
  }

  return Object.freeze({ signup, verifyEmail, login, authenticate, refresh, logout, requestPasswordReset, resetPassword, profile, updateProfile });
}
