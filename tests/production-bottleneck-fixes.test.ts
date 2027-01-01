import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/fewgoodman-index-recovery.json";
import { apiReplayDb } from "./helpers/api-replay-db";
import { shortCircuitEdgeRequest, wrapWorkerHandler } from "../apps/web/worker-edge-guard.mjs";

vi.mock("#api/integrations/mempool", () => ({
  fetchTxFee: async () => ({ feeSats: 100, weightWu: 400 }),
}));
vi.mock("#api/integrations/price", () => ({
  fetchXcpUsd: async () => null,
  fetchXcpUsdHistory: async () => [],
  historicalXcpUsdAt: () => null,
}));

const NOW = Date.parse("2026-12-07T23:00:00Z");
const metadata = { get: async () => null } as unknown as R2Bucket;

describe("production bottleneck fixes", () => {
  let database: ReturnType<typeof apiReplayDb>;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(NOW);
    database = apiReplayDb();
  });

  afterEach(() => {
    database.raw.close();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("shrinks match page size automatically on Counterparty HTTP 422 response_too_large", async () => {
    const limits: number[] = [];
    const fetchMock = vi.fn(async (input: string) => {
      const url = new URL(input);
      const limit = Number(url.searchParams.get("limit"));
      const cursor = url.searchParams.get("cursor");
      limits.push(limit);
      if (limit > 50) {
        return new Response(
          JSON.stringify({ error: "response_too_large", limit_bytes: 8388608 }),
          { status: 422 },
        );
      }
      if (!cursor) {
        return Response.json({
          result: [
            {
              tx_hash: "a".repeat(64),
              tx_index: 2,
              block_index: 977107,
              source: "alice",
              forward_asset: "XCP",
              forward_quantity: "100",
              backward_asset: "MEMENOME",
              backward_quantity: "200",
              block_time: 1795383874,
            },
          ],
          next_cursor: 10,
        });
      }
      return Response.json({
        result: [
          {
            tx_hash: "b".repeat(64),
            tx_index: 1,
            block_index: 977100,
            source: "bob",
            forward_asset: "MEMENOME",
            forward_quantity: "300",
            backward_asset: "XCP",
            backward_quantity: "150",
            block_time: 1795380000,
          },
        ],
        next_cursor: null,
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { fetchPoolMatches } = await import("#api/integrations/counterparty");
    const rows = await fetchPoolMatches("MEMENOME", 0);
    expect(rows).toHaveLength(2);
    expect(limits).toEqual([500, 125, 31, 31]);
  });

  it("does not starve healthy first-run assets when an earlier asset fails", async () => {
    const fetchMock = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname.includes("/pools/BROKEN/XCP/matches")) {
        return new Response("server error", { status: 500 });
      }
      if (url.pathname.includes("/orders/BROKEN/XCP/matches")) {
        return Response.json({ result: [], next_cursor: null });
      }
      if (url.pathname.includes("/pools/FEWGOODMAN/XCP/matches")) {
        return Response.json({ result: fixture.pool, next_cursor: null });
      }
      if (url.pathname.includes("/orders/FEWGOODMAN/XCP/matches")) {
        return Response.json({ result: fixture.book, next_cursor: null });
      }
      if (url.pathname.includes("/transactions/")) {
        return Response.json({ result: fixture.events });
      }
      return Response.json({ result: [], next_cursor: null });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { syncAssetEvents } = await import("#api/indexer/events");
    const progress = { failed: 0, deferred: 0 };
    const inserted = await syncAssetEvents(
      database.db,
      [
        { asset: "BROKEN", poolRevision: '["1","2"]' },
        { asset: "FEWGOODMAN", poolRevision: '["3","4"]' },
        { asset: "QUEUED", poolRevision: '["5","6"]' },
      ],
      965977,
      progress,
    );

    expect(inserted).toBeGreaterThan(0);
    expect(progress).toEqual({ failed: 1, deferred: 1 });
    expect(
      database.raw.prepare("SELECT value FROM chain_state WHERE key = 'events_hw:FEWGOODMAN'").get(),
    ).toBeTruthy();
    expect(
      database.raw.prepare("SELECT value FROM chain_state WHERE key = 'events_hw:BROKEN'").get(),
    ).toBeUndefined();
    expect(
      database.raw.prepare("SELECT value FROM chain_state WHERE key = 'events_hw:QUEUED'").get(),
    ).toBeUndefined();
  });

  it("does not re-rollback to a stale ledger_recovery height when resuming pending_index_height", async () => {
    const TIP = 979_240;
    const STALE_RECOVERY = 973_416;
    const insertBlock = database.raw.prepare(
      "INSERT INTO indexed_blocks (block_index, block_hash, ledger_hash, messages_hash) VALUES (?, ?, ?, ?)",
    );
    for (let b = TIP - 11; b <= TIP; b++) {
      insertBlock.run(b, `h${b}`, `l${b}`, `m${b}`);
    }
    database.raw.prepare("INSERT INTO chain_state (key, value) VALUES ('ledger_recovery', ?)").run(String(STALE_RECOVERY));
    database.raw.prepare("INSERT INTO chain_state (key, value) VALUES ('pending_index_height', ?)").run(String(TIP));
    database.raw.prepare("INSERT INTO chain_state (key, value) VALUES ('telegram_burn_rescan_from_block', ?)").run(String(TIP - 2));
    database.raw.prepare(
      `INSERT INTO token_burns (key, tx_hash, tx_index, msg_index, block_index, source, destination, asset, quantity)
       VALUES ('burn:recent', ?, 3200000, 0, ?, 'holder', 'burn', 'FEWGOODMAN', '100')`,
    ).run("a".repeat(64), TIP - 5);

    const fetchMock = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/v2/") return Response.json({ result: { counterparty_height: TIP, version: "11.5.0" } });
      if (url.pathname === "/v2/blocks") {
        const limit = Number(url.searchParams.get("limit") ?? 12);
        const cursor = Number(url.searchParams.get("cursor") ?? TIP);
        return Response.json({
          result: Array.from({ length: limit }, (_, i) => {
            const b = cursor - i;
            return { block_index: b, block_hash: `h${b}`, ledger_hash: `l${b}`, messages_hash: `m${b}` };
          }),
          next_cursor: null,
        });
      }
      if (url.pathname === "/v2/fairminters") return Response.json({ result: [], next_cursor: null });
      if (url.pathname === "/v2/pools") return Response.json({ result: [], next_cursor: null });
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const { syncLaunches } = await import("#api/indexer/sync");
    const res = await syncLaunches(database.db, metadata);
    expect(res.partial).toBe(false);
    // Recent burn and recent indexed blocks must survive — we must NOT have rolled back to STALE_RECOVERY.
    expect(database.raw.prepare("SELECT COUNT(*) AS n FROM token_burns").get()).toEqual({ n: 1 });
    expect(
      database.raw.prepare("SELECT value FROM chain_state WHERE key = 'telegram_burn_rescan_from_block'").get(),
    ).toEqual({ value: String(TIP - 2) });
    expect(
      database.raw.prepare("SELECT COUNT(*) AS n FROM indexed_blocks").get(),
    ).toEqual({ n: 12 });
  });

  it("skips no-op launches upserts on quiet ticks", async () => {
    const TIP = 965_980;
    const launch = {
      ...fixture.launch,
      status: "open",
      phase: "minting",
      block_index: 965_923,
      soft_cap_deadline_block: 966_923,
      earned_quantity: "0",
      paid_quantity: "0",
      divisible: true,
      burn_payment: false,
      lock_quantity: true,
      lock_description: true,
    };
    const fetchMock = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === "/v2/") return Response.json({ result: { counterparty_height: TIP, version: "11.4.0" } });
      if (url.pathname === "/v2/blocks") {
        const limit = Number(url.searchParams.get("limit") ?? 12);
        const cursor = Number(url.searchParams.get("cursor") ?? TIP);
        return Response.json({
          result: Array.from({ length: limit }, (_, i) => ({
            block_index: cursor - i,
            block_hash: `a${cursor - i}`,
            ledger_hash: `a${cursor - i}`,
            messages_hash: `m${cursor - i}`,
          })),
          next_cursor: null,
        });
      }
      if (url.pathname === "/v2/fairminters") return Response.json({ result: [launch], next_cursor: null });
      if (url.pathname.endsWith("/fairmints")) return Response.json({ result: [], next_cursor: null });
      if (url.pathname.endsWith("/events/NEW_FAIRMINTER")) {
        return Response.json({ result: [{ block_index: 965_900, params: { soft_cap_deadline_block: 966_923 } }] });
      }
      return Response.json({ result: [], next_cursor: null });
    });
    vi.stubGlobal("fetch", fetchMock);

    const { syncLaunches } = await import("#api/indexer/sync");
    const first = await syncLaunches(database.db, metadata);
    expect(first.written).toBe(1);

    const prepareSpy = vi.spyOn(database.db, "prepare");
    const second = await syncLaunches(database.db, metadata);
    expect(second.written).toBe(0);
    const launchUpsertCalls = prepareSpy.mock.calls.filter(([sql]) =>
      sql.includes("INSERT INTO launches"),
    );
    expect(launchUpsertCalls).toHaveLength(0);
  });

  it("handles deep post-rollback burn rescans above 2,000 destructions and scopes reconciliation", async () => {
    const BURN = "1CounterpartyXXXXXXXXXXXXXXXUWLpVr";
    const writable = new Set(
      database.raw.prepare("PRAGMA table_xinfo(launches)").all().filter((c) => c.hidden === 0).map((c) => c.name),
    );
    const entries = Object.entries(fixture.launch).filter(([k]) => writable.has(k));
    database.raw
      .prepare(`INSERT INTO launches (${entries.map(([k]) => k).join(",")}) VALUES (${entries.map(() => "?").join(",")})`)
      .run(...entries.map(([, v]) => (typeof v === "boolean" ? Number(v) : v) as string | number | null));
    database.raw.prepare("INSERT INTO chain_state VALUES ('burned_supply_from_chain_events_seeded', '1')").run();
    database.raw.prepare("INSERT INTO chain_state VALUES ('telegram_burn_rescan_from_block', '973417')").run();

    const limitsSeen: number[] = [];
    const fetchMock = vi.fn(async (input: string) => {
      const url = new URL(input);
      const limit = Number(url.searchParams.get("limit"));
      const cursor = url.searchParams.get("cursor");
      if (url.pathname === `/v2/addresses/${BURN}/receives`) {
        return Response.json({ result: [], next_cursor: null });
      }
      if (url.pathname === "/v2/events/ASSET_DESTRUCTION") {
        if (limit === 1) {
          return Response.json({
            result: [
              {
                event_index: 30_000,
                event: "ASSET_DESTRUCTION",
                tx_hash: "e".repeat(64),
                block_index: 979_240,
                params: {
                  tx_hash: "e".repeat(64),
                  tx_index: fixture.launch.tx_index + 50,
                  block_index: 979_240,
                  source: "holder",
                  asset: "FEWGOODMAN",
                  quantity: "500",
                  status: "valid",
                  tag: "",
                },
              },
            ],
            next_cursor: 29_999,
          });
        }
        limitsSeen.push(limit);
        const pageNum = cursor ? Number(cursor) : 1;
        // Simulate 25 pages at 1,000 rows/page (well past the old 20-page x 100-row ceiling).
        const block = pageNum < 25 ? 979_240 - pageNum * 100 : 973_400;
        const row = {
          event_index: 30_000 - pageNum,
          event: "ASSET_DESTRUCTION",
          tx_hash: String(pageNum).padStart(64, "e"),
          block_index: block,
          params: {
            tx_hash: String(pageNum).padStart(64, "e"),
            tx_index: fixture.launch.tx_index + 50 + pageNum,
            block_index: block,
            source: "holder",
            asset: pageNum === 1 ? "FEWGOODMAN" : "OTHERASSET",
            quantity: "500",
            status: "valid",
            tag: "",
          },
        };
        return Response.json({
          result: [row],
          next_cursor: pageNum < 25 ? pageNum + 1 : null,
        });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    // Nothing is being announced, and the supply is still counted.
    const { announceLive } = await import("#api/telegram/live");
    const env = { DB: database.db } as unknown as import("#api/env").Env;
    expect(await announceLive(env, 979_240)).toEqual({ announced: 0, queued: 0 });
    expect(limitsSeen).toHaveLength(25);
    expect(limitsSeen.every((l) => l === 1000)).toBe(true);
    expect(database.raw.prepare("SELECT value FROM chain_state WHERE key = 'telegram_burn_rescan_from_block'").get()).toBeUndefined();
    expect(
      database.raw.prepare("SELECT burned_quantity FROM launches WHERE asset = 'FEWGOODMAN'").get(),
    ).toEqual({ burned_quantity: "500" });
  });

  it("computes exact activityTotals with materialized single-pass aggregation", async () => {
    const writable = new Set(
      database.raw.prepare("PRAGMA table_xinfo(launches)").all().filter((c) => c.hidden === 0).map((c) => c.name),
    );
    const insertLaunch = (txHash: string, txIndex: number, asset: string, conforming: number) => {
      const entries = Object.entries({
        ...fixture.launch,
        tx_hash: txHash,
        tx_index: txIndex,
        asset,
        conforming,
      }).filter(([k]) => writable.has(k));
      database.raw
        .prepare(`INSERT INTO launches (${entries.map(([k]) => k).join(",")}) VALUES (${entries.map(() => "?").join(",")})`)
        .run(...entries.map(([, v]) => (typeof v === "boolean" ? Number(v) : v) as string | number | null));
    };

    const { activityTotals } = await import("#api/queries/launches");
    expect(await activityTotals(database.db)).toEqual([
      { mints: 0, minters: 0, paid_xcp: 0, fee_sats: 0, fee_samples: 0, median_fee_sats: 0 },
    ]);

    insertLaunch("1".repeat(64), 100, "CONF", 1);
    insertLaunch("2".repeat(64), 101, "NONCONF", 0);
    const addMint = database.raw.prepare(
      `INSERT INTO launch_mints (tx_hash, launch_tx, block_index, tx_index, source, earn_quantity, paid_quantity, fee_sats)
       VALUES (?, ?, 965970, ?, ?, '100', ?, ?)`,
    );
    addMint.run("a".repeat(64), "1".repeat(64), 1, "alice", "1000", 200);
    addMint.run("b".repeat(64), "1".repeat(64), 2, "alice", "2000", 400);
    addMint.run("c".repeat(64), "1".repeat(64), 3, "bob", "3000", null);
    addMint.run("d".repeat(64), "2".repeat(64), 4, "charlie", "9999", 9999);

    expect(await activityTotals(database.db)).toEqual([
      { mints: 3, minters: 2, paid_xcp: 6000, fee_sats: 600, fee_samples: 2, median_fee_sats: 300 },
    ]);
  });

  it("silently acknowledges stale historical burns and trades without spamming Telegram", async () => {
    const BURN = "1CounterpartyXXXXXXXXXXXXXXXUWLpVr";
    const TIP = 979_240;
    const writable = new Set(
      database.raw.prepare("PRAGMA table_xinfo(launches)").all().filter((c) => c.hidden === 0).map((c) => c.name),
    );
    const entries = Object.entries({ ...fixture.launch, phase: "graduated" }).filter(([k]) => writable.has(k));
    database.raw
      .prepare(`INSERT INTO launches (${entries.map(([k]) => k).join(",")}) VALUES (${entries.map(() => "?").join(",")})`)
      .run(...entries.map(([, v]) => (typeof v === "boolean" ? Number(v) : v) as string | number | null));
    database.raw.prepare("DELETE FROM announcement_work").run();
    database.raw.prepare("UPDATE announce_state SET value = '1' WHERE key = 'live'").run();
    database.raw.prepare("INSERT INTO chain_state VALUES ('burned_supply_from_chain_events_seeded', '1')").run();
    database.raw.prepare("INSERT INTO chain_state VALUES ('telegram_burn_rescan_from_block', '973417')").run();

    // One 30-day-old trade (should be silently acknowledged) and one fresh trade (should be announced).
    const oldTradeTx = "1".repeat(64);
    const newTradeTx = "2".repeat(64);
    const insertEvent = database.raw.prepare(
      `INSERT INTO asset_events
         (id, event, address, asset, block_index, token_delta, xcp_delta, kind, tx_hash, tx_index, event_index, primary_actor)
       VALUES (?, ?, 'trader', 'FEWGOODMAN', ?, '500000000000000', '-100000000', 'buy', ?, ?, 1, 1)`,
    );
    insertEvent.run("old-ev", oldTradeTx, TIP - 3_000, oldTradeTx, 10);
    insertEvent.run("new-ev", newTradeTx, TIP - 2, newTradeTx, 11);

    const fetchMock = vi.fn(async (input: string) => {
      const url = new URL(input);
      if (url.pathname === `/v2/addresses/${BURN}/receives`) {
        return Response.json({ result: [], next_cursor: null });
      }
      if (url.pathname === "/v2/events/ASSET_DESTRUCTION") {
        const limit = Number(url.searchParams.get("limit"));
        const rows = [
          {
            event_index: 90_002,
            event: "ASSET_DESTRUCTION",
            tx_hash: "f".repeat(64),
            block_index: TIP - 1,
            params: {
              tx_hash: "f".repeat(64),
              tx_index: fixture.launch.tx_index + 200,
              block_index: TIP - 1,
              source: "holder",
              asset: "FEWGOODMAN",
              quantity: "250000000000000",
              status: "valid",
              tag: "",
            },
          },
          {
            event_index: 90_001,
            event: "ASSET_DESTRUCTION",
            tx_hash: "e".repeat(64),
            block_index: TIP - 3_000,
            params: {
              tx_hash: "e".repeat(64),
              tx_index: fixture.launch.tx_index + 100,
              block_index: TIP - 3_000,
              source: "holder",
              asset: "FEWGOODMAN",
              quantity: "500000000000000",
              status: "valid",
              tag: "",
            },
          },
        ];
        return Response.json({ result: rows.slice(0, limit), next_cursor: null });
      }
      throw new Error(`Unexpected fetch ${url}`);
    });
    vi.stubGlobal("fetch", fetchMock);

    const enqueue = vi.fn(async (items: { key: string }[]) => {
      const keys = items.map((item) => item.key);
      return { depth: keys.length, newlyAccepted: keys, known: keys };
    });
    const env = {
      DB: database.db,
      METADATA: { get: async () => null },
      ANNOUNCER: { idFromName: () => "global", get: () => ({ enqueue }) },
    } as unknown as import("#api/env").Env;

    const { announceLive } = await import("#api/telegram/live");
    const result = await announceLive(env, TIP);
    expect(result).toEqual({ announced: 2, queued: 2 });
    const sentKeys = enqueue.mock.calls[0]![0].map((item: { key: string }) => item.key).sort();
    expect(sentKeys).toEqual(["destroy:90002:FEWGOODMAN", `trade-tx:${newTradeTx}:FEWGOODMAN`]);

    // Stale items were silently marked announced and removed from announcement_work.
    const announcedKeys = database.raw
      .prepare("SELECT key FROM announced ORDER BY key")
      .all()
      .map((r) => r.key);
    expect(announcedKeys).toContain("destroy:90001:FEWGOODMAN");
    expect(announcedKeys).toContain(`trade-tx:${oldTradeTx}:FEWGOODMAN`);
    expect(database.raw.prepare("SELECT COUNT(*) AS n FROM announcement_work").get()).toEqual({ n: 0 });
  });
});

describe("web worker edge probe guard and /api/price canonical cache", () => {
  it("redirects /favicon.ico to /icon.svg and rejects scanner probes without calling Next", async () => {
    const innerFetch = vi.fn(async () => new Response("next"));
    const wrapped = wrapWorkerHandler({ fetch: innerFetch });
    const ctx = { waitUntil: vi.fn() };

    const fav = await wrapped.fetch(new Request("https://xcp.fun/favicon.ico"), {}, ctx);
    expect(fav.status).toBe(308);
    expect(fav.headers.get("location")).toBe("/icon.svg");

    const favHead = await wrapped.fetch(
      new Request("https://xcp.fun/favicon.ico", { method: "HEAD" }),
      {},
      ctx,
    );
    expect(favHead.status).toBe(308);

    for (const probe of [
      "https://xcp.fun/wp-login.php",
      "https://xcp.fun/xmlrpc.php",
      "https://xcp.fun/.env",
      "https://xcp.fun/.env.local",
      "https://xcp.fun/.git/config",
      "https://xcp.fun/wp-admin/install.php",
      "https://xcp.fun/apple-touch-icon.png",
      "https://xcp.fun/apple-touch-icon-120x120.png",
      "https://xcp.fun/browserconfig.xml",
    ]) {
      const res = await wrapped.fetch(new Request(probe), {}, ctx);
      expect(res.status, probe).toBe(404);
    }
    expect(innerFetch).not.toHaveBeenCalled();

    // Real routes still pass through.
    for (const valid of [
      "https://xcp.fun/",
      "https://xcp.fun/XCPETS",
      "https://xcp.fun/XCPETS.json",
      "https://xcp.fun/icon.svg",
      "https://xcp.fun/art/XCPETS",
    ]) {
      expect(shortCircuitEdgeRequest(new Request(valid)), valid).toBeNull();
    }
  });

  it("canonicalizes /api/price query strings and caches on the bare URL", async () => {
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
    const innerFetch = vi.fn(async (req: Request) =>
      Response.json(
        { btc: 100000, url: req.url },
        { headers: { "cache-control": "public, max-age=60, s-maxage=600" } },
      ),
    );
    const wrapped = wrapWorkerHandler({ fetch: innerFetch });
    const pending: Promise<unknown>[] = [];
    const ctx = { waitUntil: (p: Promise<unknown>) => pending.push(p) };

    const first = await wrapped.fetch(new Request("https://xcp.fun/api/price?debug=1"), {}, ctx);
    await Promise.all(pending);
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ btc: 100000, url: "https://xcp.fun/api/price" });

    const second = await wrapped.fetch(new Request("https://xcp.fun/api/price?q=fuzz"), {}, ctx);
    expect(second.status).toBe(200);
    expect(await second.json()).toEqual({ btc: 100000, url: "https://xcp.fun/api/price" });

    const head = await wrapped.fetch(
      new Request("https://xcp.fun/api/price/", { method: "HEAD" }),
      {},
      ctx,
    );
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(innerFetch).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});
