let shared, started, late, observed;

export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/start") {
      const source = Promise.withResolvers();
      const consumer = Promise.withResolvers();
      shared = source.promise;
      started = consumer.resolve;
      const timeout = setTimeout(() => consumer.reject(new Error("consumer timed out")), 5000);
      try {
        await env.JOBS.send("live");
        await consumer.promise;
        source.resolve("value");
      } finally {
        clearTimeout(timeout);
      }
    } else if (path === "/create") {
      observed = null;
      shared = new Promise(resolve => { late = resolve; });
    } else if (path === "/publish") {
      await env.JOBS.send("expired");
    }
    return Response.json(observed ?? null);
  },
  async queue(batch) {
    if (batch.messages[0].body === "expired") late("settled too late");
    else started();
    try {
      const value = await shared;
      await scheduler.wait(10);
      observed = value;
    } catch (error) {
      observed = error.message;
    }
    batch.ackAll();
  },
};
