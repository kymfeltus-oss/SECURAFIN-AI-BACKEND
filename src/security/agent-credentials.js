import crypto from "node:crypto";

export const CODING_AGENT_KEY = /^fb_agt_[a-f0-9]{48}$/i;

function credentialError(status, code, message) {
  return Object.assign(new Error(message), { status, code });
}

function requirePepper(pepper) {
  if (typeof pepper !== "string" || Buffer.byteLength(pepper, "utf8") < 32) {
    throw credentialError(503, "AGENT_KEY_PEPPER_UNAVAILABLE", "Coding-agent credential management is not configured.");
  }
}

export function createAgentCredential({ pepper }) {
  requirePepper(pepper);
  const randomPart = crypto.randomBytes(24).toString("hex");
  const token = `fb_agt_${randomPart}`;
  const keyPrefix = token.slice(0, 15);
  const tokenHash = crypto.createHmac("sha256", pepper).update(token).digest("hex");
  return { token, keyPrefix, tokenHash };
}

export function hashAgentCredential(token, pepper) {
  if (typeof token !== "string" || !CODING_AGENT_KEY.test(token)) return null;
  if (typeof pepper !== "string" || Buffer.byteLength(pepper, "utf8") < 32) return null;
  return crypto.createHmac("sha256", pepper).update(token).digest("hex");
}
