import crypto from "node:crypto";
import { readFileSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { backupError } from "./archive.js";

const packageJson = JSON.parse(readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json"), "utf8"));
export const APPLICATION_VERSION = String(packageJson.version);

export function resolveBackupRoot(env = process.env) {
  const value = typeof env.BASE_BACKUP_ROOT === "string" && env.BASE_BACKUP_ROOT.trim() ? env.BASE_BACKUP_ROOT.trim() : "./backups";
  return path.resolve(value);
}

/** True when child is parent itself or inside it (path-wise, after resolution). */
export function isInside(parent, child) {
  const relative = path.relative(path.resolve(parent), path.resolve(child));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

export function quoteIdentifier(value) {
  if (typeof value !== "string" || !/^[a-z_][a-z0-9_]{0,62}$/.test(value)) {
    throw backupError("IDENTIFIER_INVALID", "A database identifier is invalid.", 500);
  }
  return `"${value}"`;
}

export function timestampName(date) {
  return date.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
}

/** Creates (if needed) a directory that is not a symbolic link, with owner-only permissions where supported. */
export async function ensurePrivateDirectory(directory) {
  const absolute = path.resolve(directory);
  await fs.mkdir(absolute, { recursive: true, mode: 0o700 });
  const stat = await fs.lstat(absolute);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw backupError("BACKUP_DESTINATION_UNSAFE", "The backup destination is not a private directory.", 500);
  }
  return absolute;
}

export async function writeJsonAtomic(filePath, value) {
  const temporary = `${filePath}.${crypto.randomUUID()}.tmp`;
  const handle = await fs.open(temporary, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temporary, filePath);
}
