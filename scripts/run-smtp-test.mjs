import crypto from "node:crypto";
import { execFile as execFileCallback, spawn } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const execFile = promisify(execFileCallback);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const runtimeRoot = path.join(root, ".feltus-runtime");
const workRoot = path.join(runtimeRoot, `smtp-test-${crypto.randomUUID()}`);
const opensslCandidates = process.env.OPENSSL_BIN ? [process.env.OPENSSL_BIN] : process.platform === "win32"
  ? [path.join(process.env.ProgramFiles || "C:\\Program Files", "Git", "usr", "bin", "openssl.exe"), "openssl.exe"]
  : ["openssl"];
const image = "public.ecr.aws/supabase/mailpit:v1.30.2";
const namePrefix = `feltus-base-mailpit-${crypto.randomUUID().replaceAll("-", "").slice(0, 18)}`;
const containerNames = [`${namePrefix}-starttls`, `${namePrefix}-tls`];

if (!workRoot.startsWith(`${runtimeRoot}${path.sep}`)) throw new Error("SMTP test files must stay under .feltus-runtime.");
const username = `smtp-test-${crypto.randomUUID().slice(0, 8)}`;
const password = crypto.randomBytes(32).toString("base64url");

async function docker(args) {
  return execFile("docker", args, { cwd: root, windowsHide: true, maxBuffer: 1024 * 1024 });
}

async function portFor(container, target) {
  const { stdout } = await docker(["port", container, target]);
  const match = /:(\d+)\s*$/.exec(stdout.trim());
  if (!match) throw new Error("The isolated SMTP test server did not publish a loopback port.");
  return Number(match[1]);
}

async function waitForMailpit(apiUrl) {
  const stopAt = Date.now() + 20000;
  while (Date.now() < stopAt) {
    try {
      const response = await fetch(`${apiUrl}/api/v1/messages?limit=1`, { signal: AbortSignal.timeout(1000) });
      if (response.ok) return;
    } catch { /* Mailpit is still starting. */ }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error("The isolated Mailpit API did not become ready.");
}

async function createMailpit(name, tlsMode) {
  await docker([
    "create", "--name", name,
    "--publish", "127.0.0.1::1025/tcp",
    "--publish", "127.0.0.1::8025/tcp",
    "--env", "MP_SMTP_TLS_CERT=/tmp/mailpit-test.crt",
    "--env", "MP_SMTP_TLS_KEY=/tmp/mailpit-test.key",
    "--env", "MP_SMTP_AUTH_FILE=/tmp/mailpit-test.auth",
    "--env", "MP_DATABASE=/tmp/mailpit-test.db",
    "--env", tlsMode === "starttls" ? "MP_SMTP_REQUIRE_STARTTLS=true" : "MP_SMTP_REQUIRE_TLS=true",
    image
  ]);
  await docker(["cp", path.join(workRoot, "mailpit-test.crt"), `${name}:/tmp/mailpit-test.crt`]);
  await docker(["cp", path.join(workRoot, "mailpit-test.key"), `${name}:/tmp/mailpit-test.key`]);
  await docker(["cp", path.join(workRoot, "mailpit-test.auth"), `${name}:/tmp/mailpit-test.auth`]);
  await docker(["start", name]);
  const smtpPort = await portFor(name, "1025/tcp");
  const apiPort = await portFor(name, "8025/tcp");
  const apiUrl = `http://127.0.0.1:${apiPort}`;
  await waitForMailpit(apiUrl);
  return { smtpPort, apiUrl };
}

async function createTestCertificate() {
  const args = [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", path.join(workRoot, "mailpit-test.key"),
    "-out", path.join(workRoot, "mailpit-test.crt"),
    "-sha256", "-days", "2", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"
  ];
  for (const executable of opensslCandidates) {
    try {
      await execFile(executable, args, { windowsHide: true, maxBuffer: 1024 * 1024 });
      return;
    } catch { /* Try the next local OpenSSL location. */ }
  }
  throw new Error("OpenSSL is required for the isolated SMTP TLS test.");
}

let child;
let exitCode = 1;
try {
  await fs.mkdir(workRoot, { recursive: true });
  await fs.writeFile(path.join(workRoot, "mailpit-test.auth"), `${username}:${password}\n`, { mode: 0o600 });
  await createTestCertificate();

  const [starttls, implicitTls] = await Promise.all([
    createMailpit(containerNames[0], "starttls"),
    createMailpit(containerNames[1], "implicit")
  ]);
  const env = {
    ...process.env,
    NODE_EXTRA_CA_CERTS: path.join(workRoot, "mailpit-test.crt"),
    BASE_TEST_SMTP_USERNAME: username,
    BASE_TEST_SMTP_PASSWORD: password,
    BASE_TEST_SMTP_STARTTLS_PORT: String(starttls.smtpPort),
    BASE_TEST_SMTP_IMPLICIT_TLS_PORT: String(implicitTls.smtpPort),
    BASE_TEST_SMTP_STARTTLS_API: starttls.apiUrl,
    BASE_TEST_SMTP_IMPLICIT_TLS_API: implicitTls.apiUrl
  };
  child = spawn(process.execPath, ["--env-file=.env", "--test", "--test-concurrency=1", "tests/api/smtp.integration.test.mjs"], {
    cwd: root, env, stdio: "inherit", windowsHide: true
  });
  exitCode = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", code => resolve(code ?? 1));
  });
} catch (error) {
  process.stderr.write(`Isolated SMTP test setup failed: ${error.message}\n`);
  for (const name of containerNames) {
    try {
      const { stdout } = await docker(["logs", "--tail", "50", name]);
      const diagnostics = stdout.split(/\r?\n/).filter(line => /error|failed|unable/i.test(line));
      if (diagnostics.length) {
        const safe = diagnostics.slice(-5).map(line => line
          .replaceAll(password, "[redacted]")
          .replace(/[A-Za-z0-9_+/-]{32,}={0,2}/g, "[redacted]"));
        process.stderr.write(`${name}: ${safe.join("\n")}\n`);
      }
    } catch { /* Container creation may have failed before logs exist. */ }
  }
} finally {
  if (child?.exitCode === null) child.kill();
  await Promise.all(containerNames.map(name => docker(["rm", "--force", name]).catch(() => {})));
  await fs.rm(workRoot, { recursive: true, force: true });
}
process.exitCode = exitCode;
