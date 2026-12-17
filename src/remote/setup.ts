export class SetupError extends Error {}

export function parseIceServers(value: string): RTCIceServer[] {
  let servers: unknown;
  try {
    servers = JSON.parse(value);
  } catch {
    throw new SetupError(
      "ICE servers must contain a JSON array such as []. Paste the host offer into Paste peer description, not ICE servers.",
    );
  }
  if (!Array.isArray(servers) || servers.length > 8)
    throw new SetupError(
      "ICE servers must be an array of up to eight server entries. Paste the host offer into Paste peer description.",
    );
  for (const server of servers) {
    if (!server || typeof server !== "object")
      throw new SetupError("Each ICE server needs a urls field.");
    const urls = Array.isArray(server.urls) ? server.urls : [server.urls];
    if (
      !urls.length ||
      urls.length > 16 ||
      urls.some(
        (url: unknown) =>
          typeof url !== "string" ||
          url.length > 2048 ||
          !/^turns?:\S+$|^stuns?:\S+$/.test(url),
      )
    )
      throw new SetupError(
        "ICE server urls must use stun:, stuns:, turn:, or turns: addresses.",
      );
    if (
      (server.username !== undefined && typeof server.username !== "string") ||
      (server.credential !== undefined && typeof server.credential !== "string")
    )
      throw new SetupError(
        "ICE server username and credential must be strings.",
      );
  }
  return servers;
}

export function parseDescription(
  value: string,
  expected: "offer" | "answer",
): RTCSessionDescriptionInit {
  if (!value.trim())
    throw new SetupError(
      `Paste the peer's ${expected} into Paste peer description first.`,
    );
  if (value.length > 65536)
    throw new SetupError("Connection description is too large.");
  let description;
  try {
    description = JSON.parse(value.trim());
  } catch {
    throw new SetupError(
      `The ${expected} is not valid JSON. Copy the entire outgoing description without extra text.`,
    );
  }
  if (
    !description ||
    description.type !== expected ||
    typeof description.sdp !== "string"
  )
    throw new SetupError(
      `Expected a ${expected} description with type and sdp fields. Check that you copied the correct peer's outgoing description.`,
    );
  if (
    !description.sdp.startsWith("v=0") ||
    !/^m=application\s/m.test(description.sdp)
  )
    throw new SetupError(
      "The description does not contain a WebRTC data-channel session. Create a fresh CineCove offer and answer.",
    );
  return { type: expected, sdp: description.sdp };
}

export async function withTimeout<T>(
  promise: Promise<T>,
  ms: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new SetupError(message)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// Browser parse/SDP errors can contain input fragments. Keep those out of reports.
export function setupErrorMessage(error: unknown): string {
  if (error instanceof SetupError) return error.message;
  const name = error instanceof Error ? error.name : "UnknownError";
  return `Browser rejected this step (${name}). Check the setup stage in Connection diagnostics.`;
}
