import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const migrationRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "migrations");
const migrationNamePattern = /^\d{4}_[a-z0-9_]+\.sql$/;

/** Lists the repository's forward-only migrations with their SHA-256 checksums (over the file bytes). */
export async function listMigrations(root = migrationRoot) {
  const names = (await fs.readdir(root)).filter(name => name.endsWith(".sql")).sort();
  if (names.some(name => !migrationNamePattern.test(name))) {
    throw new Error("Migration filenames must use NNNN_lowercase_name.sql.");
  }
  return Promise.all(names.map(async name => {
    const contents = await fs.readFile(path.join(root, name));
    return { name, contents: contents.toString("utf8"), checksum: crypto.createHash("sha256").update(contents).digest("hex") };
  }));
}

/**
 * Compares migrations recorded in a database (or backup) with the repository. Incompatible when a recorded
 * migration is unknown to this code or its checksum differs; pending lists repository migrations not yet applied.
 */
export async function migrationCompatibility(recorded, root = migrationRoot) {
  const available = new Map((await listMigrations(root)).map(migration => [migration.name, migration.checksum]));
  const applied = new Map(recorded.map(entry => [entry.name, String(entry.checksum).trim()]));
  const unknown = [...applied].filter(([name]) => !available.has(name)).map(([name]) => name);
  const changed = [...applied].filter(([name, checksum]) => available.has(name) && available.get(name) !== checksum).map(([name]) => name);
  const pending = [...available.keys()].filter(name => !applied.has(name));
  return { compatible: unknown.length === 0 && changed.length === 0, unknown, changed, pending, head: [...available.keys()].at(-1) || null };
}
