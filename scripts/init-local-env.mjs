import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const examplePath = path.join(root, ".env.example");
const targetPath = path.join(root, ".env");
const template = await fs.readFile(examplePath, "utf8");
const generatedNames = new Set([
  "BASE_POSTGRES_PASSWORD",
  "BASE_RUNTIME_DB_PASSWORD",
  "BASE_SESSION_SECRET",
  "BASE_SERVICE_KEY_PEPPER",
  "BASE_STORAGE_SIGNING_SECRET",
  "BASE_BACKUP_ENCRYPTION_KEY"
]);

try {
  await fs.access(targetPath);
  const existing = await fs.readFile(targetPath, "utf8");
  const configured = new Set(existing.split(/\r?\n/).map(line => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1]).filter(Boolean));
  const missing = template.split(/\r?\n/).map(line => /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)).filter(entry => entry && !configured.has(entry[1]));
  if (missing.length) {
    const additions = missing.map(([, name, value]) => `${name}=${generatedNames.has(name) ? crypto.randomBytes(32).toString("hex") : value}`);
    await fs.appendFile(targetPath, `${existing.endsWith("\n") || !existing ? "" : "\n"}${additions.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    process.stdout.write("Existing .env preserved; added defaults only for missing settings and fresh values for missing secret entries.\n");
  } else {
    process.stdout.write("Existing .env preserved.\n");
  }
  process.exit(0);
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}

const lines = template.split(/\r?\n/);
const entries = lines.map(line => /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line)).filter(Boolean);
const existingNames = new Set(lines.map(line => /^([A-Z][A-Z0-9_]*)=/.exec(line)?.[1]).filter(Boolean));
const additions = entries.filter(([, name]) => !existingNames.has(name)).map(([, name, value]) =>
  `${name}=${generatedNames.has(name) ? crypto.randomBytes(32).toString("hex") : value}`
);

const handle = await fs.open(targetPath, "wx", 0o600);
try {
  await handle.writeFile(`${lines.join("\n")}${lines.at(-1) === "" ? "" : "\n"}${additions.length ? `${additions.join("\n")}\n` : ""}`, "utf8");
} finally {
  await handle.close();
}
process.stdout.write("Created .env with local defaults and fresh credentials. Secret values were not displayed.\n");
