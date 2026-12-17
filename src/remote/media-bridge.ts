import { ReadWindow, RANGE_WINDOW } from "./read-window";
import type { RangePeer, Source } from "./peer";
import { SetupError, withTimeout } from "./setup";
import { BufferedMediaReader } from "./buffered-reader";

// Scoped to the guest app entry, not the ordinary local-library page.
export async function prepareRemoteWorker() {
  if (
    !isSecureContext ||
    !("serviceWorker" in navigator) ||
    !location.pathname.startsWith("/remote-spike/")
  )
    throw new SetupError(
      "Open the guest invitation over HTTPS in a full browser tab.",
    );
  await withTimeout(
    navigator.serviceWorker.register("/remote-spike/sw.js", {
      scope: "/remote-spike/",
      type: "module",
    }),
    10000,
    "Remote playback worker registration timed out.",
  );
  await withTimeout(
    navigator.serviceWorker.ready,
    10000,
    "Remote playback worker activation timed out.",
  );
  if (!navigator.serviceWorker.controller) {
    await new Promise<void>((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        navigator.serviceWorker.removeEventListener(
          "controllerchange",
          changed,
        );
      };
      const changed = () => {
        if (navigator.serviceWorker.controller) {
          done();
          resolve();
        }
      };
      const timer = setTimeout(() => {
        done();
        reject(
          new SetupError("Refresh the guest page to activate remote playback."),
        );
      }, 5000);
      navigator.serviceWorker.addEventListener("controllerchange", changed);
      changed();
    });
  }
}

export class RemoteMediaBridge {
  private token = crypto.randomUUID();
  private reader: ReadWindow;
  private disposed = false;
  private buffered?: BufferedMediaReader;
  private ports = new Map<MessagePort, AbortController>();
  constructor(peer: RangePeer, reader?: ReadWindow) {
    this.reader =
      reader ??
      new ReadWindow((start, length, signal) =>
        peer.read(start, length, signal),
      );
    navigator.serviceWorker.addEventListener("message", this.message);
  }
  private message = (event: MessageEvent) => {
    if (event.data?.type !== "RANGE" || event.data.token !== this.token) return;
    const port = event.ports[0];
    if (!port) return;
    if (this.disposed || this.ports.size >= 4) {
      port.postMessage({ error: "Remote source unavailable or busy" });
      port.close();
      return;
    }
    const controller = new AbortController();
    this.ports.set(port, controller);
    const close = () => {
      controller.abort();
      this.ports.delete(port);
      port.close();
    };
    let reading = false;
    port.onmessage = async ({ data }) => {
      if (data.type === "CANCEL") {
        close();
        return;
      }
      if (
        data.type !== "READ" ||
        reading ||
        !Number.isSafeInteger(data.start) ||
        !Number.isInteger(data.length) ||
        data.length < 1 ||
        data.length > RANGE_WINDOW
      ) {
        port.postMessage({ error: "Invalid remote range" });
        return;
      }
      reading = true;
      try {
        const bytes = await (this.buffered ?? this.reader).range(
          data.start,
          data.length,
          controller.signal,
        );
        if (!controller.signal.aborted)
          port.postMessage({ bytes: bytes.buffer }, [bytes.buffer]);
      } catch {
        if (!controller.signal.aborted)
          port.postMessage({ error: "Remote source could not be read" });
        close();
      } finally {
        reading = false;
      }
    };
  };
  async register(source: Source) {
    this.buffered?.dispose();
    this.buffered = new BufferedMediaReader(this.reader, source.size);
    const channel = new MessageChannel();
    try {
      await withTimeout(
        new Promise<void>((resolve) => {
          channel.port1.onmessage = () => resolve();
          navigator.serviceWorker.controller!.postMessage(
            {
              type: "REGISTER",
              token: this.token,
              size: source.size,
              mime: source.mime,
            },
            [channel.port2],
          );
        }),
        5000,
        "Remote media registration timed out.",
      );
      if (this.disposed)
        throw new SetupError("Remote source was disconnected.");
      return `/remote-spike/media/${this.token}`;
    } finally {
      channel.port1.close();
    }
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.buffered?.dispose();
    navigator.serviceWorker.removeEventListener("message", this.message);
    navigator.serviceWorker.controller?.postMessage({
      type: "UNREGISTER",
      token: this.token,
    });
    for (const [port, controller] of this.ports) {
      controller.abort();
      port.close();
    }
    this.ports.clear();
  }
  diagnostics() {
    return this.buffered?.diagnostics();
  }
}
