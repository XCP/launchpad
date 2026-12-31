import { beforeEach, describe, expect, it, vi } from "vitest";
import { p2pkh, WIF, NETWORK } from "@scure/btc-signer";
import { createSignInMessage, legacyMessageHash } from "@xcp/wallet-sdk";
import { secp256k1 } from "@noble/curves/secp256k1";
import { handleRemoteChat, issueChatToken, readChatToken, type RemoteChatEnv } from "@/lib/chat-remote";
import { chatIdentity } from "@/lib/chat-identity";
import { issueSession } from "@/lib/session";

const SITE = "https://xcpdex.com";
const sessions = "session-test-secret-0123456789abcdef";
const handles = "chat-test-secret-0123456789abcdef0123456789";
vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: vi.fn(async () => ({ env: { SESSION_SECRET: sessions } })) }));

// A throwaway key, for a wallet that signs the way older ones do.
const secretKey = new Uint8Array(32).fill(7);
const address = p2pkh(secp256k1.getPublicKey(secretKey, true), NETWORK).address!;
function proof(origin = SITE, issued = Math.floor(Date.now() / 1000), as = address) {
  const message = createSignInMessage({ origin, nonce: "abcdef0123456789", issued });
  const signature = secp256k1.sign(legacyMessageHash(message), secretKey, { prehash: false });
  const bytes = new Uint8Array(65);
  bytes[0] = 31 + signature.recovery;
  bytes.set(signature.toCompactRawBytes(), 1);
  return { address: as, message, signature: btoa(String.fromCharCode(...bytes)), verification: { method: "BIP-137", format: "legacy_recoverable" } };
}

const publish = vi.fn();
const getSettings = vi.fn();
const holds = vi.fn();
const env = { CHAT_ROOM: { idFromName: () => "global", get: () => ({ publish, getSettings }) }, CHAT_HANDLE_SECRET: handles, SESSION_SECRET: sessions, CHAT_REMOTE_ORIGINS: `${SITE}, https://www.xcpdex.com` } as unknown as RemoteChatEnv;
const send = (body: unknown, origin: string | null = SITE, to = env, method = "POST") => handleRemoteChat(new Request("https://xcp.fun/api/chat/remote", {
  method, headers: { "content-type": "application/json", "cf-connecting-ip": "203.0.113.9", ...(origin ? { origin } : {}) }, body: method === "POST" ? JSON.stringify(body) : undefined,
}), to, holds);
const post = (over: Record<string, unknown>) => ({ address, text: "gm", requestId: "request-123", ...over });

beforeEach(() => {
  vi.clearAllMocks();
  getSettings.mockResolvedValue({ holderOnly: false });
  holds.mockResolvedValue(true);
  publish.mockImplementation(async (p) => ({ ok: true, message: { id: "message-1", authorId: p.authorId, handle: p.handle, text: p.text, createdAt: 1 } }));
});

describe("chat from another of our sites", () => {
  it("trades a proof for a token and posts with it, under the name xcp.fun gives that wallet", async () => {
    const signedIn = await send({ proof: proof() });
    expect(signedIn.status).toBe(200);
    const { token, handle } = await signedIn.json() as { token: string; handle: string };
    const identity = await chatIdentity(address, handles);
    expect(handle).toBe(identity.handle);
    const sent = await send(post({ token }));
    expect(sent.status).toBe(200);
    expect(sent.headers.get("access-control-allow-origin")).toBe(SITE);
    expect(publish).toHaveBeenCalledOnce();
    expect(publish.mock.calls[0][0]).toMatchObject({ ...identity, text: "gm", requestId: "request-123" });
    expect(JSON.stringify(publish.mock.calls[0][0])).not.toMatch(new RegExp(`${address}|203\\.0\\.113\\.9`));
  });

  it("refuses sites that are not listed, and everyone when none are", async () => {
    for (const origin of ["https://evil.example", "http://xcpdex.com", "https://xcpdex.com.evil.example", "null", null]) {
      const response = await send({ proof: proof() }, origin);
      expect(response.status).toBe(403);
      expect(response.headers.get("access-control-allow-origin")).toBeNull();
    }
    expect((await send({ proof: proof() }, SITE, { ...env, CHAT_REMOTE_ORIGINS: undefined })).status).toBe(403);
    expect((await send(null, "https://evil.example", env, "OPTIONS")).status).toBe(403);
    expect((await send(null, SITE, env, "OPTIONS")).status).toBe(204);
  });

  it("refuses a proof for another site, an old one, another wallet's, and an altered one", async () => {
    const other = proof();
    for (const bad of [
      proof("https://evil.example"), proof("https://www.xcpdex.com"), proof(SITE, Math.floor(Date.now() / 1000) - 3600),
      proof(SITE, undefined, "1BoatSLRHtKNngkdXEeobR76b53LETtpyT"), { ...other, message: other.message.replace("abcdef", "fedcba") }, {}, null,
    ]) expect((await send({ proof: bad })).status).toBe(401);
  });

  it("takes only a current token made for this site, never a session", async () => {
    const good = await issueChatToken(address, SITE, sessions);
    expect(await readChatToken(good, SITE, sessions)).toBe(address);
    const bad = [
      await issueChatToken(address, "https://www.xcpdex.com", sessions), await issueChatToken(address, SITE, "another-secret"),
      await issueChatToken(address, SITE, sessions, Date.now() - 8 * 86_400_000), await issueSession(address), `${good}x`, "", null, undefined,
    ];
    for (const token of bad) expect((await send(post({ token }))).status).toBe(401);
    expect(publish).not.toHaveBeenCalled();
  });

  it("keeps the room's own rules", async () => {
    const token = await issueChatToken(address, SITE, sessions);
    expect((await send(post({ token, address: "1Other" }))).status).toBe(409);
    expect((await send(post({ token, text: "x".repeat(281) }))).status).toBe(400);
    expect((await send(post({ token, text: "x".repeat(20_000) }))).status).toBe(400);
    getSettings.mockResolvedValue({ holderOnly: true }); holds.mockResolvedValue(false);
    expect((await send(post({ token }))).status).toBe(403);
    expect(publish).not.toHaveBeenCalled();
    holds.mockRejectedValue(new Error("down"));
    expect((await send(post({ token }))).status).toBe(503);
    getSettings.mockResolvedValue({ holderOnly: false });
    publish.mockResolvedValue({ ok: false, error: "banned" });
    expect((await send(post({ token }))).status).toBe(403);
    publish.mockResolvedValue({ ok: false, error: "rate_limited", retryAfter: 3 });
    const slow = await send(post({ token }));
    expect([slow.status, slow.headers.get("retry-after")]).toEqual([429, "3"]);
  });
});
