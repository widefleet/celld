import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { localWorker } from "./local-worker.mjs";

const fixture = new URL("./fixtures/promise-context.js", import.meta.url);
const dead = "This promise was created by a request that has since ended, so it can never settle. With the handle_cross_request_promise_resolution compatibility flag, a promise can only settle in the request that created it, and settling it after that request ends is dropped.";

for (const [name, metadata, modern] of [
  ["the preceding compatibility date", { compatibility_date: "2024-10-13" }, false],
  ["default", { compatibility_date: "2024-10-14" }, true],
  ["opt in", { compatibility_date: "2024-10-13", compatibility_flags: ["handle_cross_request_promise_resolution"] }, true],
  ["opt out", { compatibility_flags: ["no_handle_cross_request_promise_resolution"] }, false],
]) {
  test(`cross-request promise settlement with ${name}`, { timeout: 60000 }, async (t) => {
    const { origin, logs } = await localWorker(t, fixture, metadata);
    const get = async (path) => {
      const r = await fetch(origin + path, { signal: AbortSignal.timeout(7000) });
      assert.equal(r.status, 200, logs());
      return r;
    };
    const state = async () => (await get("/state")).json();
    const waitFor = async (predicate) => {
      for (let i = 0; i < 100; i++) {
        if (predicate(await state())) return;
        await delay(5);
      }
      assert.fail(logs());
    };
    if (!modern) {
      await get("/owner");
      await get("/settle");
      assert.deepEqual((await state()).reactions, ["fulfilled"]);
      assert.deepEqual(await (await get("/follow")).json(), { value: "value" });
      return;
    }
    // Retire the creator while a follower is already parked on its promise.
    const owner = get("/owner?live");
    await waitFor((s) => s.created);
    const following = get("/follow");
    await waitFor((s) => s.followed);
    await get("/retire");
    await owner;
    await get("/settle");
    assert.deepEqual(await (await following).json(), { error: dead });
    assert.deepEqual((await state()).reactions, []);
    await waitFor(() => /Warning: A promise was resolved or rejected from a different request context[\s\S]*?\bat .*fetch/.test(logs()));
    assert.deepEqual(await (await get("/follow")).json(), { error: dead });

    const batch = get("/batch");
    await waitFor(s => s.batchReady);
    await get("/settle-batch");
    assert.deepEqual(await (await batch).json(), ["a", "b", "microtask"]);

    // Settle while the creating request is still running. Exercise fulfillment
    // and rejection independently and verify the new owner of the following I/O.
    for (const rejected of [false, true]) {
      const living = get("/owner?live" + (rejected ? "&reject" : ""));
      await waitFor((s) => !s.followed);
      const result = get("/follow");
      await waitFor((s) => s.followed);
      await get("/settle");
      assert.deepEqual(await (await result).json(), rejected ? { error: "value" } : { value: "value" });
      assert.deepEqual((await state()).reactions, [rejected ? "rejected" : "fulfilled"]);
      await get("/retire");
      await living;
      // A settled promise can still be followed after its owner retires.
      assert.deepEqual(await (await get("/follow")).json(), rejected ? { error: "value" } : { value: "value" });
    }
  });
}

test("I/O from a module promise reaction belongs to the executing request", async (t) => {
  const { origin } = await localWorker(t, new URL("./fixtures/module-promise.js", import.meta.url));
  assert.deepEqual(await (await fetch(origin + "/attach")).json(), []);
  assert.deepEqual(await (await fetch(origin + "/resolve")).json(), ["entered", "timer"]);
});
