import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fixture from "./fixtures/fewgoodman-index-recovery.json";
import { apiReplayDb } from "./helpers/api-replay-db";

vi.mock("#api/integrations/mempool", () => ({
  fetchTxFee: async () => ({ feeSats: 100, weightWu: 400 }),
}));
vi.mock("#api/integrations/price", () => ({
  fetchXcpUsd: async () => null,
  fetchXcpUsdHistory: async () => [],
  historicalXcpUsdAt: () => null,
}));

const NOW = Date.parse("2026-12-08T12:00:00Z");
const metadata = { get: async () => null } as unknown as R2Bucket;

describe("arch audit: indexer fencing, crash recovery, concurrency, and relaunch joins", () => {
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

  it("fences H+1 mints in syncLaunches and ingests them on the H+1 tick", async () => {
    let tip = 965_970;
    const launch = {
      ...fixture.launch,
      status: "open",
      block_index: 965_923,
      soft_cap_deadline_block: 966_923,
      earned_quantity: "200",
      paid_quantity: "20",
      divisible: true,
      burn_payment: false,
      lock_quantity: true,
      lock_description: true,
    };
    const mintAtH = {
      tx_hash: "1".repeat(64),
      tx_index: 10,
      block_index: 965_970,
      source: "alice",
      earn_quantity: "100",
      paid_quantity: "10",
    };
    const mintAtHPlus1 = {
      tx_hash: "2".repeat(64),
      tx_index: 11,
      block_index: 965_971,
      source: "bob",
      earn_quantity: "100",
      paid_quantity: "10",
    };

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === "/v2/") {
          return Response.json({ result: { counterparty_height: tip, version: "11.4.0" } });
        }
        if (url.pathname === "/v2/blocks") {
          const limit = Number(url.searchParams.get("limit") ?? 12);
          const cursor = Number(url.searchParams.get("cursor") ?? tip);
          return Response.json({
            result: Array.from({ length: limit }, (_, i) => ({
              block_index: cursor - i,
              block_hash: `h${cursor - i}`,
              ledger_hash: `l${cursor - i}`,
              messages_hash: `m${cursor - i}`,
            })),
            next_cursor: null,
          });
        }
        if (url.pathname === "/v2/fairminters") {
          return Response.json({ result: [launch], next_cursor: null });
        }
        if (url.pathname.endsWith("/fairmints")) {
          // Block H+1 mined mid-tick and appeared in /fairmints while tip=H.
          return Response.json({ result: [mintAtH, mintAtHPlus1], next_cursor: null });
        }
        if (url.pathname.endsWith("/events/NEW_FAIRMINTER")) {
          return Response.json({
            result: [{ block_index: 965_900, params: { soft_cap_deadline_block: 966_923 } }],
          });
        }
        return Response.json({ result: [], next_cursor: null });
      }),
    );

    const { syncLaunches } = await import("#api/indexer/sync");
    await syncLaunches(database.db, metadata);

    // Only block H mint landed; H+1 was fenced out and earned_quantity was held back.
    expect(
      database.raw.prepare("SELECT tx_hash, block_index FROM launch_mints ORDER BY block_index").all(),
    ).toEqual([{ tx_hash: mintAtH.tx_hash, block_index: 965_970 }]);
    expect(
      database.raw.prepare("SELECT earned_quantity FROM launches WHERE tx_hash = ?").get(launch.tx_hash),
    ).toEqual({ earned_quantity: null });

    // Next tick advances tip to H+1: now H+1 mint is ingested cleanly.
    tip = 965_971;
    await syncLaunches(database.db, metadata);
    expect(
      database.raw.prepare("SELECT tx_hash, block_index FROM launch_mints ORDER BY block_index").all(),
    ).toEqual([
      { tx_hash: mintAtH.tx_hash, block_index: 965_970 },
      { tx_hash: mintAtHPlus1.tx_hash, block_index: 965_971 },
    ]);
    expect(
      database.raw.prepare("SELECT earned_quantity FROM launches WHERE tx_hash = ?").get(launch.tx_hash),
    ).toEqual({ earned_quantity: "200" });
  });

  it("fences H+1 trades and candles in syncAssetEvents and keeps poolRevision pending", async () => {
    const target = [{ asset: "FEWGOODMAN", poolRevision: '["100","200"]' }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname.includes("/pools/FEWGOODMAN/XCP/matches")) {
          return Response.json({
            result: [
              {
                tx_hash: "a".repeat(64),
                tx_index: 1,
                block_index: 965_970,
                source: "alice",
                forward_asset: "FEWGOODMAN",
                forward_quantity: "100000000",
                backward_asset: "XCP",
                backward_quantity: "50000000",
                block_time: 1788739200,
              },
              {
                tx_hash: "b".repeat(64),
                tx_index: 2,
                block_index: 965_971, // H+1 leak!
                source: "bob",
                forward_asset: "FEWGOODMAN",
                forward_quantity: "100000000",
                backward_asset: "XCP",
                backward_quantity: "90000000",
                block_time: 1788739800,
              },
            ],
            next_cursor: null,
          });
        }
        return Response.json({ result: [], next_cursor: null });
      }),
    );

    const { syncAssetEvents } = await import("#api/indexer/events");
    await syncAssetEvents(database.db, target, 965_970);

    expect(
      database.raw.prepare("SELECT block_index FROM asset_events ORDER BY block_index").all(),
    ).toEqual([{ block_index: 965_970 }]);
    expect(
      database.raw.prepare("SELECT last_block FROM price_candles WHERE asset = 'FEWGOODMAN'").all(),
    ).toSatisfy((rows: { last_block: number }[]) => rows.length > 0 && rows.every((r) => r.last_block === 965_970));
    // Pool revision was NOT acknowledged because H+1 matches were deferred.
    expect(
      database.raw.prepare("SELECT value FROM chain_state WHERE key = 'events_pool:FEWGOODMAN'").get(),
    ).toBeUndefined();

    // Next tick at 965_971 picks up block 965_971 and acknowledges the pool revision.
    await syncAssetEvents(database.db, target, 965_971);
    expect(
      database.raw.prepare("SELECT block_index FROM asset_events ORDER BY block_index").all(),
    ).toEqual([{ block_index: 965_970 }, { block_index: 965_971 }]);
    expect(
      database.raw.prepare("SELECT value FROM chain_state WHERE key = 'events_pool:FEWGOODMAN'").get(),
    ).toEqual({ value: '["100","200"]' });
  });

  it("anchors pending_index_height to prior block_height so a crashed advance rolls back partial blocks", async () => {
    let tip = 965_970;
    let failMidPass = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname === "/v2/") {
          return Response.json({ result: { counterparty_height: tip, version: "11.4.0" } });
        }
        if (url.pathname === "/v2/blocks") {
          const limit = Number(url.searchParams.get("limit") ?? 12);
          const cursor = Number(url.searchParams.get("cursor") ?? tip);
          return Response.json({
            result: Array.from({ length: limit }, (_, i) => ({
              block_index: cursor - i,
              block_hash: `h${cursor - i}`,
              ledger_hash: `l${cursor - i}`,
              messages_hash: `m${cursor - i}`,
            })),
            next_cursor: null,
          });
        }
        if (url.pathname === "/v2/fairminters") {
          if (failMidPass) throw new Error("simulated crash mid-pass");
          return Response.json({ result: [], next_cursor: null });
        }
        return Response.json({ result: [], next_cursor: null });
      }),
    );

    const { syncLaunches } = await import("#api/indexer/sync");
    // Completed pass at 965_970 sets block_height = 965_970.
    await syncLaunches(database.db, metadata);
    expect(
      database.raw.prepare("SELECT value FROM chain_state WHERE key = 'block_height'").get(),
    ).toEqual({ value: "965970" });

    // Next pass advances to 965_972 and crashes mid-pass.
    tip = 965_972;
    failMidPass = true;
    await expect(syncLaunches(database.db, metadata)).rejects.toThrow("simulated crash mid-pass");

    // pending_index_height must record the prior completed height (965970), not 965972.
    expect(
      database.raw.prepare("SELECT value FROM chain_state WHERE key = 'pending_index_height'").get(),
    ).toEqual({ value: "965970" });

    // Simulate a partial mint from block 965_971 written before crash.
    database.raw
      .prepare(
        `INSERT INTO launch_mints (tx_hash, launch_tx, block_index, tx_index, source, earn_quantity, paid_quantity)
         VALUES ('partial', 'launch1', 965971, 1, 'alice', '100', '10')`,
      )
      .run();

    // Recovery pass rolls back > 965_970, removing the partial 965_971 row.
    failMidPass = false;
    await syncLaunches(database.db, metadata);
    expect(
      database.raw.prepare("SELECT COUNT(*) AS n FROM launch_mints WHERE tx_hash = 'partial'").get(),
    ).toEqual({ n: 0 });
  });

  it("prunes orphaned announcement_work and NULL announce_block rolled-back launches in rollbackIndexTo", async () => {
    const raw = database.raw;
    const insertLaunch = raw.prepare(
      `INSERT INTO launches (
         tx_hash, tx_index, asset, source, divisible, start_block, end_block,
         price, quantity_by_price, hard_cap, soft_cap, max_mint_per_tx,
         premint_quantity, burn_payment, lock_quantity, lock_description,
         conforming, status, phase, current_deadline_block, seen_at_block, updated_at, announce_block
       ) VALUES (?, ?, ?, '1Creator', 1, ?, ?, '1', '1', '100', '69', '10', '0', 0, 1, 1, 1, 'open', 'minting', ?, ?, 1, ?)`,
    );
    // Old launch (survives) and rolled-back non-pending launch with NULL announce_block.
    insertLaunch.run("l_old".padEnd(64, "0"), 1, "OLDCOIN", 900, 1900, 1900, 1005, null);
    insertLaunch.run("l_new".padEnd(64, "0"), 2, "NEWCOIN", 1001, 2001, 2001, 1005, null);

    // Mints above and below the rollback point (>= 10k tokens triggers announcement_work).
    const insertMint = raw.prepare(
      `INSERT INTO launch_mints (tx_hash, launch_tx, block_index, tx_index, source, earn_quantity, paid_quantity)
       VALUES (?, ?, ?, ?, 'alice', '1000000000000', '100000000')`,
    );
    insertMint.run("m_keep".padEnd(64, "0"), "l_old".padEnd(64, "0"), 999, 1);
    insertMint.run("m_drop".padEnd(64, "0"), "l_old".padEnd(64, "0"), 1002, 2);

    // Trades above and below rollback point.
    const insertEvent = raw.prepare(
      `INSERT INTO asset_events (id, event, address, asset, block_index, token_delta, xcp_delta, kind, tx_hash, tx_index, event_index, primary_actor)
       VALUES (?, ?, 'trader', 'OLDCOIN', ?, '1000000000000', '-100000000', 'buy', ?, ?, 1, 1)`,
    );
    insertEvent.run("e_keep", "t_keep", 999, "t_keep".padEnd(64, "0"), 1);
    insertEvent.run("e_drop", "t_drop", 1002, "t_drop".padEnd(64, "0"), 2);

    // Already-sent off-chain record must NEVER be deleted.
    raw.exec("INSERT INTO announced (key, at) VALUES ('mint:already_sent', 1)");

    const { rollbackIndexTo } = await import("#api/indexer/ledger");
    const res = await rollbackIndexTo(database.db, 1000);

    expect(res.launches_removed).toBe(1);
    expect(raw.prepare("SELECT asset FROM launches").all()).toEqual([{ asset: "OLDCOIN" }]);

    const workKeys = raw
      .prepare("SELECT key FROM announcement_work ORDER BY key")
      .all()
      .map((r) => String(r.key));
    // Surviving work stays; rolled-back launch, mint, and trade outbox keys are pruned.
    expect(workKeys).toContain(`mint:${"m_keep".padEnd(64, "0")}`);
    expect(workKeys).toContain(`trade-tx:${"t_keep".padEnd(64, "0")}:OLDCOIN`);
    expect(workKeys).not.toContain(`mint:${"m_drop".padEnd(64, "0")}`);
    expect(workKeys).not.toContain(`launch:${"l_new".padEnd(64, "0")}`);
    expect(workKeys).not.toContain(`open:${"l_new".padEnd(64, "0")}`);
    expect(workKeys).not.toContain(`trade-tx:${"t_drop".padEnd(64, "0")}:OLDCOIN`);
    expect(raw.prepare("SELECT key FROM announced").all()).toEqual([{ key: "mint:already_sent" }]);
  });

  it("does not duplicate listRecentTrades or listRecentOrders rows on relaunched tickers", async () => {
    const raw = database.raw;
    const insertLaunch = raw.prepare(
      `INSERT INTO launches (
         tx_hash, tx_index, asset, source, divisible, start_block, end_block,
         price, quantity_by_price, hard_cap, soft_cap, max_mint_per_tx,
         premint_quantity, burn_payment, lock_quantity, lock_description,
         conforming, status, phase, current_deadline_block, seen_at_block, updated_at
       ) VALUES (?, ?, 'RELAUNCH', '1Creator', ?, 100, 1100, '1', '1', '100', '69', '10', '0', 0, 1, 1, ?, 'closed', ?, 1100, 100, 1)`,
    );
    // Earlier non-conforming attempt (divisible=0) + later conforming relaunch (divisible=1).
    insertLaunch.run("old_fm".padEnd(64, "0"), 1, 0, 0, "refunded");
    insertLaunch.run("new_fm".padEnd(64, "0"), 2, 1, 1, "graduated");

    raw
      .prepare(
        `INSERT INTO asset_events (id, event, address, asset, block_index, token_delta, xcp_delta, kind, tx_hash, tx_index, event_index, primary_actor)
         VALUES ('ev1', 'ev1', 'trader1', 'RELAUNCH', 1200, '1000', '-100', 'buy', 'tx1', 5, 1, 1)`,
      )
      .run();
    raw
      .prepare(
        `INSERT INTO orders (tx_hash, tx_index, block_index, source, asset, side, token_quantity, xcp_quantity, expire_index, token_remaining, xcp_remaining, status, updated_at)
         VALUES ('ord1', 6, 1200, 'maker1', 'RELAUNCH', 'sell', '1000', '100', 1300, '1000', '100', 'open', 1)`,
      )
      .run();

    const { listRecentOrders, listRecentTrades } = await import("#api/queries/activity");
    const trades = await listRecentTrades(database.db, 50, 0);
    const orders = await listRecentOrders(database.db, true, 50, 0);

    expect(trades).toHaveLength(1);
    expect(trades[0]!.divisible).toBe(1);
    expect(orders).toHaveLength(1);
    expect(orders[0]!.divisible).toBe(1);
  });

  it("bounds syncOrders concurrency to 2 workers so tail markets never queue at t=0", async () => {
    let active = 0;
    let peak = 0;
    let callsStartedAtFirstTick = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string) => {
        const url = new URL(input);
        if (url.pathname.endsWith("/blocks")) {
          return Response.json({
            result: [{ block_index: 100, block_hash: "a", ledger_hash: "l", messages_hash: "m" }],
          });
        }
        active++;
        peak = Math.max(peak, active);
        callsStartedAtFirstTick++;
        await Promise.resolve();
        active--;
        return Response.json({ result: [], next_cursor: null });
      }),
    );

    const { syncOrders } = await import("#api/indexer/orders");
    const markets = Array.from({ length: 12 }, (_, i) => `MKT${i}`);
    const result = await syncOrders(database.db, markets);
    expect(result.markets_read).toBe(12);
    expect(result.failed).toBe(0);
    expect(peak).toBeLessThanOrEqual(2);
    expect(callsStartedAtFirstTick).toBe(12);
  });
});
