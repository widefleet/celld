import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { localWorker } from "./local-worker.mjs";

test("an entrypoint RPC awaiting another call's promise keeps its own I/O alive", async (t) => {
  const { origin, logs } = await localWorker(t, new URL("./fixtures/promise-rpc.js", import.meta.url), {
    worker_loaders: [{ binding: "LOADER" }],
  });
  const response = await fetch(origin, { signal: AbortSignal.timeout(10000) });
  assert.equal(response.status, 200, logs());
  assert.deepEqual(await response.json(), ["value", "value"]);
});

test("a queue consumer resumes with its own I/O or observes the promise owner ending", async (t) => {
  const { origin, logs } = await localWorker(t, new URL("./fixtures/promise-queue.js", import.meta.url), {
    queues: {
      producers: [{ binding: "JOBS", queue: "sample" }],
      consumers: [{ queue: "sample", max_batch_size: 1, max_batch_timeout: 0, max_retries: 0 }],
    },
  });
  const get = async (path) => {
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(10000) });
    assert.equal(response.status, 200, logs());
    return response.json();
  };
  const observation = async () => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const value = await get("/state");
      if (value !== null) return value;
      await delay(10);
    }
    assert.fail(logs());
  };
  await get("/start");
  assert.equal(await observation(), "value");
  await get("/create");
  await get("/publish");
  assert.match(await observation(), /^This promise was created by a request that has since ended,/);
});
