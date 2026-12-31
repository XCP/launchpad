/**
 * Posting to the shared room from another of our sites.
 *
 * Reading needs nothing: the room's socket is public and read-only. Writing
 * needs a verified wallet, and a cookie for xcp.fun does not travel to another
 * site, so a page there trades the wallet's signed proof for a token it sends
 * itself. The proof names the site it was signed for, and only the sites listed
 * in CHAT_REMOTE_ORIGINS are taken, so no other page can post as someone.
 *
 * The token is good for chat from that one site and nothing else: it is signed
 * under its own label, so it is never a session here and a session is never one
 * of these. Everything after it is the same as a post from xcp.fun: the same
 * names, limits, holder rule and bans. Moderation stays on xcp.fun.
 */
import { isChatRequestId, normalizeChatText, type ChatPost, type ChatPostResult, type ChatSettings } from "@launchpad/chat";
import { verifySignIn, type ConnectionProof } from "@xcp/wallet-sdk";
import { boundedJson } from "@/lib/bounded-body";
import { chatClientIp, chatIdentity, chatIpHash } from "@/lib/chat-identity";

const TOKEN_LABEL = "chat-remote/v1\0";
const TOKEN_TTL_SECONDS = 7 * 24 * 60 * 60;
/** Room for a signed proof; a post is far smaller. */
const MAX_BODY_BYTES = 16 * 1024;

export interface RemoteChatEnv {
  CHAT_ROOM?: {
    idFromName(name: string): unknown;
    get(id: unknown): { publish(post: ChatPost): Promise<ChatPostResult>; getSettings(): Promise<ChatSettings> };
  };
  CHAT_HANDLE_SECRET?: string;
  SESSION_SECRET?: string;
  /** Comma-separated exact origins. Unset, nobody posts from elsewhere. */
  CHAT_REMOTE_ORIGINS?: string;
}

const encoder = new TextEncoder();
const key = (secret: string) => crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (text: string) => Uint8Array.from(atob(text.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

export async function issueChatToken(address: string, origin: string, secret: string, now = Date.now()): Promise<string> {
  const payload = b64url(encoder.encode(JSON.stringify({ a: address, o: origin, e: Math.floor(now / 1000) + TOKEN_TTL_SECONDS })));
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", await key(secret), encoder.encode(TOKEN_LABEL + payload)));
  return `${payload}.${b64url(signature)}`;
}

/** The wallet a token speaks for, or null for one that is forged, expired or from another site. */
export async function readChatToken(token: unknown, origin: string, secret: string, now = Date.now()): Promise<string | null> {
  if (typeof token !== "string" || token.length > 1024 || !/^[\w-]+\.[\w-]+$/.test(token)) return null;
  const [payload, signature] = token.split(".");
  try {
    if (!await crypto.subtle.verify("HMAC", await key(secret), unb64url(signature), encoder.encode(TOKEN_LABEL + payload))) return null;
    const { a, o, e } = JSON.parse(new TextDecoder().decode(unb64url(payload))) as Record<string, unknown>;
    return typeof a === "string" && a !== "" && o === origin && typeof e === "number" && e > Math.floor(now / 1000) ? a : null;
  } catch {
    return null;
  }
}

/** The origin when it is one of ours, exactly as listed. */
function allowed(request: Request, env: RemoteChatEnv): string | null {
  const origin = request.headers.get("origin");
  return origin && (env.CHAT_REMOTE_ORIGINS ?? "").split(",").some((o) => o.trim() === origin) ? origin : null;
}

export async function handleRemoteChat(request: Request, env: RemoteChatEnv, holdsMinimum: (address: string) => Promise<boolean>): Promise<Response> {
  const origin = allowed(request, env);
  if (!origin) return new Response(null, { status: 403, headers: { vary: "Origin" } });
  const headers: Record<string, string> = { "access-control-allow-origin": origin, vary: "Origin", "cache-control": "private, no-store" };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: {
    ...headers, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "86400",
  } });
  const reply = (body: unknown, status: number, retryAfter?: number) => Response.json(body, { status, headers: retryAfter ? { ...headers, "retry-after": String(retryAfter) } : headers });

  const { CHAT_ROOM, CHAT_HANDLE_SECRET: handles, SESSION_SECRET: sessions } = env;
  if (!CHAT_ROOM || !handles || !sessions) return reply({ error: "unavailable" }, 503);
  let body: Record<string, unknown>;
  try {
    const value = await boundedJson(request, MAX_BODY_BYTES);
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid body");
    body = value as Record<string, unknown>;
  } catch {
    return reply({ error: "invalid_message" }, 400);
  }

  try {
    if (body.proof !== undefined) {
      const proof = body.proof as ConnectionProof | null;
      if (typeof proof?.address !== "string" || typeof proof.message !== "string" || typeof proof.signature !== "string") return reply({ error: "unauthorized" }, 401);
      // Checks the site it was signed for, its age, the address and the signature.
      if (!(await verifySignIn(proof, origin, proof.address)).valid) return reply({ error: "unauthorized" }, 401);
      return reply({ address: proof.address, token: await issueChatToken(proof.address, origin, sessions), ...await chatIdentity(proof.address, handles) }, 200);
    }

    const address = await readChatToken(body.token, origin, sessions);
    if (!address) return reply({ error: "unauthorized" }, 401);
    // A message written as one wallet never posts as another after a switch.
    if (body.address !== address) return reply({ error: "session_mismatch" }, 409);
    const text = normalizeChatText(body.text);
    if (text === null || !isChatRequestId(body.requestId)) return reply({ error: "invalid_message" }, 400);
    const room = CHAT_ROOM.get(CHAT_ROOM.idFromName("global"));
    if ((await room.getSettings()).holderOnly && !await holdsMinimum(address)) return reply({ error: "insufficient_xcp" }, 403);
    const ip = chatClientIp(request);
    const result = await room.publish({
      requestId: body.requestId, ...await chatIdentity(address, handles), text,
      ...(ip ? { ipHash: await chatIpHash(ip, handles) } : {}),
    });
    if (result.ok) return reply(result, 200);
    const status = result.error === "rate_limited" || result.error === "duplicate_message" ? 429 : result.error === "invalid_message" ? 400 : 403;
    return reply({ error: result.error, ...(result.retryAfter ? { retryAfter: result.retryAfter } : {}) }, status, result.retryAfter);
  } catch {
    return reply({ error: "unavailable" }, 503);
  }
}
