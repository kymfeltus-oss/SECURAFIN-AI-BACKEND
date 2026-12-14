import crypto from "node:crypto";
import { Transform } from "node:stream";

// FELTUS BASE backup archives.
//
// Encryption layer ("FBENC1"): a fixed header followed by independently authenticated AES-256-GCM records.
//   header  = magic(8) | version(1) | kind(1) | key id(8) | salt(16) | nonce prefix(7) | reserved(3)
//   record  = final flag(1) | ciphertext length(4, BE) | ciphertext | GCM tag(16)
//   nonce   = nonce prefix(7) | record counter(4, BE) | final flag(1)
//   AAD     = header
// The per-archive key is HKDF-SHA256(master key, salt, "feltus-base/backup/v1/<kind>"). Binding the counter
// and final flag into the nonce detects reordered, dropped, duplicated and truncated records; plaintext is
// released only after its record's tag verifies.
//
// Container layer ("FBARCH1"), inside the encryption: a sequence of typed frames.
//   frame   = type(1) | payload length(4, BE) | payload
//   types   = 1 ENTRY_BEGIN {"path"} | 2 DATA bytes | 3 ENTRY_END {"size","sha256"} | 4 ARCHIVE_END {"entries"}
// Entry paths are validated against a strict allowlist before anything is written, and every entry's size
// and SHA-256 are checked against its END frame. The last entry must be manifest.json.

const ENC_MAGIC = Buffer.from("FBENC1\0\0", "latin1");
const ENC_VERSION = 1;
const HEADER_BYTES = 44;
const RECORD_PLAINTEXT_BYTES = 64 * 1024;
const TAG_BYTES = 16;
const KINDS = Object.freeze({ platform: 1, project: 2 });
const CONTAINER_MAGIC = Buffer.from("FBARCH1\n", "latin1");
const FRAME = Object.freeze({ BEGIN: 1, DATA: 2, END: 3, ARCHIVE_END: 4 });
const MAX_DATA_FRAME = 1024 * 1024;
const MAX_CONTROL_FRAME = 4096;
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const HEX64 = /^[a-f0-9]{64}$/;

export function backupError(code, message, status = 400) {
  return Object.assign(new Error(message), { code, status });
}

const corrupt = () => backupError("BACKUP_ARCHIVE_CORRUPT", "The backup archive is corrupted or was modified.");

export function sha256Hex(value) {
  return crypto.createHash("sha256").update(value).digest("hex");
}

/** Decodes BASE_BACKUP_ENCRYPTION_KEY: exactly 32 random bytes as 64 hex characters or base64/base64url. */
export function loadBackupKey(env = process.env) {
  const value = String(env.BASE_BACKUP_ENCRYPTION_KEY || "").trim();
  if (!value) {
    throw backupError("BACKUP_KEY_UNAVAILABLE", "Backups are not configured: BASE_BACKUP_ENCRYPTION_KEY is not set.", 503);
  }
  let key = null;
  if (/^[A-Fa-f0-9]{64}$/.test(value)) key = Buffer.from(value, "hex");
  else if (/^[A-Za-z0-9+/_-]{43}=?$/.test(value)) key = Buffer.from(value.replace(/=$/, ""), "base64url");
  if (!key || key.length !== 32 || key.equals(Buffer.alloc(32))) {
    throw backupError("BACKUP_KEY_INVALID", "BASE_BACKUP_ENCRYPTION_KEY must encode exactly 32 random bytes.", 503);
  }
  return key;
}

/** A non-secret identifier for the master key, so a wrong key is reported as such instead of as corruption. */
export function backupKeyId(masterKey) {
  return crypto.createHmac("sha256", masterKey).update("feltus-base/backup/key-id/v1").digest().subarray(0, 8);
}

function archiveKey(masterKey, salt, kind) {
  return Buffer.from(crypto.hkdfSync("sha256", masterKey, salt, `feltus-base/backup/v1/${kind}`, 32));
}

function recordNonce(prefix, counter, final) {
  const nonce = Buffer.alloc(12);
  prefix.copy(nonce, 0);
  nonce.writeUInt32BE(counter, 7);
  nonce[11] = final ? 1 : 0;
  return nonce;
}

export function createEncryptStream({ masterKey, kind }) {
  if (!Object.hasOwn(KINDS, kind)) throw new TypeError("Archive kind is invalid.");
  const salt = crypto.randomBytes(16);
  const prefix = crypto.randomBytes(7);
  const header = Buffer.alloc(HEADER_BYTES);
  ENC_MAGIC.copy(header, 0);
  header[8] = ENC_VERSION;
  header[9] = KINDS[kind];
  backupKeyId(masterKey).copy(header, 10);
  salt.copy(header, 18);
  prefix.copy(header, 34);
  const key = archiveKey(masterKey, salt, kind);
  let counter = 0;
  let pending = [];
  let pendingBytes = 0;

  function seal(plaintext, final) {
    if (counter > 0xffffffff) throw backupError("BACKUP_ARCHIVE_TOO_LARGE", "The backup archive is too large.", 500);
    const cipher = crypto.createCipheriv("aes-256-gcm", key, recordNonce(prefix, counter, final));
    cipher.setAAD(header);
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    counter++;
    const recordHeader = Buffer.alloc(5);
    recordHeader[0] = final ? 1 : 0;
    recordHeader.writeUInt32BE(ciphertext.length, 1);
    return Buffer.concat([recordHeader, ciphertext, cipher.getAuthTag()]);
  }

  return new Transform({
    construct(callback) {
      this.push(header);
      callback();
    },
    transform(chunk, _encoding, callback) {
      try {
        pending.push(chunk);
        pendingBytes += chunk.length;
        if (pendingBytes > RECORD_PLAINTEXT_BYTES) {
          let buffer = Buffer.concat(pending);
          // Keep at least one byte back so the final record is always emitted by flush().
          while (buffer.length > RECORD_PLAINTEXT_BYTES) {
            this.push(seal(buffer.subarray(0, RECORD_PLAINTEXT_BYTES), false));
            buffer = buffer.subarray(RECORD_PLAINTEXT_BYTES);
          }
          pending = [buffer];
          pendingBytes = buffer.length;
        }
        callback();
      } catch (error) { callback(error); }
    },
    flush(callback) {
      try {
        this.push(seal(Buffer.concat(pending), true));
        pending = [];
        callback();
      } catch (error) { callback(error); }
    }
  });
}

export function createDecryptStream({ masterKey, kind }) {
  if (!Object.hasOwn(KINDS, kind)) throw new TypeError("Archive kind is invalid.");
  let buffer = Buffer.alloc(0);
  let header = null;
  let key = null;
  let prefix = null;
  let counter = 0;
  let finished = false;

  function readHeader() {
    if (buffer.length < HEADER_BYTES) return false;
    const candidate = buffer.subarray(0, HEADER_BYTES);
    if (!candidate.subarray(0, 8).equals(ENC_MAGIC)) throw backupError("BACKUP_ARCHIVE_FORMAT", "The file is not a FELTUS BASE backup archive.");
    if (candidate[8] !== ENC_VERSION) throw backupError("BACKUP_ARCHIVE_VERSION", "The backup archive uses an unsupported encryption version.");
    if (candidate[9] !== KINDS[kind]) throw backupError("BACKUP_ARCHIVE_KIND", `The archive is not a ${kind} backup.`);
    if (!crypto.timingSafeEqual(candidate.subarray(10, 18), backupKeyId(masterKey))) {
      throw backupError("BACKUP_KEY_MISMATCH", "The backup archive was encrypted with a different key.");
    }
    if (!candidate.subarray(41, 44).equals(Buffer.alloc(3))) throw corrupt();
    header = Buffer.from(candidate);
    key = archiveKey(masterKey, header.subarray(18, 34), kind);
    prefix = header.subarray(34, 41);
    buffer = buffer.subarray(HEADER_BYTES);
    return true;
  }

  return new Transform({
    transform(chunk, _encoding, callback) {
      try {
        buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
        if (!header && !readHeader()) return callback();
        while (buffer.length >= 5) {
          if (finished) throw corrupt();
          const flag = buffer[0];
          const length = buffer.readUInt32BE(1);
          if (flag > 1 || length > RECORD_PLAINTEXT_BYTES) throw corrupt();
          if (buffer.length < 5 + length + TAG_BYTES) break;
          const ciphertext = buffer.subarray(5, 5 + length);
          const tag = buffer.subarray(5 + length, 5 + length + TAG_BYTES);
          const decipher = crypto.createDecipheriv("aes-256-gcm", key, recordNonce(prefix, counter, flag === 1));
          decipher.setAAD(header);
          decipher.setAuthTag(tag);
          let plaintext;
          try { plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]); }
          catch { throw corrupt(); }
          counter++;
          buffer = buffer.subarray(5 + length + TAG_BYTES);
          if (flag === 1) finished = true;
          if (plaintext.length) this.push(plaintext);
        }
        callback();
      } catch (error) { callback(error); }
    },
    flush(callback) {
      if (!header) return callback(backupError("BACKUP_ARCHIVE_FORMAT", "The file is not a FELTUS BASE backup archive."));
      if (!finished || buffer.length) return callback(backupError("BACKUP_ARCHIVE_TRUNCATED", "The backup archive is incomplete or truncated."));
      callback();
    }
  });
}

/** Validates a container entry path: relative, forward slashes, conservative segments, then the caller's allowlist. */
export function validateEntryPath(value, allowlist) {
  if (typeof value !== "string" || !value || Buffer.byteLength(value, "utf8") > 512 || /[\u0000-\u001f\u007f\\:]/.test(value) || value.startsWith("/")) {
    throw backupError("BACKUP_ARCHIVE_PATH_INVALID", "The backup archive contains an unsafe path.");
  }
  const segments = value.split("/");
  if (segments.some(segment => !SEGMENT.test(segment) || segment === "." || segment === "..")) {
    throw backupError("BACKUP_ARCHIVE_PATH_INVALID", "The backup archive contains an unsafe path.");
  }
  if (!allowlist.some(pattern => pattern.test(value))) {
    throw backupError("BACKUP_ARCHIVE_PATH_INVALID", "The backup archive contains an unexpected entry.");
  }
  return segments;
}

function frame(type, payload) {
  const head = Buffer.alloc(5);
  head[0] = type;
  head.writeUInt32BE(payload.length, 1);
  return [head, payload];
}

async function writeChunk(stream, chunk) {
  if (stream.destroyed || stream.writableEnded) throw backupError("BACKUP_WRITE_FAILED", "The backup archive stream closed unexpectedly.", 500);
  if (!stream.write(chunk)) {
    await new Promise((resolve, reject) => {
      const cleanup = () => { stream.off("drain", onDrain); stream.off("error", onError); stream.off("close", onClose); };
      const onDrain = () => { cleanup(); resolve(); };
      const onError = error => { cleanup(); reject(error); };
      const onClose = () => { cleanup(); reject(backupError("BACKUP_WRITE_FAILED", "The backup archive stream closed unexpectedly.", 500)); };
      stream.on("drain", onDrain);
      stream.on("error", onError);
      stream.on("close", onClose);
    });
  }
}

/** Writes the container format into a writable stream (normally an encryption stream piped to a file). */
export function createArchiveWriter(output, { allowlist }) {
  const written = new Map();
  let started = false;
  let closed = false;

  async function begin() {
    if (!started) {
      started = true;
      await writeChunk(output, CONTAINER_MAGIC);
    }
  }

  async function addStream(entryPath, source, { manifestEntry = false } = {}) {
    if (closed) throw new Error("The archive writer is closed.");
    if ((entryPath === "manifest.json") !== manifestEntry) throw new Error("manifest.json is written only by finish().");
    validateEntryPath(entryPath, manifestEntry ? [/^manifest\.json$/] : allowlist);
    if (written.has(entryPath)) throw new Error(`Duplicate archive entry: ${entryPath}`);
    await begin();
    for (const part of frame(FRAME.BEGIN, Buffer.from(JSON.stringify({ path: entryPath })))) await writeChunk(output, part);
    const hash = crypto.createHash("sha256");
    let size = 0;
    for await (const chunk of source) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      for (let offset = 0; offset < bytes.length; offset += MAX_DATA_FRAME) {
        const piece = bytes.subarray(offset, offset + MAX_DATA_FRAME);
        hash.update(piece);
        size += piece.length;
        for (const part of frame(FRAME.DATA, piece)) await writeChunk(output, part);
      }
    }
    const digest = hash.digest("hex");
    for (const part of frame(FRAME.END, Buffer.from(JSON.stringify({ size, sha256: digest })))) await writeChunk(output, part);
    const record = Object.freeze({ path: entryPath, size, sha256: digest });
    written.set(entryPath, record);
    return record;
  }

  return Object.freeze({
    addStream: (entryPath, source) => addStream(entryPath, source),
    addBuffer(entryPath, buffer) {
      return addStream(entryPath, [Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)]);
    },
    entries() {
      return [...written.values()];
    },
    async finish(manifest) {
      if (closed) throw new Error("The archive writer is closed.");
      const manifestRecord = await addStream("manifest.json", [Buffer.from(JSON.stringify(manifest, null, 2))], { manifestEntry: true });
      for (const part of frame(FRAME.ARCHIVE_END, Buffer.from(JSON.stringify({ entries: written.size })))) await writeChunk(output, part);
      closed = true;
      return manifestRecord;
    }
  });
}

function parseControl(payload) {
  if (payload.length > MAX_CONTROL_FRAME) throw corrupt();
  try {
    const value = JSON.parse(payload.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("object required");
    return value;
  } catch { throw corrupt(); }
}

/**
 * Reads and validates a container from a plaintext stream (normally a decryption stream). For every entry,
 * openEntry(path, segments) returns { write(chunk), close(), abort() } or null to discard the bytes after
 * hashing. Returns the per-entry records and the parsed manifest; the caller must cross-check the manifest.
 */
export async function readArchive(source, { allowlist, openEntry, maxEntries = 1_000_000, maxEntryBytes = Number.MAX_SAFE_INTEGER, maxTotalBytes = Number.MAX_SAFE_INTEGER, maxManifestBytes = 64 * 1024 * 1024 }) {
  const iterator = source[Symbol.asyncIterator]();
  let buffer = Buffer.alloc(0);
  let ended = false;

  async function fill(bytes) {
    while (buffer.length < bytes) {
      if (ended) return false;
      const next = await iterator.next();
      if (next.done) { ended = true; return buffer.length >= bytes; }
      buffer = buffer.length ? Buffer.concat([buffer, next.value]) : next.value;
    }
    return true;
  }

  async function take(bytes) {
    if (!(await fill(bytes))) throw backupError("BACKUP_ARCHIVE_TRUNCATED", "The backup archive is incomplete or truncated.");
    const value = buffer.subarray(0, bytes);
    buffer = buffer.subarray(bytes);
    return value;
  }

  const magic = await take(CONTAINER_MAGIC.length);
  if (!magic.equals(CONTAINER_MAGIC)) throw corrupt();

  const records = new Map();
  let total = 0;
  let manifest = null;
  let current = null;
  const sinks = [];
  try {
    while (true) {
      const head = await take(5);
      const type = head[0];
      const length = head.readUInt32BE(1);
      if (type === FRAME.DATA) {
        if (!current || length === 0 || length > MAX_DATA_FRAME) throw corrupt();
        const data = await take(length);
        current.size += length;
        total += length;
        if (current.size > (current.path === "manifest.json" ? maxManifestBytes : maxEntryBytes) || total > maxTotalBytes) {
          throw backupError("BACKUP_ARCHIVE_TOO_LARGE", "The backup archive exceeds the allowed size.", 413);
        }
        current.hash.update(data);
        if (current.path === "manifest.json") current.chunks.push(Buffer.from(data));
        else if (current.sink) await current.sink.write(data);
        continue;
      }
      if (length > MAX_CONTROL_FRAME) throw corrupt();
      const control = parseControl(await take(length));
      if (type === FRAME.BEGIN) {
        if (current || manifest) throw corrupt();
        if (records.size >= maxEntries) throw backupError("BACKUP_ARCHIVE_TOO_LARGE", "The backup archive contains too many entries.", 413);
        const segments = validateEntryPath(control.path, [...allowlist, /^manifest\.json$/]);
        if (records.has(control.path)) throw backupError("BACKUP_ARCHIVE_PATH_INVALID", "The backup archive contains a duplicate entry.");
        const sink = control.path === "manifest.json" ? null : await openEntry(control.path, segments);
        if (sink) sinks.push(sink);
        current = { path: control.path, size: 0, hash: crypto.createHash("sha256"), sink, chunks: [] };
      } else if (type === FRAME.END) {
        if (!current || !Number.isSafeInteger(control.size) || !HEX64.test(String(control.sha256 || ""))) throw corrupt();
        const digest = current.hash.digest("hex");
        if (control.size !== current.size || control.sha256 !== digest) throw corrupt();
        if (current.sink) await current.sink.close();
        records.set(current.path, Object.freeze({ path: current.path, size: current.size, sha256: digest }));
        if (current.path === "manifest.json") {
          try { manifest = JSON.parse(Buffer.concat(current.chunks).toString("utf8")); }
          catch { throw corrupt(); }
          if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw corrupt();
        }
        current = null;
      } else if (type === FRAME.ARCHIVE_END) {
        if (current || !manifest || control.entries !== records.size) throw corrupt();
        if (buffer.length || await fill(1)) throw corrupt();
        break;
      } else {
        throw corrupt();
      }
    }
  } catch (error) {
    await Promise.all(sinks.map(sink => sink.abort?.().catch(() => {})));
    throw error;
  }
  return { records, manifest };
}

/** Confirms the manifest lists exactly the archive's entries with matching sizes and checksums. */
export function assertManifestEntries(manifest, records) {
  if (!Array.isArray(manifest.entries)) throw corrupt();
  const listed = new Map();
  for (const entry of manifest.entries) {
    if (!entry || typeof entry.path !== "string" || listed.has(entry.path)) throw corrupt();
    listed.set(entry.path, entry);
  }
  const actual = [...records.values()].filter(record => record.path !== "manifest.json");
  if (actual.length !== listed.size) throw corrupt();
  for (const record of actual) {
    const entry = listed.get(record.path);
    if (!entry || entry.size !== record.size || entry.sha256 !== record.sha256) throw corrupt();
  }
}

export const ARCHIVE_LIMITS = Object.freeze({ RECORD_PLAINTEXT_BYTES, MAX_DATA_FRAME, HEADER_BYTES });
