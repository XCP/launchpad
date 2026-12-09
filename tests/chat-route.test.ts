import { beforeEach, describe, expect, it, vi } from "vitest";
import { getCloudflareContext } from "@opennextjs/cloudflare";
import { GET, POST } from "@/app/api/chat/route";
import { chatIdentity, chatIpHash } from "@/lib/chat-identity";
import { holdsChatMinimum } from "@/lib/chat-eligibility";
import { issueSession, SESSION_COOKIE } from "@/lib/session";

vi.mock("@opennextjs/cloudflare", () => ({ getCloudflareContext: vi.fn() }));
vi.mock("@/lib/chat-eligibility", () => ({ holdsChatMinimum: vi.fn() }));

const address = "bc1qtest-wallet-address";
const secret = "chat-test-secret-0123456789abcdef0123456789";
const publish = vi.fn();
const getSettings = vi.fn();
const env = {
  SESSION_SECRET: "session-test-secret-0123456789abcdef",
  CHAT_HANDLE_SECRET: secret,
  CHAT_ROOM: { idFromName: vi.fn(() => "global"), get: vi.fn(() => ({ publish, getSettings })) },
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(getCloudflareContext).mockResolvedValue({ env } as unknown as Awaited<ReturnType<typeof getCloudflareContext>>);
  vi.mocked(holdsChatMinimum).mockResolvedValue(true);
  getSettings.mockResolvedValue({ holderOnly: false });
  publish.mockImplementation(async (post) => ({
    ok: true,
    message: { id: "message-1", authorId: post.authorId, handle: post.handle, text: post.text, createdAt: Date.now() },
  }));
});

async function request(body: unknown = { address, text: "hello", requestId: "request-123" }, options: { origin?: string; token?: string; raw?: string; contentType?: string; ip?: string } = {}) {
  const token = options.token ?? await issueSession(address);
  return new Request("https://xcp.fun/api/chat", {
    method: "POST",
    headers: {
      origin: options.origin ?? "https://xcp.fun",
      "content-type": options.contentType ?? "application/json",
      cookie: `${SESSION_COOKIE}=${token}`,
      ...(options.ip ? { "cf-connecting-ip": options.ip } : {}),
    },
    body: options.raw ?? JSON.stringify(body),
  });
}

describe("authenticated chat publishing", () => {
  it("derives the author from the signed cookie, forwards no address or raw IP, and skips balance checks by default", async () => {
    const response = await POST(await request(
      { address, text: "  hello 日本語  ", requestId: "request-123", authorId: "impersonator", handle: "SomeoneElse" },
      { ip: "203.0.113.42" },
    ));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const identity = await chatIdentity(address, secret);
    const ipHash = await chatIpHash("203.0.113.42", secret);
    expect(holdsChatMinimum).not.toHaveBeenCalled();
    expect(publish).toHaveBeenCalledExactlyOnceWith({ ...identity, requestId: "request-123", text: "hello 日本語", ipHash });
    expect(JSON.stringify(publish.mock.calls[0][0])).not.toContain("203.0.113.42");
    expect(JSON.stringify(await response.json())).not.toContain(address);
    expect(env.CHAT_ROOM.idFromName).toHaveBeenCalledWith("global");
  });

  it("refuses forged cookies, absent origin and cross-origin writes", async () => {
    for (const options of [{ token: "forged.cookie" }, { origin: "https://attacker.example" }, { origin: "" }]) {
      expect((await POST(await request(undefined, options))).status).toBe(options.token ? 401 : 403);
    }
    expect(publish).not.toHaveBeenCalled();
  });

  it("refuses a different selected wallet even when the cookie itself is valid", async () => {
    const response = await POST(await request({ address: "wallet-B", text: "my message", requestId: "request-123" }));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({ error: "session_mismatch" });
    expect(publish).not.toHaveBeenCalled();
  });

  it("bounds actual request bytes and validates the message and retry key", async () => {
    for (const body of [null, [], { address, text: " ", requestId: "request-123" }, { address, text: "x".repeat(281), requestId: "request-123" }, { address, text: "hello", requestId: "bad" }]) {
      expect((await POST(await request(body))).status).toBe(400);
    }
    expect((await POST(await request(undefined, { raw: JSON.stringify({ address, text: "x", requestId: "request-123", extra: "🧡".repeat(1100) }) }))).status).toBe(400);
    expect((await POST(await request(undefined, { raw: "{broken" }))).status).toBe(400);
    expect((await POST(await request(undefined, { contentType: "text/plain" }))).status).toBe(415);
    expect(publish).not.toHaveBeenCalled();
  });

  it("counts astral characters as codepoints and preserves message content", async () => {
    const text = "🐸".repeat(280);
    expect((await POST(await request({ address, text, requestId: "request-123" }))).status).toBe(200);
    expect(publish.mock.calls[0][0].text).toBe(text);
  });

  it("returns authoritative cooldowns, duplicate rejections, and refuses unavailable posting", async () => {
    publish.mockResolvedValueOnce({ ok: false, error: "rate_limited", retryAfter: 3 });
    const limited = await POST(await request());
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("3");
    expect(await limited.json()).toEqual({ error: "rate_limited", retryAfter: 3 });
    publish.mockResolvedValueOnce({ ok: false, error: "duplicate_message", retryAfter: 55 });
    const dup = await POST(await request());
    expect(dup.status).toBe(429);
    expect(dup.headers.get("retry-after")).toBe("55");
    expect(await dup.json()).toEqual({ error: "duplicate_message", retryAfter: 55 });
    publish.mockRejectedValueOnce(new Error("internal detail with a wallet address"));
    const failed = await POST(await request());
    expect(failed.status).toBe(503);
    expect(await failed.json()).toEqual({ error: "unavailable" });
  });

  it("refuses a wallet under the 1 XCP minimum only when holder-only mode is on", async () => {
    getSettings.mockResolvedValue({ holderOnly: true });
    vi.mocked(holdsChatMinimum).mockResolvedValueOnce(false);
    const response = await POST(await request());
    expect(response.status).toBe(403);
    expect(await response.json()).toEqual({ error: "insufficient_xcp" });
    expect(holdsChatMinimum).toHaveBeenCalledWith(address);
    expect(publish).not.toHaveBeenCalled();
  });

  it("answers an unreadable balance as unavailable when holder-only mode is on", async () => {
    getSettings.mockResolvedValue({ holderOnly: true });
    vi.mocked(holdsChatMinimum).mockRejectedValueOnce(new Error("node down"));
    const response = await POST(await request());
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: "unavailable" });
    expect(publish).not.toHaveBeenCalled();
  });

  it("does not hold configured chat admins to the minimum even in holder-only mode", async () => {
    getSettings.mockResolvedValue({ holderOnly: true });
    vi.mocked(getCloudflareContext).mockResolvedValue({ env: { ...env, CHAT_ADMIN_ADDRESSES: address } } as unknown as Awaited<ReturnType<typeof getCloudflareContext>>);
    vi.mocked(holdsChatMinimum).mockResolvedValue(false);
    expect((await POST(await request())).status).toBe(200);
    expect(holdsChatMinimum).not.toHaveBeenCalled();
  });

  it("fails closed when the chat identity secret is absent", async () => {
    const req = await request();
    vi.mocked(getCloudflareContext).mockResolvedValue({ env: { ...env, CHAT_HANDLE_SECRET: undefined } } as unknown as Awaited<ReturnType<typeof getCloudflareContext>>);
    expect((await POST(req)).status).toBe(503);
    expect(publish).not.toHaveBeenCalled();
  });
});

describe("chat pseudonyms", () => {
  it("returns the signed-in browser's handle and skips balance reads when holder-only mode is off", async () => {
    const req = await request();
    const response = await GET(new Request("https://xcp.fun/api/chat", { headers: { cookie: req.headers.get("cookie")! } }));
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ address, ...await chatIdentity(address, secret), isAdmin: false, holderOnly: false, holdsMinimum: true });
    expect(holdsChatMinimum).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect((await GET(new Request("https://xcp.fun/api/chat"))).status).toBe(401);
  });

  it("checks the 1 XCP minimum when holder-only mode is on, returning null when unreadable", async () => {
    getSettings.mockResolvedValue({ holderOnly: true });
    const cookie = (await request()).headers.get("cookie")!;
    const read = async () => await (await GET(new Request("https://xcp.fun/api/chat", { headers: { cookie } }))).json();
    vi.mocked(holdsChatMinimum).mockResolvedValueOnce(false);
    expect(await read()).toMatchObject({ holderOnly: true, holdsMinimum: false });
    vi.mocked(holdsChatMinimum).mockRejectedValueOnce(new Error("node down"));
    expect(await read()).toMatchObject({ holderOnly: true, holdsMinimum: null });
  });

  it("is stable for the same wallet and secret, with separate identities for different wallets or secrets", async () => {
    const first = await chatIdentity(address, secret);
    expect(await chatIdentity(address, secret)).toEqual(first);
    expect(await chatIdentity("wallet-B", secret)).not.toEqual(first);
    expect(await chatIdentity(address, `${secret}-rotated`)).not.toEqual(first);
    expect(first.authorId).toMatch(/^[a-f0-9]{64}$/);
    expect(first.handle).toMatch(/^[A-Za-z]+[A-Z2-7]{4}$/);
    expect(first.handle.length).toBeLessThanOrEqual(10);
    expect(JSON.stringify(first)).not.toContain(address);
    await expect(chatIdentity(address, "short")).rejects.toThrow();
  });
});
