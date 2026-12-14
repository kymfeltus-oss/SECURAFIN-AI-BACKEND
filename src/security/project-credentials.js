import crypto from "node:crypto";

export const PROJECT_API_KEY = /^fb_(?:pub|srv)_[a-f0-9]{48}$/i;

function credentialError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

export function createProjectCredential({ pepper, keyType }) {
  if (typeof pepper !== "string" || Buffer.byteLength(pepper, "utf8") < 32) {
    throw credentialError(503, "SERVICE_KEY_PEPPER_UNAVAILABLE", "Project credential management is not configured.");
  }
  const randomPart = crypto.randomBytes(24).toString("hex");
  const token = `fb_${keyType === "service" ? "srv" : "pub"}_${randomPart}`;
  const prefix = token.slice(0, 15);
  const tokenHash = crypto.createHmac("sha256", pepper).update(token).digest("hex");
  return { token, prefix, tokenHash };
}

export function hashProjectCredential(token, pepper) {
  if (typeof token !== "string" || !PROJECT_API_KEY.test(token) || typeof pepper !== "string" || Buffer.byteLength(pepper, "utf8") < 32) return null;
  return crypto.createHmac("sha256", pepper).update(token).digest("hex");
}

export async function authenticateProjectCredential(database, { token, pepper, projectId, scope, allowService = false, allowPublicSchemaRead = false }) {
  const tokenHash = hashProjectCredential(token, pepper);
  if (!tokenHash) return null;
  const result = await database.withTransaction({}, client =>
    client.query("SELECT * FROM feltus_base.authenticate_api_key($1)", [tokenHash])
  );
  const key = result.rows[0];
  if (!key || (projectId && key.project_id !== projectId)) return null;
  const permitted = typeof scope === "string" && (key.scopes.includes("*") || key.scopes.includes(scope));
  if (permitted && key.key_type === "service" && allowService) return key;
  if (permitted && key.key_type === "public" && allowPublicSchemaRead && scope === "schema:read") return key;
  throw credentialError(403, "SCOPE_REQUIRED", "This project credential does not allow the requested operation.");
}
