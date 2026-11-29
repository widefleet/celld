import assert from "node:assert/strict";
import { test } from "node:test";
import { localWorker } from "./local-worker.mjs";

test(
  "AES-KW vectors, generated keys and rejected operations in celld",
  { timeout: 60000 },
  async (t) => {
    const { origin, logs } = await localWorker(t, new URL("./fixtures/aes-kw.js", import.meta.url));
    const response = await fetch(origin, { signal: AbortSignal.timeout(10000) });
    const body = await response.text();
    assert.equal(response.status, 200, `${body}\n${logs()}`);
    assert.deepEqual(JSON.parse(body), { ok: true });
  },
);
