import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wrapWorkerHandler } from "../apps/web/worker-edge-guard.mjs";
import { GET as cpGet } from "@/app/api/cp/[...path]/route";

const { getMetadataRuntimeMock, getMetadataEdgeCacheMock } = vi.hoisted(() => ({
  getMetadataRuntimeMock: vi.fn(),
  getMetadataEdgeCacheMock: vi.fn(),
}));

vi.mock("@/lib/metadata", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/metadata")>();
  return {
    ...actual,
    getMetadataRuntime: getMetadataRuntimeMock,
    getMetadataEdgeCache: getMetadataEdgeCacheMock,
  };
});

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("arch audit: /j/[file] bounded TTL and ETag", () => {
  it("bounds s-maxage to 300s, sets etag/nosniff, and answers 304 on matching If-None-Match", async () => {
    const cacheMap = new Map<string, { status: number; headers: [string, string][]; body: string }>();
    const cache = {
      match: vi.fn(async (req: Request) => {
        const hit = cacheMap.get(req.url);
        return hit ? new Response(hit.body, { status: hit.status, headers: hit.headers }) : undefined;
      }),
      put: vi.fn(async (req: Request, res: Response) => {
        cacheMap.set(req.url, {
          status: res.status,
          headers: [...res.headers.entries()],
          body: await res.text(),
        });
      }),
      delete: vi.fn(async () => true),
    } as unknown as Cache;
    getMetadataEdgeCacheMock.mockReturnValue(cache);

    const pending: Promise<unknown>[] = [];
    const bucket = {
      get: vi.fn(async () => ({
        etag: "etag-v1",
        body: new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('{"asset":"PEPE"}'));
            c.close();
          },
        }),
      })),
    };
    getMetadataRuntimeMock.mockResolvedValue({
      bucket,
      ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p) },
    });

    const { GET } = await import("@/app/j/[file]/route");
    const first = await GET(new Request("https://xcp.fun/j/PEPE.json"), {
      params: Promise.resolve({ file: "PEPE.json" }),
    });
    const firstBody = await first.text();
    await Promise.all(pending);

    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("public, max-age=60, s-maxage=300");
    expect(first.headers.get("etag")).toBe('"etag-v1"');
    expect(first.headers.get("x-content-type-options")).toBe("nosniff");
    expect(firstBody).toBe('{"asset":"PEPE"}');

    // Conditional request against cached copy returns 304 without touching R2.
    const notMod = await GET(
      new Request("https://xcp.fun/j/PEPE.json", { headers: { "if-none-match": '"etag-v1"' } }),
      { params: Promise.resolve({ file: "PEPE.json" }) },
    );
    expect(notMod.status).toBe(304);
    expect(bucket.get).toHaveBeenCalledTimes(1);
  });
});

describe("arch audit: /icon/[asset] stale _art-location self-heal", () => {
  it("forgets stale _art-location and retries once from R2 on 404 from versioned image-source", async () => {
    const cacheMap = new Map<string, Response>();
    // Seed a stale cross-colo _art-location pointing at old-etag.
    const staleKey = "https://launchpad.me-bbe.workers.dev/_art-location/PEPE";
    cacheMap.set(
      staleKey,
      new Response(null, {
        headers: {
          "x-metadata-art-kind": "original",
          "x-metadata-art-etag": "old-etag",
        },
      }),
    );
    const cache = {
      match: vi.fn(async (req: Request) => cacheMap.get(req.url)?.clone()),
      put: vi.fn(async (req: Request, res: Response) => {
        cacheMap.set(req.url, res.clone());
      }),
      delete: vi.fn(async (req: Request) => cacheMap.delete(req.url)),
    } as unknown as Cache;
    getMetadataEdgeCacheMock.mockReturnValue(cache);

    const pending: Promise<unknown>[] = [];
    const bucket = {
      head: vi.fn(async (key: string) =>
        key === "i/PEPE" ? { etag: "new-etag" } : null,
      ),
    };
    getMetadataRuntimeMock.mockResolvedValue({
      bucket,
      ctx: { waitUntil: (p: Promise<unknown>) => pending.push(p) },
    });

    const fetchMock = vi.fn(async (input: string) => {
      if (input.includes("/old-etag")) return new Response("Not found", { status: 404 });
      if (input.includes("/new-etag")) {
        return new Response("png-bytes", {
          status: 200,
          headers: { "content-type": "image/png" },
        });
      }
      return new Response("Unexpected", { status: 500 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { GET } = await import("@/app/icon/[asset]/route");
    const res = await GET(new Request("https://xcp.fun/icon/PEPE"), {
      params: Promise.resolve({ asset: "PEPE" }),
    });
    await Promise.all(pending);

    expect(res.status).toBe(200);
    expect(await res.text()).toBe("png-bytes");
    expect(cache.delete).toHaveBeenCalledTimes(1);
    expect(bucket.head).toHaveBeenCalledWith("i/PEPE");
  });
});

describe("arch audit: worker-edge-guard canonical caching for read-only /api/* routes", () => {
  it("canonically caches /api/btc-history, /api/xcp-history, and /api/xcp-dispensers and skips no-store", async () => {
    const store = new Map<string, { status: number; headers: [string, string][]; body: string }>();
    vi.stubGlobal("caches", {
      default: {
        match: async (req: Request) => {
          const hit = store.get(req.url);
          return hit ? new Response(hit.body, { status: hit.status, headers: hit.headers }) : undefined;
        },
        put: async (req: Request, res: Response) => {
          store.set(req.url, {
            status: res.status,
            headers: [...res.headers.entries()],
            body: await res.text(),
          });
        },
      },
    });

    const innerFetch = vi.fn(async (req: Request) => {
      if (req.url.includes("xcp-dispensers")) {
        return Response.json(
          { dispensers: [] },
          { headers: { "cache-control": "public, max-age=0, s-maxage=60" } },
        );
      }
      return Response.json(
        { url: req.url },
        { headers: { "cache-control": "public, max-age=60, s-maxage=300" } },
      );
    });
    const wrapped = wrapWorkerHandler({ fetch: innerFetch });
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) };

    // btc-history canonicalizes invalid/extra query params to days=30.
    const b1 = await wrapped.fetch(new Request("https://xcp.fun/api/btc-history?days=999&utm=1"), {}, ctx);
    await Promise.all(pending.splice(0));
    const b2 = await wrapped.fetch(new Request("https://xcp.fun/api/btc-history?days=30&foo=bar"), {}, ctx);
    expect(await b1.json()).toEqual({ url: "https://xcp.fun/api/btc-history?days=30" });
    expect(await b2.json()).toEqual({ url: "https://xcp.fun/api/btc-history?days=30" });

    // xcp-history clamps days and drops unknown params.
    const x1 = await wrapped.fetch(new Request("https://xcp.fun/api/xcp-history?days=900&noise=1"), {}, ctx);
    await Promise.all(pending.splice(0));
    const x2 = await wrapped.fetch(new Request("https://xcp.fun/api/xcp-history?days=400"), {}, ctx);
    expect(await x1.json()).toEqual({ url: "https://xcp.fun/api/xcp-history?days=400" });
    expect(await x2.json()).toEqual({ url: "https://xcp.fun/api/xcp-history?days=400" });

    // xcp-dispensers caches even with max-age=0, s-maxage=60.
    await wrapped.fetch(new Request("https://xcp.fun/api/xcp-dispensers?fuzz=1"), {}, ctx);
    await Promise.all(pending.splice(0));
    await wrapped.fetch(new Request("https://xcp.fun/api/xcp-dispensers?fuzz=2"), {}, ctx);

    expect(innerFetch).toHaveBeenCalledTimes(3);
  });
});

describe("arch audit: /api/cp/[...path] hardening", () => {
  const ctx = (...path: string[]) => ({ params: Promise.resolve({ path }) });

  it("blocks admin endpoints, GET broadcasts, and cross-origin requests while preserving SDK compose GETs", async () => {
    const fetchMock = vi.fn(async () => Response.json({ result: { rawtransaction: "01" } }));
    vi.stubGlobal("fetch", fetchMock);

    // Cross-origin rejected with 403.
    const cors = await cpGet(
      new Request("https://xcp.fun/api/cp/v2/blocks/last", {
        headers: { origin: "https://evil.example" },
      }),
      ctx("v2", "blocks", "last"),
    );
    expect(cors.status).toBe(403);

    // Disallowed namespace /v2/admin/reparse rejected with 404.
    const admin = await cpGet(
      new Request("https://xcp.fun/api/cp/v2/admin/reparse"),
      ctx("v2", "admin", "reparse"),
    );
    expect(admin.status).toBe(404);

    // GET broadcast /v2/bitcoin/transactions?signedhex=... rejected with 404.
    const broadcast = await cpGet(
      new Request("https://xcp.fun/api/cp/v2/bitcoin/transactions?signedhex=0100"),
      ctx("v2", "bitcoin", "transactions"),
    );
    expect(broadcast.status).toBe(404);
    expect(fetchMock).not.toHaveBeenCalled();

    // SDK compose fallback GET is admitted.
    const compose = await cpGet(
      new Request("https://xcp.fun/api/cp/v2/addresses/1Alice/compose/dispense?quantity=546"),
      ctx("v2", "addresses", "1Alice", "compose", "dispense"),
    );
    expect(compose.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Single bitcoin transaction read with 64-hex txid is admitted.
    const txHash = "a".repeat(64);
    const tx = await cpGet(
      new Request(`https://xcp.fun/api/cp/v2/bitcoin/transactions/${txHash}`),
      ctx("v2", "bitcoin", "transactions", txHash),
    );
    expect(tx.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe("arch audit: fetchPendingXcpDispenses 60s ISR floor", () => {
  it("uses 60s revalidate instead of 10s so ISR pages do not collapse to 10s", async () => {
    const fetchMock = vi.fn(async () => Response.json({ result: [] }));
    vi.stubGlobal("fetch", fetchMock);
    const { fetchPendingXcpDispenses } = await import("@/lib/api/counterparty");
    await fetchPendingXcpDispenses();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]?.[1] as { next?: { revalidate?: number } } | undefined;
    expect(init?.next?.revalidate).toBe(60);
  });
});
