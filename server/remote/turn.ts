import { parseIceServers } from "../../src/remote/setup";
import {
  createHash,
  createHmac,
  randomBytes,
  timingSafeEqual,
} from "node:crypto";

export function relayHostAllowed(
  env: Record<string, string>,
  password: unknown,
) {
  if (
    !env.CINECOVE_TURN_PROVIDER &&
    !env.CINECOVE_TURN_KEY_ID &&
    !env.CINECOVE_TURN_API_TOKEN &&
    !env.CINECOVE_TURN_URLS &&
    !env.CINECOVE_TURN_AUTH_SECRET
  )
    return true;
  const expected = env.CINECOVE_TURN_HOST_PASSWORD;
  if (
    !expected ||
    expected.length < 16 ||
    typeof password !== "string" ||
    password.length > 256
  )
    return false;
  const hash = (value: string) => createHash("sha256").update(value).digest();
  return timingSafeEqual(hash(expected), hash(password));
}

// These secrets are server-only; never use a VITE_ prefix.
export function turnIssuer(env: Record<string, string>, request = fetch) {
  const id = env.CINECOVE_TURN_KEY_ID;
  const token = env.CINECOVE_TURN_API_TOKEN;
  const provider = env.CINECOVE_TURN_PROVIDER || "cloudflare";
  const ttl = 4 * 60 * 60;
  let issued = 0;
  let windowStart = Date.now();
  return async (): Promise<RTCIceServer[]> => {
    if (provider !== "cloudflare" && provider !== "coturn")
      throw new Error("Unsupported TURN provider");
    if (provider === "cloudflare") {
      if (
        !id &&
        !token &&
        !env.CINECOVE_TURN_URLS &&
        !env.CINECOVE_TURN_AUTH_SECRET
      )
        return [];
      if (!id || !token) throw new Error("Incomplete TURN configuration");
    }
    if (Date.now() - windowStart >= 60 * 60 * 1000) {
      windowStart = Date.now();
      issued = 0;
    }
    if (++issued > 32) throw new Error("Spike TURN issuance limit reached");
    if (provider === "coturn") {
      const secret = env.CINECOVE_TURN_AUTH_SECRET;
      if (!secret || secret.length < 32 || secret.length > 4096)
        throw new Error(
          "Configure a coturn shared secret of at least 32 characters",
        );
      let urls: unknown;
      try {
        urls = JSON.parse(env.CINECOVE_TURN_URLS || "");
      } catch {
        throw new Error("Configure coturn URLs as a JSON array");
      }
      if (
        !Array.isArray(urls) ||
        !urls.length ||
        urls.some((url) => typeof url !== "string" || !/^turns?:/.test(url))
      )
        throw new Error(
          "Configure coturn URLs as a JSON array of TURN addresses",
        );
      const username = `${Math.floor(Date.now() / 1000) + ttl}:${randomBytes(16).toString("hex")}`;
      const credential = createHmac("sha1", secret)
        .update(username)
        .digest("base64");
      return parseIceServers(JSON.stringify([{ urls, username, credential }]));
    }
    const response = await request(
      `https://rtc.live.cloudflare.com/v1/turn/keys/${encodeURIComponent(id)}/credentials/generate-ice-servers`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttl }),
        signal: AbortSignal.timeout(8000),
      },
    );
    if (!response.ok) throw new Error("TURN credential request failed");
    const data = await response.json();
    const servers = parseIceServers(JSON.stringify(data.iceServers));
    if (
      !servers.some(
        (server) =>
          [server.urls].flat().some((url) => /^turns?:/.test(url)) &&
          server.username &&
          server.credential,
      )
    )
      throw new Error("TURN response has no authenticated relay");
    return servers.map(({ urls, username, credential }) => ({
      urls,
      username,
      credential,
    }));
  };
}
