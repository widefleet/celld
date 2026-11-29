const shared = Promise.withResolvers();
const events = [];

export default {
  async fetch(request) {
    if (new URL(request.url).pathname === "/attach") {
      shared.promise.then(async () => {
        events.push("entered");
        await scheduler.wait(10);
        events.push("timer");
      });
    } else {
      shared.resolve();
      await scheduler.wait(80);
    }
    return Response.json(events);
  },
};
