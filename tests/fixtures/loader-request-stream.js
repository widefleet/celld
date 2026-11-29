const module = `
export default { async fetch(request) {
  const reader = request.body.getReader();
  const { value } = await reader.read();
  await reader.cancel();
  return new Response(String(value[0]));
}};
`;

export default {
  async fetch(request, env) {
    const child = env.LOADER.get("stream", () => ({
      compatibilityDate: "2026-10-01", mainModule: "child.js", modules: { "child.js": module },
    })).getEntrypoint();
    const stream = new TransformStream();
    const writer = stream.writable.getWriter();
    const received = child.fetch("https://child.invalid/", { method: "POST", body: stream.readable });
    await writer.write(new Uint8Array([42]));
    const value = await (await received).text();
    let state = "pending";
    writer.closed.then(() => { state = "closed"; }, error => { state = error.message; });
    await scheduler.wait(10);
    const afterResponse = state;
    if (new URL(request.url).pathname === "/close") await writer.close();
    else await writer.write(new Uint8Array([99]));
    await writer.closed.catch(() => {});
    return Response.json({ value, afterResponse, state });
  },
};
