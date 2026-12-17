import { randomBytes } from "node:crypto";
import { parseDescription } from "../../src/remote/setup";

const TTL = 10 * 60 * 1000;
const VIEWING_TTL = 4 * 60 * 60 * 1000;
type Room = {
  transport: "trystero" | "legacy";
  transportSecret: string;
  signals: {
    host: { topic: string; message: string }[];
    guest: { topic: string; message: string }[];
  };
  signalOffsets: { host: number; guest: number };
  code: string;
  invitationCode: string;
  hostToken: string;
  guestToken?: string;
  expiresAt: number;
  joinExpiresAt: number;
  approved: boolean;
  locked: boolean;
  durationMs: number;
  viewingStarted: boolean;
  revision: number;
  offer?: RTCSessionDescriptionInit;
  answer?: RTCSessionDescriptionInit;
  hostCandidates: (RTCIceCandidateInit | null)[];
  guestCandidates: (RTCIceCandidateInit | null)[];
  relayOnly: boolean;
  turn?: Map<string, Promise<RTCIceServer[]>>;
};
export class PairingError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

// Local spike only: bounded, memory-only signaling. Never accepts media/catalogs.
export class PairingStore {
  private rooms = new Map<string, Room>();
  private invitations = new Map<string, string>();
  constructor(private now = () => Date.now()) {}
  expire() {
    for (const [code, room] of this.rooms)
      if (room.expiresAt <= this.now()) {
        this.invitations.delete(room.invitationCode);
        this.rooms.delete(code);
      }
  }
  create(
    relayOnly = false,
    transport: "trystero" | "legacy" = "trystero",
    durationMinutes: unknown = 240,
  ) {
    if (
      !Number.isInteger(durationMinutes) ||
      Number(durationMinutes) < 1 ||
      Number(durationMinutes) > 240
    )
      throw new PairingError(
        400,
        "Choose a session duration from 1 to 240 minutes.",
      );
    this.expire();
    if (this.rooms.size >= 32)
      throw new PairingError(
        429,
        "Too many test pairings; wait for expiry or end an existing pairing.",
      );
    let code: string;
    do {
      code = randomBytes(5).toString("hex").toUpperCase();
    } while (this.rooms.has(code) || this.invitations.has(code));
    const room: Room = {
      transport,
      transportSecret: randomBytes(32).toString("base64url"),
      signals: { host: [], guest: [] },
      signalOffsets: { host: 0, guest: 0 },
      code,
      invitationCode: code,
      hostToken: randomBytes(32).toString("base64url"),
      expiresAt: this.now() + TTL,
      joinExpiresAt: this.now() + TTL,
      approved: false,
      locked: false,
      durationMs: Number(durationMinutes) * 60000,
      viewingStarted: false,
      revision: 1,
      hostCandidates: [],
      guestCandidates: [],
      relayOnly,
    };
    this.rooms.set(code, room);
    this.invitations.set(code, code);
    return { code, hostToken: room.hostToken, expiresAt: room.expiresAt };
  }
  private room(code: string) {
    this.expire();
    const room = this.rooms.get(code);
    if (!room)
      throw new PairingError(
        404,
        "Pairing expired or unavailable. Ask the host for a new QR code.",
      );
    return room;
  }
  join(code: string, resumeToken?: string) {
    this.expire();
    // Existing participants use the stable session locator; new guests must use
    // the current invitation. Rotating an invitation never changes transport URLs.
    const existing = this.rooms.get(code);
    const resume = !!resumeToken && existing?.guestToken === resumeToken;
    const room = this.room(resume ? code : this.invitations.get(code) || "");
    if (room.guestToken) {
      if (resumeToken !== room.guestToken)
        throw new PairingError(
          409,
          "This pairing already has a guest. Ask the host to create another pairing.",
        );
      room.revision++;
      room.transportSecret = randomBytes(32).toString("base64url");
      room.signals = { host: [], guest: [] };
      room.signalOffsets = { host: 0, guest: 0 };
      room.offer = room.answer = undefined;
      room.hostCandidates = [];
      room.guestCandidates = [];
    } else {
      if (room.locked)
        throw new PairingError(403, "This room is locked to new guests.");
      if (this.now() >= room.joinExpiresAt)
        throw new PairingError(
          404,
          "Pairing invitation expired. Ask the host for a fresh QR code.",
        );
      room.guestToken = randomBytes(32).toString("base64url");
    }
    return {
      guestToken: room.guestToken,
      sessionCode: room.code,
      revision: room.revision,
      expiresAt: room.expiresAt,
    };
  }
  renew(code: string, token: string) {
    const { room, host } = this.authorize(code, token);
    if (!host)
      throw new PairingError(403, "Only the host can renew invitations.");
    if (room.transport !== "trystero")
      throw new PairingError(
        403,
        "Invitation renewal requires a Trystero room.",
      );
    let invitationCode: string;
    do {
      invitationCode = randomBytes(5).toString("hex").toUpperCase();
    } while (
      this.rooms.has(invitationCode) ||
      this.invitations.has(invitationCode)
    );
    this.invitations.delete(room.invitationCode);
    room.invitationCode = invitationCode;
    room.joinExpiresAt = room.viewingStarted
      ? Math.min(this.now() + TTL, room.expiresAt)
      : this.now() + TTL;
    if (!room.viewingStarted) room.expiresAt = room.joinExpiresAt;
    this.invitations.set(invitationCode, room.code);
    return { invitationCode, joinExpiresAt: room.joinExpiresAt };
  }
  private authorize(code: string, token: string) {
    const room = this.room(code);
    const host = token === room.hostToken;
    if (!host && (!room.guestToken || token !== room.guestToken))
      throw new PairingError(401, "Pairing credential is no longer valid.");
    return { room, host };
  }
  state(code: string, token: string) {
    const { room, host } = this.authorize(code, token);
    return host
      ? {
          protocol: 2,
          invitationCode: room.invitationCode,
          locked: room.locked,
          guestPresent: !!room.guestToken,
          joinExpiresAt: room.joinExpiresAt,
          transport: room.transport,
          expiresAt: room.expiresAt,
          transportSecret: room.approved ? room.transportSecret : undefined,
          relayOnly: room.relayOnly,
          revision: room.revision,
          guestPending: !!room.guestToken && !room.approved,
          approved: room.approved,
          answer: room.answer,
          candidates: room.guestCandidates,
        }
      : {
          protocol: 2,
          locked: room.locked,
          joinExpiresAt: room.joinExpiresAt,
          transport: room.transport,
          expiresAt: room.expiresAt,
          transportSecret: room.approved ? room.transportSecret : undefined,
          relayOnly: room.relayOnly,
          revision: room.revision,
          approved: room.approved,
          offer: room.approved ? room.offer : undefined,
          candidates: room.approved ? room.hostCandidates : [],
        };
  }
  async ice(code: string, token: string, issue: () => Promise<RTCIceServer[]>) {
    const { room } = this.authorize(code, token);
    if (!room.approved)
      throw new PairingError(
        403,
        "Approve the guest before requesting relay access.",
      );
    room.turn ??= new Map();
    // At most one issuance attempt per role per room, including failures.
    let pending = room.turn.get(token);
    if (!pending) {
      pending = issue();
      room.turn.set(token, pending);
    }
    try {
      const iceServers = await pending;
      this.authorize(code, token);
      if (room.relayOnly && !iceServers.length)
        throw new Error("Relay unavailable");
      return { iceServers, relayOnly: room.relayOnly };
    } catch {
      throw new PairingError(
        503,
        "TURN relay unavailable. Check the selected Cloudflare or coturn configuration on the dev server, then restart and create a new pairing. See docs/turn-setup.md.",
      );
    }
  }
  messages(code: string, token: string, revision: number, after: number) {
    const { room, host } = this.authorize(code, token);
    if (
      !room.approved ||
      room.transport !== "trystero" ||
      revision !== room.revision
    )
      throw new PairingError(403, "Transport access is no longer valid.");
    const role = host ? "guest" : "host";
    const queue = room.signals[role];
    const offset = room.signalOffsets[role];
    if (
      !Number.isSafeInteger(after) ||
      after < offset ||
      after > offset + queue.length
    )
      throw new PairingError(400, "Invalid signaling cursor.");
    queue.splice(0, after - offset);
    room.signalOffsets[role] = after;
    return { messages: [...queue], cursor: after + queue.length };
  }
  write(
    code: string,
    token: string,
    action: string,
    body: Record<string, unknown>,
  ) {
    const { room, host } = this.authorize(code, token);
    if (action === "end" && host) {
      this.invitations.delete(room.invitationCode);
      this.rooms.delete(code);
      return;
    }
    if (action === "approve" && host && room.guestToken) {
      if (!room.viewingStarted && room.transport === "trystero") {
        room.expiresAt = this.now() + Math.min(room.durationMs, VIEWING_TTL);
        room.viewingStarted = true;
      }
      room.approved = true;
      return;
    }
    if (action === "lock" && host && typeof body.locked === "boolean") {
      room.locked = body.locked;
      return;
    }
    if (
      action === "reconnect" &&
      !host &&
      room.approved &&
      room.transport === "trystero"
    ) {
      if (body.revision !== room.revision)
        throw new PairingError(
          409,
          "Connection already changed; wait for the current connection.",
        );
      this.join(code, token);
      return;
    }
    if ((action === "reject" && host) || (action === "leave" && !host)) {
      room.guestToken = undefined;
      room.turn = undefined;
      room.approved = false;
      room.offer = room.answer = undefined;
      room.hostCandidates = [];
      room.guestCandidates = [];
      room.revision++;
      room.transportSecret = randomBytes(32).toString("base64url");
      room.signals = { host: [], guest: [] };
      room.signalOffsets = { host: 0, guest: 0 };
      return;
    }
    if (action === "signal") {
      if (
        !room.approved ||
        room.transport !== "trystero" ||
        body.revision !== room.revision
      )
        throw new PairingError(403, "Transport access is no longer valid.");
      const { topic, message } = body;
      const queue = host ? room.signals.host : room.signals.guest;
      if (
        typeof topic !== "string" ||
        !/^[a-z0-9]{20,40}$/.test(topic) ||
        typeof message !== "string" ||
        Buffer.byteLength(message) > 65536 ||
        queue.length >= 128 ||
        queue.reduce(
          (bytes, entry) => bytes + Buffer.byteLength(entry.message),
          0,
        ) +
          Buffer.byteLength(message) >
          512 * 1024
      )
        throw new PairingError(
          400,
          "Invalid or excessive transport signaling.",
        );
      queue.push({ topic, message });
      return;
    }
    if (room.transport === "trystero")
      throw new PairingError(403, "This pairing uses Trystero signaling.");
    if (
      !["offer", "answer", "candidates"].includes(action) ||
      (action === "offer" && !host) ||
      (action === "answer" && host)
    )
      throw new PairingError(403, "This pairing action is not allowed.");
    if (body.revision !== room.revision)
      throw new PairingError(
        409,
        "Pairing changed; reconnect using the current QR code.",
      );
    if (action === "candidates") {
      if ((!host && !room.approved) || (host ? !room.offer : !room.answer))
        throw new PairingError(
          403,
          "Publish an approved connection description before its candidates.",
        );
      const target = host ? room.hostCandidates : room.guestCandidates;
      const batch = body.candidates;
      if (!Number.isInteger(body.offset) || body.offset !== target.length)
        throw new PairingError(
          409,
          "Candidate sequence changed; reconnect pairing.",
        );
      if (
        !Array.isArray(batch) ||
        !batch.length ||
        batch.length > 16 ||
        target.length + batch.length > 128
      )
        throw new PairingError(400, "Invalid candidate batch size.");
      const clean: (RTCIceCandidateInit | null)[] = batch.map((candidate) => {
        if (candidate === null) return null;
        if (
          !candidate ||
          typeof candidate.candidate !== "string" ||
          candidate.candidate.length > 2048 ||
          (candidate.sdpMid !== null &&
            candidate.sdpMid !== undefined &&
            (typeof candidate.sdpMid !== "string" ||
              candidate.sdpMid.length > 64)) ||
          (candidate.sdpMLineIndex !== null &&
            candidate.sdpMLineIndex !== undefined &&
            (!Number.isInteger(candidate.sdpMLineIndex) ||
              candidate.sdpMLineIndex < 0 ||
              candidate.sdpMLineIndex > 32)) ||
          (candidate.usernameFragment !== null &&
            candidate.usernameFragment !== undefined &&
            (typeof candidate.usernameFragment !== "string" ||
              candidate.usernameFragment.length > 256))
        )
          throw new PairingError(400, "Invalid ICE candidate.");
        return {
          candidate: candidate.candidate,
          sdpMid: candidate.sdpMid,
          sdpMLineIndex: candidate.sdpMLineIndex,
          usernameFragment: candidate.usernameFragment,
        };
      });
      target.push(...clean);
      return;
    }
    if (action === "offer" && host) {
      room.offer = parseDescription(JSON.stringify(body.description), "offer");
      return;
    }
    if (
      action === "answer" &&
      !host &&
      room.approved &&
      room.offer &&
      !room.answer
    ) {
      room.answer = parseDescription(
        JSON.stringify(body.description),
        "answer",
      );
      return;
    }
    throw new PairingError(403, "This pairing action is not allowed.");
  }
}
