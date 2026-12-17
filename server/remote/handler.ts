import type { IncomingMessage, ServerResponse } from "node:http";
import { PairingStore, PairingError } from "./store";
import { relayHostAllowed, turnIssuer } from "./turn";

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  if (Number(req.headers["content-length"] || 0) > 72 * 1024)
    throw new PairingError(413, "Signaling message too large.");
  if (!req.headers["content-type"]?.startsWith("application/json"))
    throw new PairingError(415, "JSON signaling messages required.");
  let length = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 72 * 1024)
      throw new PairingError(413, "Signaling message too large.");
    chunks.push(chunk);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new PairingError(400, "Invalid signaling message.");
  return value;
}

export function createPairingHandler(
  env: Record<string, string>,
  options: {
    allowCrossSite?: boolean;
    hostAllowed?: (password: unknown) => boolean;
  } = {},
) {
  const store = new PairingStore();
  const issueTurn = turnIssuer(env);
  const timer = setInterval(() => store.expire(), 30000);
  timer.unref();
  let windowStart = Date.now(),
    attempts = 0;
  async function handle(req: IncomingMessage, res: ServerResponse) {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-CineCove-Pairing", "1");
    res.setHeader("Content-Type", "application/json");
    try {
      if (
        req.headers["x-cinecove-spike"] !== "1" ||
        (req.headers["sec-fetch-site"] === "cross-site" &&
          !options.allowCrossSite)
      )
        throw new PairingError(403, "Use the pairing controls on this page.");
      const url = new URL(req.url || "/", "http://localhost");
      const action = url.pathname.slice(1);
      const token = req.headers.authorization?.replace(/^Bearer /, "") || "";
      let result: unknown;
      if (req.method === "GET" && action === "state") {
        result = store.state(url.searchParams.get("code") || "", token);
      } else if (req.method === "GET" && action === "messages") {
        result = store.messages(
          url.searchParams.get("code") || "",
          token,
          Number(url.searchParams.get("revision")),
          Number(url.searchParams.get("after")),
        );
      } else if (req.method === "GET" && action === "ice") {
        result = await store.ice(
          url.searchParams.get("code") || "",
          token,
          issueTurn,
        );
      } else if (req.method === "POST") {
        const value = await body(req);
        if (["create", "join", "renew"].includes(action)) {
          if (Date.now() - windowStart > 60000) {
            windowStart = Date.now();
            attempts = 0;
          }
          if (++attempts > 120)
            throw new PairingError(
              429,
              "Too many pairing attempts. Wait one minute.",
            );
        }
        const code =
          typeof value.code === "string" ? value.code.trim().toUpperCase() : "";
        if (action === "create") {
          if (
            !(
              options.hostAllowed ??
              ((password) => relayHostAllowed(env, password))
            )(value.hostPassword)
          )
            throw new PairingError(
              403,
              "Enter the host password configured on the admission server. Guests do not need this password.",
            );
          result = store.create(
            value.relayOnly === true,
            value.transport === "legacy" ? "legacy" : "trystero",
            value.durationMinutes,
          );
        } else if (action === "join")
          result = store.join(
            code,
            typeof value.resumeToken === "string"
              ? value.resumeToken
              : undefined,
          );
        else if (action === "renew") result = store.renew(code, token);
        else {
          store.write(code, token, action, value);
          result = { ok: true };
        }
      } else throw new PairingError(405, "Unsupported pairing request.");
      res.end(JSON.stringify(result));
    } catch (error) {
      res.statusCode = error instanceof PairingError ? error.status : 400;
      // Do not log or echo SDP, ICE credentials, or arbitrary input.
      res.end(
        JSON.stringify({
          error:
            error instanceof PairingError
              ? error.message
              : "Invalid connection description or signaling request.",
        }),
      );
    }
  }
  return { handle, close: () => clearInterval(timer) };
}
