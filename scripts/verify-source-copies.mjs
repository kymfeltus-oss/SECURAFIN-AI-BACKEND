import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const files = [
  "feltus-supabase-connection.js",
  "feltus-data-model-api.js",
  "feltus-generated-app-auth.js",
  "feltus-app-backup-restore.js"
];

function sourceRootFromArgs(args) {
  const inline = args.find(value => value.startsWith("--source-root="));
  if (inline) return inline.slice("--source-root=".length);
  const index = args.indexOf("--source-root");
  if (index >= 0 && args[index + 1]) return args[index + 1];
  return process.env.FELTUS_SOURCE_ROOT || "";
}

function digest(contents) {
  return crypto.createHash("sha256").update(contents).digest("hex");
}

const sourceRoot = sourceRootFromArgs(process.argv.slice(2));
if (!sourceRoot) {
  process.stderr.write("Pass --source-root <FELTUS repository path> to verify extraction copies.\n");
  process.exitCode = 2;
} else {
  let failed = false;
  for (const name of files) {
    const sourcePath = path.join(path.resolve(sourceRoot), "src", "lib", name);
    const copyPath = path.join(root, "src", "compat", "feltus", name);
    try {
      const [source, copy] = await Promise.all([fs.readFile(sourcePath), fs.readFile(copyPath)]);
      const sourceHash = digest(source);
      const copyHash = digest(copy);
      if (sourceHash !== copyHash) {
        failed = true;
        process.stderr.write(`DIFFERENT ${name}\n`);
      } else {
        process.stdout.write(`MATCH ${name} sha256=${sourceHash}\n`);
      }
    } catch (error) {
      failed = true;
      process.stderr.write(`MISSING ${name}: ${error.code || error.message}\n`);
    }
  }
  if (failed) process.exitCode = 1;
}
