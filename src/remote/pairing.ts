import { SetupError } from "./setup";

export type PairingFailureKind =
  "network" | "timeout" | "http" | "response" | "aborted";
export class PairingRequestError extends SetupError {
  constructor(
    message: string,
    readonly kind: PairingFailureKind,
    readonly status?: number,
    readonly authoritative = false,
  ) {
    super(message);
  }
}
export function retryablePairingError(error: unknown) {
  return (
    error instanceof PairingRequestError &&
    error.kind !== "aborted" &&
    (error.kind !== "http" ||
      !error.authoritative ||
      error.status === 408 ||
      error.status === 429 ||
      (error.status ?? 0) >= 500)
  );
}
export function pairingFailureSummary(error: unknown) {
  return error instanceof PairingRequestError
    ? {
        kind: error.kind,
        httpStatus: error.status ?? null,
        authoritative: error.authoritative,
      }
    : { kind: "unexpected", httpStatus: null, authoritative: false };
}

export type PairState = {
  invitationCode?: string;
  locked: boolean;
  guestPresent?: boolean;
  joinExpiresAt: number;
  transport: "trystero" | "legacy";
  transportSecret?: string;
  expiresAt?: number;
  protocol: number;
  relayOnly: boolean;
  revision: number;
  guestPending?: boolean;
  approved: boolean;
  offer?: RTCSessionDescriptionInit;
  answer?: RTCSessionDescriptionInit;
  candidates: (RTCIceCandidateInit | null)[];
};

export function pairingUrl(
  action: string,
  configured = import.meta.env.VITE_REMOTE_ADMISSION_URL || "",
) {
  if (!configured.trim()) return `/remote-spike/pair/${action}`;
  let url: URL;
  try {
    url = new URL(configured);
  } catch {
    throw new SetupError("Invalid remote admission URL configuration.");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    (url.protocol !== "https:" && !(local && url.protocol === "http:"))
  )
    throw new SetupError(
      "Remote admission requires an HTTPS URL without credentials, query, or fragment (HTTP loopback is allowed for testing).",
    );
  return `${url.href.replace(/\/$/, "")}/${action}`;
}

export async function pairRequest<T>(
  action: string,
  value?: Record<string, unknown>,
  token?: string,
  signal?: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.addEventListener("abort", abort, { once: true });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    abort();
  }, 10000);
  try {
    if (signal?.aborted) controller.abort();
    const target = pairingUrl(action);
    let response: Response;
    try {
      response = await fetch(target, {
        credentials: "omit",
        redirect: "error",
        method: value ? "POST" : "GET",
        headers: {
          "X-CineCove-Spike": "1",
          ...(value ? { "Content-Type": "application/json" } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: value ? JSON.stringify(value) : undefined,
        signal: controller.signal,
      });
    } catch {
      throw new PairingRequestError(
        signal?.aborted
          ? "Pairing request cancelled."
          : timedOut
            ? "Pairing request timed out; retrying may restore signaling."
            : "Pairing service could not be reached.",
        signal?.aborted ? "aborted" : timedOut ? "timeout" : "network",
      );
    }
    const authoritative = response.headers.get("X-CineCove-Pairing") === "1";
    if (!response.headers.get("Content-Type")?.includes("application/json"))
      throw new PairingRequestError(
        `Pairing service returned an unexpected response (HTTP ${response.status}). Check the dev server and HTTPS tunnel.`,
        response.ok ? "response" : "http",
        response.status,
        false,
      );
    let result;
    try {
      result = await response.json();
    } catch {
      throw new PairingRequestError(
        `Pairing service returned invalid JSON (HTTP ${response.status}).`,
        "response",
        response.status,
        authoritative,
      );
    }
    if (!response.ok)
      throw new PairingRequestError(
        authoritative && typeof result?.error === "string"
          ? result.error
          : `Pairing service returned HTTP ${response.status}.`,
        "http",
        response.status,
        authoritative,
      );
    return result as T;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
}
