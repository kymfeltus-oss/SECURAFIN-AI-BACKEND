// Real-filesystem regression test for file-descriptor ownership in the storage read path.
//
// objectReadStream once handed the raw descriptor number of a FileHandle to createReadStream with autoClose and
// then also closed the FileHandle when the stream closed. The number was closed twice; when the kernel had already
// reused it for another file or socket, the second close destroyed that descriptor. Under load this produced EBADF
// failures in unrelated requests and aborted the process inside libuv ("Assertion failed: errno == EEXIST").
//
// The test interleaves many downloads with unrelated handles that stay open across several awaits. Every unrelated
// read must succeed with the right bytes, and every download must return its object exactly.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { commitStagedUpload, objectReadStream, stageUpload } from "../../src/storage/local-store.js";

const OBJECTS = 16;
const OBJECT_BYTES = 64 * 1024;
const ITERATIONS = 4000;
const CONCURRENCY = 48;

async function collect(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(chunk);
  return Buffer.concat(chunks);
}

async function readUnrelated(filePath, expected) {
  const handle = await fs.open(filePath, "r");
  try {
    const result = Buffer.alloc(expected.length);
    let offset = 0;
    while (offset < expected.length) {
      // Small reads keep the descriptor open across several turns of the event loop.
      const { bytesRead } = await handle.read(result, offset, Math.min(4096, expected.length - offset), offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
      await new Promise(resolve => setImmediate(resolve));
    }
    return result.subarray(0, offset);
  } finally {
    await handle.close();
  }
}

test("storage downloads close only their own file descriptor", { timeout: 300000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "feltus-base-descriptors-"));
  try {
    const projectId = crypto.randomUUID();
    const bucketId = crypto.randomUUID();
    const objects = [];
    for (let index = 0; index < OBJECTS; index++) {
      const content = crypto.randomBytes(OBJECT_BYTES);
      const staged = await stageUpload([content], root, OBJECT_BYTES);
      const objectId = crypto.randomUUID();
      await commitStagedUpload({ root, projectId, bucketId, objectId, tempPath: staged.tempPath });
      objects.push({ objectId, content });
    }
    const unrelatedDirectory = path.join(root, "unrelated");
    await fs.mkdir(unrelatedDirectory);
    const unrelated = [];
    for (let index = 0; index < OBJECTS; index++) {
      const content = crypto.randomBytes(16 * 1024);
      const filePath = path.join(unrelatedDirectory, `file-${index}`);
      await fs.writeFile(filePath, content);
      unrelated.push({ filePath, content });
    }

    const failures = [];
    let downloads = 0;
    let unrelatedReads = 0;
    let next = 0;
    async function worker() {
      while (next < ITERATIONS) {
        const iteration = next++;
        try {
          if (iteration % 2 === 0) {
            const object = objects[iteration % objects.length];
            const stream = await objectReadStream({ root, projectId, bucketId, objectId: object.objectId, expectedSize: OBJECT_BYTES });
            const received = await collect(stream);
            if (!received.equals(object.content)) failures.push(`download ${iteration} returned different bytes`);
            downloads++;
          } else {
            const file = unrelated[iteration % unrelated.length];
            const received = await readUnrelated(file.filePath, file.content);
            if (!received.equals(file.content)) failures.push(`unrelated read ${iteration} returned different bytes`);
            unrelatedReads++;
          }
        } catch (error) {
          failures.push(`${iteration % 2 === 0 ? "download" : "unrelated read"} ${iteration}: ${error.code || error.message}`);
        }
      }
    }
    await Promise.all(Array.from({ length: CONCURRENCY }, worker));
    // Let any late close from the last downloads run before judging the result.
    await new Promise(resolve => setTimeout(resolve, 200));
    assert.deepEqual(failures.slice(0, 10), [], `${failures.length} of ${ITERATIONS} operations failed`);
    assert.equal(downloads + unrelatedReads, ITERATIONS);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
