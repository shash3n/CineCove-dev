import { parseRange } from "./range.js";

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);

// No catalog, media cache, or persistent session state in this worker.
// A capability URL is bound to its creating tab; other tabs cannot read it.
const sessions = new Map();
self.addEventListener("message", (event) => {
  const { type, token, size, mime } = event.data || {};
  if (
    type === "REGISTER" &&
    /^[a-f0-9-]{36}$/.test(token) &&
    Number.isSafeInteger(size) &&
    size >= 0
  ) {
    sessions.set(token, { clientId: event.source.id, size, mime });
    event.ports[0]?.postMessage({ ok: true });
  } else if (
    type === "UNREGISTER" &&
    sessions.get(token)?.clientId === event.source.id
  ) {
    sessions.delete(token);
  }
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (
    url.origin !== self.location.origin ||
    !url.pathname.startsWith("/remote-spike/media/")
  )
    return;
  event.respondWith(serve(event, url.pathname.split("/").pop()));
});

async function serve(event, token) {
  const session = sessions.get(token);
  if (!session || session.clientId !== event.clientId)
    return new Response("Source unavailable; reconnect the peer", {
      status: 410,
    });
  if (!["GET", "HEAD"].includes(event.request.method))
    return new Response(null, { status: 405, headers: { Allow: "GET, HEAD" } });
  const client = await self.clients.get(session.clientId);
  if (!client) {
    sessions.delete(token);
    return new Response(null, { status: 410 });
  }
  const range = parseRange(event.request.headers.get("Range"), session.size);
  const headers = new Headers({
    "Accept-Ranges": "bytes",
    "Cache-Control": "no-store",
    "Content-Type": /^[-\w.+]+\/[-\w.+]+$/.test(session.mime)
      ? session.mime
      : "application/octet-stream",
  });
  if (!range) {
    headers.set("Content-Range", `bytes */${session.size}`);
    return new Response(null, { status: 416, headers });
  }
  headers.set("Content-Length", String(range.end - range.start + 1));
  if (range.partial)
    headers.set(
      "Content-Range",
      `bytes ${range.start}-${range.end}/${session.size}`,
    );
  const status = range.partial ? 206 : 200;
  if (event.request.method === "HEAD" || !session.size)
    return new Response(null, { status, headers });

  const channel = new MessageChannel();
  let offset = range.start,
    active = false,
    stopped = false,
    timer;
  let waiting;
  function stop() {
    stopped = true;
    clearTimeout(timer);
    channel.port1.postMessage({ type: "CANCEL" });
    channel.port1.close();
    waiting?.reject(new Error("Range cancelled"));
    waiting = undefined;
    event.request.signal.removeEventListener("abort", stop);
  }
  channel.port1.onmessage = ({ data }) => {
    if (!waiting) return;
    clearTimeout(timer);
    const pending = waiting;
    waiting = undefined;
    if (data.error) pending.reject(new Error(data.error));
    else if (
      !(data.bytes instanceof ArrayBuffer) ||
      data.bytes.byteLength !== pending.length
    )
      pending.reject(new Error("Invalid byte count"));
    else pending.resolve(new Uint8Array(data.bytes));
  };
  client.postMessage({ type: "RANGE", token }, [channel.port2]);
  event.request.signal.addEventListener("abort", stop, { once: true });
  const stream = new ReadableStream(
    {
      async pull(controller) {
        if (active || stopped) return;
        active = true;
        try {
          const length = Math.min(255 * 1024, range.end - offset + 1);
          const bytes = await new Promise((resolve, reject) => {
            waiting = { resolve, reject, length };
            timer = setTimeout(
              () => reject(new Error("Host read timed out")),
              15000,
            );
            channel.port1.postMessage({ type: "READ", start: offset, length });
          });
          if (stopped) throw new Error("Range cancelled");
          offset += bytes.byteLength;
          controller.enqueue(bytes);
          if (offset > range.end) {
            controller.close();
            stop();
          }
        } catch (error) {
          controller.error(error);
          stop();
        } finally {
          active = false;
        }
      },
      cancel: stop,
    },
    // One bounded window ahead while the video consumes the previous one.
    { highWaterMark: 255 * 1024, size: (chunk) => chunk.byteLength },
  );
  return new Response(stream, { status, headers });
}
