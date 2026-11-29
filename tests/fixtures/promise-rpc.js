const child = `
import { WorkerEntrypoint } from "cloudflare:workers";

let shared, settle, following = false;
export class Runner extends WorkerEntrypoint {
  async owner() {
    shared = new Promise(resolve => { settle = resolve; });
    const timeout = setTimeout(() => settle("owner timed out"), 5000);
    try { return await shared; }
    finally { clearTimeout(timeout); }
  }
  async follower() {
    following = true;
    const value = await shared;
    await scheduler.wait(10);
    return value;
  }
  status() { return { created: !!shared, following }; }
  release() { settle("value"); }
}
`;

export default {
  async fetch(_request, env) {
    const runner = env.LOADER.get("promise-test", () => ({
      compatibilityDate: "2026-10-01",
      mainModule: "child.js",
      modules: { "child.js": child },
    })).getEntrypoint("Runner");
    const owner = runner.owner();
    while (!(await runner.status()).created) await scheduler.wait(1);
    const follower = runner.follower();
    while (!(await runner.status()).following) await scheduler.wait(1);
    await runner.release();
    return Response.json(await Promise.all([owner, follower]));
  },
};
