import crypto from "node:crypto";
import { requestAddress } from "./http.js";

const POLICIES = Object.freeze({
  login: Object.freeze({ maximum: 10, windowSeconds: 10 * 60 }),
  signup: Object.freeze({ maximum: 5, windowSeconds: 60 * 60 }),
  recover: Object.freeze({ maximum: 5, windowSeconds: 60 * 60 })
});

export function createAuthRateLimiter({ database, secret, namespace = "default" }) {
  if (!database || typeof database.withTransaction !== "function") throw new TypeError("A database service is required.");
  if (typeof secret !== "string" || secret.length < 32) throw new TypeError("A 32-character rate-limit secret is required.");
  if (typeof namespace !== "string" || !/^[A-Za-z0-9._:-]{1,100}$/.test(namespace)) {
    throw new TypeError("A valid rate-limit namespace is required.");
  }

  return async (req, _url, action) => {
    const policy = POLICIES[action];
    if (!policy) throw new TypeError("The authentication rate-limit action is invalid.");
    const keyHash = crypto.createHmac("sha256", secret)
      .update(`${namespace}\0${action}\0${requestAddress(req)}`)
      .digest("hex");
    const result = await database.withTransaction({}, client => client.query(
      "SELECT * FROM feltus_base.consume_auth_rate_limit($1, $2, $3)",
      [keyHash, policy.maximum, policy.windowSeconds]
    ));
    const row = result.rows[0];
    if (!row) return { allowed: false, remaining: 0, retryAfterSeconds: 60 };
    return {
      allowed: row.allowed === true,
      remaining: Number(row.remaining),
      retryAfterSeconds: Number(row.retry_after_seconds)
    };
  };
}
