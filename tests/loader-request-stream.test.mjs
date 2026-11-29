import assert from "node:assert/strict";
import { test } from "node:test";
import { localWorker } from "./local-worker.mjs";

test("a loaded worker can return before upload EOF and a later write observes disconnect", async (t) => {
  const { origin, logs } = await localWorker(t, new URL("./fixtures/loader-request-stream.js", import.meta.url), {
    worker_loaders: [{ binding: "LOADER" }],
  });
  for (const [path, state] of [["/close", "closed"], ["/write", "Network connection lost."]]) {
    const response = await fetch(origin + path, { signal: AbortSignal.timeout(5000) });
    assert.equal(response.status, 200, logs());
    assert.deepEqual(await response.json(), { value: "42", afterResponse: "pending", state });
  }
});
