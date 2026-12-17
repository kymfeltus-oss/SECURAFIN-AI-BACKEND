import net from "node:net";
import tls from "node:tls";

const EMAIL = /^[^\s<>@]+@[^\s<>@]+\.[^\s<>@]+$/;

class ResponseReader {
  constructor(socket) {
    this.socket = socket;
    this.buffer = "";
    this.lines = [];
    this.responses = [];
    this.waiters = [];
    this.onData = chunk => {
      this.buffer += chunk.toString("utf8");
      this.consume();
    };
    this.onError = error => this.fail(error);
    this.onClose = () => this.fail(new Error("SMTP connection closed."));
    socket.on("data", this.onData);
    socket.on("error", this.onError);
    socket.on("close", this.onClose);
  }

  consume() {
    while (true) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) return;
      const line = this.buffer.slice(0, newline).replace(/\r$/, "");
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > 2048) return this.fail(new Error("SMTP response line is too long."));
      this.lines.push(line);
      if (/^\d{3} /.test(line)) {
        const response = { code: Number(line.slice(0, 3)), lines: this.lines };
        this.lines = [];
        const waiter = this.waiters.shift();
        if (waiter) waiter.resolve(response);
        else this.responses.push(response);
      }
    }
  }

  read() {
    if (this.responses.length) return Promise.resolve(this.responses.shift());
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
      this.consume();
    });
  }

  fail(error) {
    for (const waiter of this.waiters.splice(0)) waiter.reject(error);
  }

  close() {
    this.socket.off("data", this.onData);
    this.socket.off("error", this.onError);
    this.socket.off("close", this.onClose);
    this.fail(new Error("SMTP reader closed."));
  }
}

function expectCode(response, allowed) {
  if (!allowed.includes(response.code)) {
    throw Object.assign(new Error(`SMTP server returned ${response.code}.`), { code: "SMTP_REJECTED", status: 502 });
  }
  return response;
}

function waitFor(socket, eventName, errorEventName = "error") {
  return new Promise((resolve, reject) => {
    const cleanup = () => {
      socket.off(eventName, onEvent);
      socket.off(errorEventName, onError);
    };
    const onEvent = () => { cleanup(); resolve(); };
    const onError = error => { cleanup(); reject(error); };
    socket.once(eventName, onEvent);
    socket.once(errorEventName, onError);
  });
}

function encodeBody(value) {
  const base64 = Buffer.from(value, "utf8").toString("base64");
  return base64.match(/.{1,76}/g)?.join("\r\n") || "";
}

function cleanText(value) {
  return String(value).replace(/[\r\n\0]/g, " ").slice(0, 2000);
}

export function createSmtpEmailDelivery({ env = process.env, netModule = net, tlsModule = tls } = {}) {
  const host = String(env.BASE_SMTP_HOST || "").trim();
  const port = Number.parseInt(env.BASE_SMTP_PORT || "587", 10);
  const username = String(env.BASE_SMTP_USERNAME || "");
  const password = String(env.BASE_SMTP_PASSWORD || "");
  const sender = String(env.BASE_SMTP_FROM || "").trim();
  const implicitTls = env.BASE_SMTP_SECURE === "true";
  if (!host && !sender && !username && !password) return null;
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535 || !EMAIL.test(sender) ||
      Boolean(username) !== Boolean(password)) {
    throw Object.assign(new Error("SMTP email delivery settings are incomplete."), { code: "SMTP_CONFIG_INVALID" });
  }
  if (!username || !password) {
    throw Object.assign(new Error("SMTP authentication is required for TLS delivery."), { code: "SMTP_AUTH_REQUIRED" });
  }

  async function sendMail({ to, subject, body }) {
    if (!EMAIL.test(String(to || ""))) throw new TypeError("SMTP recipient is invalid.");
    let socket;
    let reader;
    try {
      if (implicitTls) {
        socket = tlsModule.connect({ host, port, servername: host, rejectUnauthorized: true });
        await waitFor(socket, "secureConnect");
      } else {
        socket = netModule.connect({ host, port });
        await waitFor(socket, "connect");
      }
      socket.setTimeout(15000, () => socket.destroy(Object.assign(new Error("SMTP operation timed out."), { code: "ETIMEDOUT" })));
      reader = new ResponseReader(socket);
      expectCode(await reader.read(), [220]);
      const command = async (text, allowed) => {
        socket.write(`${text}\r\n`);
        return expectCode(await reader.read(), allowed);
      };
      await command(`EHLO ${host.replace(/[^A-Za-z0-9.-]/g, "")}`, [250]);
      if (!implicitTls) {
        expectCode(await command("STARTTLS", [220]), [220]);
        reader.close();
        const secureSocket = tlsModule.connect({ socket, host, servername: host, rejectUnauthorized: true });
        await waitFor(secureSocket, "secureConnect");
        socket = secureSocket;
        socket.setTimeout(15000, () => socket.destroy(Object.assign(new Error("SMTP operation timed out."), { code: "ETIMEDOUT" })));
        reader = new ResponseReader(socket);
        await command(`EHLO ${host.replace(/[^A-Za-z0-9.-]/g, "")}`, [250]);
      }
      if (username && password) {
        const credentials = Buffer.from(`\0${username}\0${password}`, "utf8").toString("base64");
        await command(`AUTH PLAIN ${credentials}`, [235]);
      }
      await command(`MAIL FROM:<${sender}>`, [250]);
      await command(`RCPT TO:<${to}>`, [250, 251]);
      await command("DATA", [354]);
      const headers = [
        `From: FELTUS BASE <${sender}>`,
        `To: <${to}>`,
        `Subject: ${cleanText(subject)}`,
        "MIME-Version: 1.0",
        "Content-Type: text/plain; charset=utf-8",
        "Content-Transfer-Encoding: base64"
      ].join("\r\n");
      const encodedBody = encodeBody(body).replace(/(^|\r\n)\./g, "$1..");
      socket.write(`${headers}\r\n\r\n${encodedBody}\r\n.\r\n`);
      expectCode(await reader.read(), [250]);
      await command("QUIT", [221]).catch(() => {});
    } catch (error) {
      throw Object.assign(new Error("Email delivery failed."), { code: "EMAIL_DELIVERY_FAILED", status: 503, cause: error });
    } finally {
      reader?.close();
      socket?.destroy();
    }
  }

  return Object.freeze({
    sendVerification({ to, url }) {
      return sendMail({
        to,
        subject: "Verify your FELTUS BASE email",
        body: `Verify your email address to finish creating your FELTUS BASE account:\n\n${url}\n\nThis link expires in 24 hours. If you did not request this, ignore this message.`
      });
    },
    sendPasswordReset({ to, url }) {
      return sendMail({
        to,
        subject: "Reset your FELTUS BASE password",
        body: `Use this link to choose a new FELTUS BASE password:\n\n${url}\n\nThis link expires in 20 minutes. If you did not request this, ignore this message.`
      });
    }
  });
}
