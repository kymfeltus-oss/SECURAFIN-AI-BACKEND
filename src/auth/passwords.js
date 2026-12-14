import crypto from "node:crypto";
import { promisify } from "node:util";

const scrypt = promisify(crypto.scrypt);
const COST = 32768;
const BLOCK_SIZE = 8;
const PARALLELISM = 1;
const KEY_BYTES = 64;
const SALT_BYTES = 16;
const MAX_MEMORY = 64 * 1024 * 1024;
const DUMMY_HASH = "scrypt$32768$8$1$6a39aaea4210d0d5e66503112590fbe7$0f6991f56fc31d62a8dca904978a65ea7d23231a55af117b1144d44e19d5fcb2a5b9bc120b2ebbc7f946a8ae8ed0bf5e4c49fd72aadd0669b910c8e3ee57f66b";

export function normalizeEmail(value) {
  if (typeof value !== "string") return null;
  const email = value.trim().normalize("NFC").toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  return email;
}

export function validatePassword(value) {
  if (typeof value !== "string") return "Password is required.";
  const length = [...value].length;
  if (length < 12) return "Password must contain at least 12 characters.";
  if (Buffer.byteLength(value, "utf8") > 1024) return "Password is too long.";
  return null;
}

async function derive(password, salt, cost = COST, blockSize = BLOCK_SIZE, parallelism = PARALLELISM) {
  return scrypt(password.normalize("NFC"), salt, KEY_BYTES, {
    N: cost,
    r: blockSize,
    p: parallelism,
    maxmem: MAX_MEMORY
  });
}

export async function hashPassword(password) {
  const error = validatePassword(password);
  if (error) throw Object.assign(new TypeError(error), { code: "PASSWORD_INVALID" });
  const salt = crypto.randomBytes(SALT_BYTES);
  const result = await derive(password, salt);
  return `scrypt$${COST}$${BLOCK_SIZE}$${PARALLELISM}$${salt.toString("hex")}$${result.toString("hex")}`;
}

export async function verifyPassword(password, encoded) {
  const input = typeof password === "string" && Buffer.byteLength(password, "utf8") <= 1024 ? password : "";
  const source = typeof encoded === "string" ? encoded : DUMMY_HASH;
  const parts = source.split("$");
  const validFormat = parts.length === 6 && parts[0] === "scrypt" &&
    Number(parts[1]) === COST && Number(parts[2]) === BLOCK_SIZE && Number(parts[3]) === PARALLELISM &&
    /^[a-f0-9]{32}$/i.test(parts[4] || "") && /^[a-f0-9]{128}$/i.test(parts[5] || "");
  const salt = validFormat ? Buffer.from(parts[4], "hex") : Buffer.from(DUMMY_HASH.split("$")[4], "hex");
  const expected = validFormat ? Buffer.from(parts[5], "hex") : Buffer.from(DUMMY_HASH.split("$")[5], "hex");
  const actual = await derive(input, salt);
  const matches = crypto.timingSafeEqual(actual, expected);
  return validFormat && matches && input.length > 0;
}

export async function verifyPasswordOrDummy(password, encoded) {
  const valid = await verifyPassword(password, encoded || DUMMY_HASH);
  return Boolean(encoded) && valid;
}
