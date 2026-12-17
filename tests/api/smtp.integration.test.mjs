import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import tls from "node:tls";
import test from "node:test";
import { createSmtpEmailDelivery } from "../../src/auth/smtp-mailer.js";
import { startHarness } from "../support/http-harness.mjs";

const username = process.env.BASE_TEST_SMTP_USERNAME;
const password = process.env.BASE_TEST_SMTP_PASSWORD;
const sender = "no-reply@feltus-base.example.test";
const verificationToken = crypto.randomBytes(32).toString("base64url");

function delivery(port, secure, passwordValue = password, modules = {}) {
  return createSmtpEmailDelivery({
    env: {
      BASE_SMTP_HOST: "localhost",
      BASE_SMTP_PORT: String(port),
      BASE_SMTP_USERNAME: username,
      BASE_SMTP_PASSWORD: passwordValue,
      BASE_SMTP_FROM: sender,
      BASE_SMTP_SECURE: String(secure)
    },
    ...modules
  });
}

async function latestMail(apiUrl, recipient) {
  const stopAt = Date.now() + 5000;
  while (Date.now() < stopAt) {
    const listResponse = await fetch(`${apiUrl}/api/v1/messages?limit=10`);
    assert.equal(listResponse.ok, true, "Mailpit exposes its local test API");
    const list = await listResponse.json();
    const summary = list.messages?.find(message => message.To?.some(address => address.Address === recipient));
    if (summary) {
      const response = await fetch(`${apiUrl}/api/v1/message/${encodeURIComponent(summary.ID)}`);
      assert.equal(response.ok, true, "Mailpit returns the captured message");
      return response.json();
    }
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return null;
}

test("SMTP delivery authenticates over required STARTTLS and captures verification email", async () => {
  const recipient = `smtp-starttls-${crypto.randomUUID()}@example.test`;
  const url = `https://base.example.test/api/auth/verify?token=${verificationToken}`;
  await delivery(process.env.BASE_TEST_SMTP_STARTTLS_PORT, false).sendVerification({ to: recipient, url });
  const message = await latestMail(process.env.BASE_TEST_SMTP_STARTTLS_API, recipient);
  assert.ok(message, "the real Mailpit SMTP server accepted the email");
  assert.equal(message.Subject, "Verify your FELTUS BASE email");
  assert.ok(message.Text.includes(url), "the captured email contains the requested verification URL");

  const wrongPassword = delivery(process.env.BASE_TEST_SMTP_STARTTLS_PORT, false, `${password}-wrong`);
  let authFailure;
  await assert.rejects(
    wrongPassword.sendVerification({ to: `smtp-rejected-${crypto.randomUUID()}@example.test`, url }),
    error => {
      authFailure = error;
      return error.code === "EMAIL_DELIVERY_FAILED";
    },
    "SMTP authentication failures are returned without exposing SMTP details"
  );
  assert.doesNotMatch(`${authFailure.message} ${authFailure.cause?.message || ""}`, new RegExp(`${username}|${password}`), "SMTP errors do not disclose credentials");
});

test("SMTP delivery authenticates over required implicit TLS and captures password reset email", async () => {
  const recipient = `smtp-implicit-tls-${crypto.randomUUID()}@example.test`;
  const url = `https://base.example.test/api/auth/password?token=${crypto.randomBytes(32).toString("base64url")}`;
  await delivery(process.env.BASE_TEST_SMTP_IMPLICIT_TLS_PORT, true).sendPasswordReset({ to: recipient, url });
  const message = await latestMail(process.env.BASE_TEST_SMTP_IMPLICIT_TLS_API, recipient);
  assert.ok(message, "the real Mailpit SMTP server accepted the email");
  assert.equal(message.Subject, "Reset your FELTUS BASE password");
  assert.ok(message.Text.includes(url), "the captured email contains the requested reset URL");
});

test("SMTP refuses anonymous implicit-TLS configuration", () => {
  assert.throws(() => createSmtpEmailDelivery({ env: {
    BASE_SMTP_HOST: "localhost",
    BASE_SMTP_PORT: process.env.BASE_TEST_SMTP_IMPLICIT_TLS_PORT,
    BASE_SMTP_FROM: sender,
    BASE_SMTP_SECURE: "true"
  } }), error => error.code === "SMTP_AUTH_REQUIRED");
});

test("SMTP rejects malformed recipients and header-injection attempts before connecting", async () => {
  let connections = 0;
  const noNetwork = { connect() { connections++; throw new Error("must not connect"); } };
  const mailer = delivery(process.env.BASE_TEST_SMTP_STARTTLS_PORT, false, password, { netModule: noNetwork });
  for (const to of ["not-an-email", "victim@example.test\r\nBcc: second@example.test"]) {
    await assert.rejects(
      mailer.sendVerification({ to, url: "https://base.example.test/verify" }),
      error => error instanceof TypeError && error.message === "SMTP recipient is invalid."
    );
  }
  assert.equal(connections, 0, "invalid addresses are rejected before opening a socket");
});

test("SMTP times out without exposing its credentials", async () => {
  const socket = new EventEmitter();
  socket.setTimeout = (_milliseconds, onTimeout) => queueMicrotask(onTimeout);
  socket.write = () => true;
  socket.destroy = error => {
    if (error) queueMicrotask(() => socket.emit("error", error));
    queueMicrotask(() => socket.emit("close"));
  };
  const netModule = { connect() { queueMicrotask(() => socket.emit("connect")); return socket; } };
  const mailer = delivery(process.env.BASE_TEST_SMTP_STARTTLS_PORT, false, password, { netModule });
  await assert.rejects(
    mailer.sendVerification({ to: `smtp-timeout-${crypto.randomUUID()}@example.test`, url: "https://base.example.test/verify" }),
    error => error.code === "EMAIL_DELIVERY_FAILED" && error.cause?.code === "ETIMEDOUT"
  );
});

test("SMTP rejects an untrusted implicit-TLS certificate", async () => {
  const tlsModule = {
    connect(options) {
      assert.equal(options.rejectUnauthorized, true, "certificate verification stays enabled");
      return tls.connect({ ...options, ca: [] });
    }
  };
  const mailer = delivery(process.env.BASE_TEST_SMTP_IMPLICIT_TLS_PORT, true, password, { tlsModule });
  await assert.rejects(
    mailer.sendVerification({ to: `smtp-untrusted-${crypto.randomUUID()}@example.test`, url: "https://base.example.test/verify" }),
    error => error.code === "EMAIL_DELIVERY_FAILED" && ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "DEPTH_ZERO_SELF_SIGNED_CERT"].includes(error.cause?.code)
  );
});

test("SMTP authentication failures do not expose credentials in API logs", async () => {
  const logEntries = [];
  const logger = { error(...values) { logEntries.push(values); }, info() {} };
  const badDelivery = delivery(process.env.BASE_TEST_SMTP_STARTTLS_PORT, false, `${password}-wrong`);
  const harness = await startHarness({ serverOptions: { emailDelivery: badDelivery, logger } });
  const email = `smtp-log-redaction-${crypto.randomUUID()}@example.test`;
  try {
    const result = await harness.request("/api/auth/signup", {
      method: "POST", body: { email, password: `A strong ${crypto.randomUUID()} password!` }
    });
    assert.equal(result.status, 503);
    assert.equal(result.payload.code, "EMAIL_DELIVERY_FAILED");
    const serialized = JSON.stringify(logEntries);
    assert.ok(serialized.includes("EMAIL_DELIVERY_FAILED"), "the API logs a safe failure code");
    assert.doesNotMatch(serialized, new RegExp(`${username}|${password}|${email}`), "the API log omits SMTP credentials and recipient data");
  } finally {
    const user = await harness.admin.query("SELECT id FROM feltus_base.users WHERE email = $1", [email]);
    if (user.rows[0]) await harness.admin.query("DELETE FROM feltus_base.users WHERE id = $1", [user.rows[0].id]);
    await harness.cleanup();
  }
});
