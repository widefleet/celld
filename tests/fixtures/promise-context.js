let promise, settle, releaseOwner;
let followed, reactions, finishBatch;

export default {
  async fetch(request) {
    const { pathname, searchParams } = new URL(request.url);
    switch (pathname) {
      case "/owner": {
        followed = false;
        reactions = [];
        promise = new Promise((resolve, reject) => {
          settle = searchParams.has("reject") ? reject : resolve;
        });
        promise.then(() => reactions.push("fulfilled"), () => reactions.push("rejected"));
        if (searchParams.has("live")) {
          // The test can release the owner once a second invocation is waiting.
          let timeout;
          await new Promise(resolve => {
            releaseOwner = resolve;
            timeout = setTimeout(resolve, 5000);
          });
          clearTimeout(timeout);
        }
        return new Response("done");
      }
      case "/follow":
        followed = true;
        try {
          const value = await promise;
          await scheduler.wait(10);
          return Response.json({ value });
        } catch (error) {
          return Response.json({ error: String(error.message ?? error) });
        }
      case "/settle":
        settle("value");
        return new Response("done");
      case "/retire":
        releaseOwner();
        return new Response("done");
      case "/batch": {
        const log = [];
        const a = Promise.withResolvers();
        const b = Promise.withResolvers();
        a.promise.then(() => {
          log.push("a");
          queueMicrotask(() => log.push("microtask"));
        });
        b.promise.then(() => log.push("b"));
        finishBatch = () => { a.resolve(); b.resolve(); };
        const timer = setTimeout(() => {}, 5000);
        await Promise.all([a.promise, b.promise]);
        clearTimeout(timer);
        return Response.json(log);
      }
      case "/settle-batch":
        finishBatch();
        return new Response("done");
      case "/state":
        return Response.json({ created: !!promise, followed, reactions, batchReady: !!finishBatch });
    }
    return new Response(null, { status: 404 });
  },
};
