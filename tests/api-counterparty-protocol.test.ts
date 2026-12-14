import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(
      public ctx: unknown,
      public env: unknown,
    ) {}
  },
}));

const NOW = Date.parse("2026-12-14T04:00:00Z");
const NOW_SEC = Math.floor(NOW / 1000);

beforeEach(() => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Counterparty Core v11.6.0 protocol-compatibility handling", () => {
  it("throws CounterpartyProtocolError on 503 incompatible, cancels body, and updates snapshot", async () => {
    const cancel = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(new ReadableStream({ cancel }), {
          status: 503,
          headers: {
            "X-COUNTERPARTY-PROTOCOL-STATUS": "incompatible",
            "X-COUNTERPARTY-REQUIRED-VERSION": "11.7.0",
          },
        }),
      ),
    );

    const api = await import("#api/integrations/counterparty");
    expect(api.getUpstreamProtocolStatus()).toBeNull();

    let caught: unknown;
    try {
      await api.fetchNodeStatus();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(api.CounterpartyProtocolError);
    expect(caught).toBeInstanceOf(api.CounterpartyHttpError);
    expect(caught).toMatchObject({
      name: "CounterpartyProtocolError",
      status: 503,
      protocolStatus: "incompatible",
      requiredVersion: "11.7.0",
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(api.getUpstreamProtocolStatus()).toEqual({
      status: "incompatible",
      required_version: "11.7.0",
      observed_at: NOW_SEC,
    });
    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith({
      event: "counterparty_protocol_status",
      status: "incompatible",
      required_version: "11.7.0",
      http_status: 503,
      path: "/",
    });
  });

  it("throws CounterpartyProtocolError on 503 unknown and updates snapshot", async () => {
    const cancel = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(new ReadableStream({ cancel }), {
          status: 503,
          headers: {
            "X-COUNTERPARTY-PROTOCOL-STATUS": "unknown",
          },
        }),
      ),
    );

    const api = await import("#api/integrations/counterparty");

    let caught: unknown;
    try {
      await api.fetchNodeStatus();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(api.CounterpartyProtocolError);
    expect(caught).toMatchObject({
      name: "CounterpartyProtocolError",
      status: 503,
      protocolStatus: "unknown",
      requiredVersion: null,
    });
    expect(cancel).toHaveBeenCalledOnce();
    expect(api.getUpstreamProtocolStatus()).toEqual({
      status: "unknown",
      required_version: null,
      observed_at: NOW_SEC,
    });
    expect(warn).toHaveBeenCalledOnce();
  });

  it("succeeds on 200 upgrade_pending, records snapshot, and warns once per state transition", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json(
          { result: { counterparty_height: 970_000, version: "11.6.0" } },
          {
            headers: {
              "X-COUNTERPARTY-PROTOCOL-STATUS": "upgrade_pending",
              "X-COUNTERPARTY-REQUIRED-VERSION": "11.7.0",
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          { result: { counterparty_height: 970_001, version: "11.6.0" } },
          {
            headers: {
              "X-COUNTERPARTY-PROTOCOL-STATUS": "upgrade_pending",
              "X-COUNTERPARTY-REQUIRED-VERSION": "11.7.0",
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          { result: { counterparty_height: 970_002, version: "11.7.0" } },
          {
            headers: {
              "X-COUNTERPARTY-PROTOCOL-STATUS": "compatible",
            },
          },
        ),
      )
      .mockResolvedValueOnce(
        Response.json(
          { result: { counterparty_height: 970_003, version: "11.7.0" } },
          {
            headers: {
              "X-COUNTERPARTY-PROTOCOL-STATUS": "stale",
            },
          },
        ),
      );
    vi.stubGlobal("fetch", fetch);

    const api = await import("#api/integrations/counterparty");

    await expect(api.fetchNodeStatus()).resolves.toEqual({ height: 970_000, version: "11.6.0" });
    expect(api.getUpstreamProtocolStatus()).toEqual({
      status: "upgrade_pending",
      required_version: "11.7.0",
      observed_at: NOW_SEC,
    });
    expect(warn).toHaveBeenCalledTimes(1);

    // Repeated identical non-compatible state refreshes observed_at without warning again.
    vi.setSystemTime(NOW + 10_000);
    await expect(api.fetchNodeStatus()).resolves.toEqual({ height: 970_001, version: "11.6.0" });
    expect(api.getUpstreamProtocolStatus()).toEqual({
      status: "upgrade_pending",
      required_version: "11.7.0",
      observed_at: NOW_SEC + 10,
    });
    expect(warn).toHaveBeenCalledTimes(1);

    // Transition back to compatible is silent.
    vi.setSystemTime(NOW + 20_000);
    await expect(api.fetchNodeStatus()).resolves.toEqual({ height: 970_002, version: "11.7.0" });
    expect(api.getUpstreamProtocolStatus()).toEqual({
      status: "compatible",
      required_version: null,
      observed_at: NOW_SEC + 20,
    });
    expect(warn).toHaveBeenCalledTimes(1);

    // New transition to stale warns once.
    vi.setSystemTime(NOW + 30_000);
    await expect(api.fetchNodeStatus()).resolves.toEqual({ height: 970_003, version: "11.7.0" });
    expect(api.getUpstreamProtocolStatus()).toEqual({
      status: "stale",
      required_version: null,
      observed_at: NOW_SEC + 30,
    });
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenLastCalledWith({
      event: "counterparty_protocol_status",
      status: "stale",
      required_version: null,
      http_status: 200,
      path: "/",
    });
  });

  it("throws ordinary CounterpartyHttpError on plain 503 without protocol-blocking header", async () => {
    const cancel = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(new Response(new ReadableStream({ cancel }), { status: 503 })),
    );

    const api = await import("#api/integrations/counterparty");

    let caught: unknown;
    try {
      await api.fetchNodeStatus();
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(api.CounterpartyHttpError);
    expect(caught).not.toBeInstanceOf(api.CounterpartyProtocolError);
    expect(caught).toMatchObject({ name: "CounterpartyHttpError", status: 503 });
    expect(cancel).toHaveBeenCalledOnce();
    expect(api.getUpstreamProtocolStatus()).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it("parses protocol headers and fails fast on 503 incompatible in getPublicRead()", async () => {
    const cancel = vi.fn();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        if (input.includes("/mempool/events/DISPENSE")) {
          return new Response(new ReadableStream({ cancel }), {
            status: 503,
            headers: {
              "X-COUNTERPARTY-PROTOCOL-STATUS": "incompatible",
              "X-COUNTERPARTY-REQUIRED-VERSION": "11.8.0",
            },
          });
        }
        return Response.json(
          { result: [] },
          {
            headers: {
              "X-COUNTERPARTY-PROTOCOL-STATUS": "bypassed",
            },
          },
        );
      }),
    );

    const api = await import("#api/integrations/counterparty");
    const snapshot = await api.fetchMempoolFeedsForRoute();

    expect(snapshot.dispensesOk).toBe(false);
    expect(snapshot.allOk).toBe(false);
    expect(cancel).toHaveBeenCalledOnce();
    expect(api.getUpstreamProtocolStatus()).toEqual({
      status: "incompatible",
      required_version: "11.8.0",
      observed_at: NOW_SEC,
    });
    expect(warn).toHaveBeenCalled();
  });

  it("exposes upstream_protocol on /health without caching", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        Response.json(
          { result: { counterparty_height: 970_100, version: "11.6.0" } },
          {
            headers: {
              "X-COUNTERPARTY-PROTOCOL-STATUS": "upgrade_pending",
              "X-COUNTERPARTY-REQUIRED-VERSION": "11.7.0",
            },
          },
        ),
      ),
    );

    const worker = (await import("#api/index")).default;
    const api = await import("#api/integrations/counterparty");
    const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext;

    const initial = await worker.fetch(new Request("https://api.xcp.fun/health"), {} as never, ctx);
    expect(initial.status).toBe(200);
    expect(initial.headers.get("cache-control")).toBe("no-store");
    expect(await initial.json()).toEqual({ status: "ok", upstream_protocol: null });

    await api.fetchNodeStatus();

    const updated = await worker.fetch(new Request("https://api.xcp.fun/health"), {} as never, ctx);
    expect(updated.status).toBe(200);
    expect(updated.headers.get("cache-control")).toBe("no-store");
    expect(await updated.json()).toEqual({
      status: "ok",
      upstream_protocol: {
        status: "upgrade_pending",
        required_version: "11.7.0",
        observed_at: NOW_SEC,
      },
    });
  });
});
