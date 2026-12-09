import {
  type Candle,
  type Fill,
  type Stored,
  foldCandles,
  bucketIds,
} from "@launchpad/xcp69/candles";
import { mergePairTrades, type PairTrade } from "@launchpad/xcp69/trades";
import { q } from "#api/db";
import {
  COUNTERPARTY_READ_LIMIT,
  CounterpartyReadDeferred,
  mapWithConcurrency,
} from "#api/integrations/cooldown";
import {
  fetchNewestOrderMatchBlock,
  fetchOrderMatches,
  fetchPoolMatches,
  fetchTransactionEvents,
  type CpMatch,
} from "#api/integrations/counterparty";

/**
 * Market events for graduated launches, stored per address.
 *
 * Only graduated launches are polled. A launch that is still minting has no
 * market yet, and its mints are already in launch_mints with exact paid and
 * earned amounts; a refunded one is finished and will never move again. So
 * the work here is bounded by the number of launches currently trading, and
 * a launch that stops trading stops costing anything at all.
 *
 * Write discipline, per this repo's history with D1: candidates are filtered
 * against a stored high-water block in JavaScript BEFORE any statement runs,
 * because D1 bills every row a statement touches and a conflicting row still
 * counts. Rows are immutable — no upsert, no sweep, no delete anywhere in
 * this file. A tick where nothing traded costs one cursor read TOTAL (not per
 * asset), one one-row book probe per quiet asset (a Counterparty read, which
 * is free — the discipline above is about D1 writes), and zero writes.
 */

export interface GraduatedTarget {
  asset: string;
  /** Reserve snapshot observed by launch sync; acknowledged only after both
   * match feeds and their writes complete successfully. */
  poolRevision: string | null;
}

interface EventRow {
  id: string;
  event: string;
  address: string;
  asset: string;
  block: number;
  tokenDelta: bigint;
  xcpDelta: bigint;
  kind: "buy" | "sell";
  /** Causal transaction, shared by every venue/level the taker crossed. */
  txHash: string;
  /** Counterparty's global transaction order within the block. */
  txIndex: number;
  /** Exact Counterparty message order; zero only on legacy/fallback rows. */
  eventIndex: number;
  /** Telegram announces the taker, not a second alert for the resting maker. */
  primaryActor: boolean;
  /** The other party of a book fill, recorded on both of its rows so the tape
   *  can attribute the fill to a viewer's resting order; null for pool fills. */
  counterpartyAddress: string | null;
}

/**
 * Both feeds agree on one thing: `forward_asset` is what the row's PRIMARY
 * address receives. counterparty-core sets it from `tx1["get_asset"]` in both
 * cases — `ledger/markets.py:884` credits exactly that to the pool trader,
 * and `messages/order.py:697` does the same for tx1. So the token arriving is
 * a buy: tokens in, XCP out.
 *
 * Beyond that they are different shapes and are handled separately, the way
 * the exchange indexer separates them. Conflating them and inferring which is
 * which from whichever field happens to be populated is how a missing leg
 * goes unnoticed.
 */
/**
 * Quantities arrive as either a JSON number or, above 2^53, a string that
 * parseJsonLossless kept intact. BigInt() throws on anything that isn't a
 * plain integer literal — including the "1e+21" a float would stringify to —
 * and a throw here would abort the whole tick. So a value that isn't exactly
 * an integer is refused, and its row is dropped rather than guessed at.
 */
function rawInt(value: number | string): bigint | null {
  const s = String(value);
  return /^-?\d+$/.test(s) ? BigInt(s) : null;
}

function legs(asset: string, m: CpMatch) {
  const forwardIsToken = m.forward_asset === asset;
  const tokenQty = rawInt(forwardIsToken ? m.forward_quantity : m.backward_quantity);
  const xcpQty = rawInt(forwardIsToken ? m.backward_quantity : m.forward_quantity);
  if (tokenQty === null || xcpQty === null) return null;
  return { forwardIsToken, tokenQty, xcpQty };
}

function receives(
  event: string,
  address: string,
  asset: string,
  block: number,
  tokenQty: bigint,
  xcpQty: bigint,
  gainsToken: boolean,
  txHash: string,
  txIndex: number,
  eventIndex: number,
  primaryActor: boolean,
  counterpartyAddress: string | null = null,
): EventRow {
  return {
    // The asset belongs in the key: one transaction can move more than one
    // of them, and `event:address` alone would silently collapse those into
    // a single row via OR IGNORE.
    id: `${event}:${asset}:${address}`,
    event,
    address,
    asset,
    block,
    tokenDelta: gainsToken ? tokenQty : -tokenQty,
    xcpDelta: gainsToken ? -xcpQty : xcpQty,
    kind: gainsToken ? "buy" : "sell",
    txHash,
    txIndex,
    eventIndex,
    primaryActor,
    counterpartyAddress,
  };
}

/** A pool swap has ONE trader; the pool itself is the counterparty and has no
 *  address to attribute a position to. */
export function toPoolRows(asset: string, m: CpMatch): EventRow[] {
  const event = m.tx_hash ?? m.id;
  if (!event || !m.source) return [];
  const l = legs(asset, m);
  if (!l) return [];
  return [
    receives(
      event,
      m.source,
      asset,
      m.block_index,
      l.tokenQty,
      l.xcpQty,
      l.forwardIsToken,
      m.tx_hash ?? event,
      Number(m.tx_index ?? 0),
      0,
      true,
    ),
  ];
}

/** An order-book fill has TWO traders, and both hold real positions. tx1
 *  receives `forward_asset`; tx0 is the other side of the same fill. Recording
 *  only tx1 would leave a user who was tx0 invisible — and a position that
 *  can't be reconstructed reports no PnL at all, so the omission would surface
 *  as a mysteriously withheld number rather than an obvious bug. */
export function toOrderRows(asset: string, m: CpMatch): EventRow[] {
  // Prefer the match's own id: it is make_id(tx0_hash, tx_hash), unique per
  // fill, whereas one order can be filled repeatedly.
  const event = m.id ?? m.tx1_hash ?? m.tx_hash;
  if (!event) return [];
  const l = legs(asset, m);
  if (!l) return [];
  const txHash = m.tx1_hash ?? m.tx_hash ?? event;
  const twoParties = Boolean(m.tx0_address && m.tx1_address && m.tx0_address !== m.tx1_address);
  const rows: EventRow[] = [];
  if (m.tx1_address) {
    rows.push(
      receives(
        event,
        m.tx1_address,
        asset,
        m.block_index,
        l.tokenQty,
        l.xcpQty,
        l.forwardIsToken,
        txHash,
        Number(m.tx1_index ?? 0),
        0,
        true,
        twoParties ? m.tx0_address ?? null : null,
      ),
    );
  }
  if (m.tx0_address && m.tx0_address !== m.tx1_address) {
    rows.push(
      receives(
        event,
        m.tx0_address,
        asset,
        m.block_index,
        l.tokenQty,
        l.xcpQty,
        !l.forwardIsToken,
        txHash,
        Number(m.tx1_index ?? 0),
        0,
        false,
        m.tx1_address ?? null,
      ),
    );
  }
  return rows;
}

export function toIndexedRows(asset: string, trades: PairTrade[]): EventRow[] {
  // Preserve the legacy transaction-hash identity for the first pool match.
  // That lets a boundary-block reread add only the previously-collapsed later
  // fills instead of duplicating the first row already in production.
  const firstPoolFill = new Map<string, PairTrade>();
  for (const trade of trades) {
    if (trade.venue !== "pool") continue;
    const first = firstPoolFill.get(trade.txHash);
    if (
      !first ||
      (trade.eventIndex > 0 &&
        (first.eventIndex === 0 || trade.eventIndex < first.eventIndex)) ||
      (trade.eventIndex === 0 &&
        first.eventIndex === 0 &&
        trade.sourceOrder < first.sourceOrder)
    ) {
      firstPoolFill.set(trade.txHash, trade);
    }
  }

  return trades.flatMap((trade) => {
    const tokenQty = rawInt(trade.tokenQuantity);
    const xcpQty = rawInt(trade.xcpQuantity);
    if (tokenQty === null || xcpQty === null || !trade.address) return [];
    const event =
      trade.venue === "book" && trade.matchId
        ? trade.matchId
        : firstPoolFill.get(trade.txHash) === trade
          ? trade.txHash
          : `${trade.txHash}#${trade.eventIndex || trade.key}`;
    const maker =
      trade.venue === "book" &&
      trade.counterpartyAddress &&
      trade.counterpartyAddress !== trade.address
        ? trade.counterpartyAddress
        : null;
    const rows = [
      receives(
        event,
        trade.address,
        asset,
        trade.block,
        tokenQty,
        xcpQty,
        trade.buy,
        trade.txHash,
        trade.txIndex,
        trade.eventIndex,
        true,
        maker,
      ),
    ];
    if (maker) {
      rows.push(
        receives(
          event,
          maker,
          asset,
          trade.block,
          tokenQty,
          xcpQty,
          !trade.buy,
          trade.txHash,
          trade.txIndex,
          trade.eventIndex,
          false,
          trade.address,
        ),
      );
    }
    return rows;
  });
}

/** D1 caps how much one batch can carry, and a first-run backfill can produce
 *  thousands of rows — send them in bounded chunks rather than one giant call. */
const INSERT_CHUNK = 100;

/**
 * At most one asset gets its history backfilled per tick.
 *
 * A backfill is the only pass here that isn't bounded by "what changed since
 * last time", and its cursor is written at the END. If several ran together
 * and the tick ran out of time, none of their cursors would land and the next
 * tick would repeat all of it — re-touching every row, which D1 bills whether
 * or not OR IGNORE ends up writing. Doing one at a time keeps each tick's
 * worst case small enough to finish, so every tick converts into permanent
 * progress instead of risking a loop that repeats forever.
 */
const FIRST_RUNS_PER_TICK = 1;
const MAX_FIRST_RUN_ATTEMPTS = 3;

const cursorKey = (asset: string) => `events_hw:${asset}`;
const poolRevisionKey = (asset: string) => `events_pool:${asset}`;

export interface EventSyncProgress {
  failed: number;
  deferred: number;
}

export async function syncAssetEvents(
  db: D1Database,
  targets: GraduatedTarget[],
  height: number,
  progress: EventSyncProgress = { failed: 0, deferred: 0 },
): Promise<number> {
  if (targets.length === 0) return 0;

  // Every cursor in ONE primary-key-ranged read. The obvious alternative —
  // MAX(block_index) WHERE asset = ? — has no index to use (this table is
  // indexed by address, and adding a second index would tax every insert), so
  // it would scan the whole table once per asset per tick, growing without
  // bound as the table fills. A cursor row is O(1) forever.
  // A RANGE, not a LIKE. `key LIKE 'events_hw:%'` cannot use the primary key
  // and planned as a full SCAN of chain_state; the half-open range compiles to
  // an index seek (`key>? AND key<?`). Same rows, and it stays O(matches) as
  // the table grows a cursor per graduated asset. ';' is the character after
  // ':' in ASCII, so the upper bound is the tightest one that excludes nothing.
  const cursorRows = await q<{ key: string; value: string }>(
    db,
    `SELECT key, value FROM chain_state WHERE key >= 'events_hw:' AND key < 'events_hw;'`,
  );
  const cursors = new Map(cursorRows.map((r) => [r.key, Number(r.value)]));
  const revisions = new Map((await q<{ key: string; value: string }>(db,
    `SELECT key, value FROM chain_state WHERE key >= 'events_pool:' AND key < 'events_pool;'`,
  )).map(r => [r.key, r.value]));
  const poolNeedsSync = (target: GraduatedTarget) => target.poolRevision === null
    || revisions.get(poolRevisionKey(target.asset)) !== target.poolRevision;

  // The pool reserve is proof a trade happened, but not the only way one can:
  // two resting book orders match without touching the pool at all. This gate
  // used to trust the reserve alone, which froze a user's activity, positions,
  // and candles at their last pool swap while their book fills kept landing —
  // "the site says 308k, my wallet says more" — until an unrelated pool trade
  // finally forced a pass. So every quiet-pool asset gets a one-row probe of
  // its book feed, all probes in flight together. Strictly NEWER than the
  // cursor: the boundary block was fully read when the cursor was set (blocks
  // are atomic in the feed), and `>=` here would re-touch those rows every
  // tick forever, which D1 bills even when OR IGNORE writes nothing. A probe
  // that fails reads as "no news" — the next tick simply asks again, and a
  // pool move still forces the pass regardless.
  const bookChanged = new Set<string>();
  const quietTargets = targets.filter(
    (t) => !poolNeedsSync(t) && cursors.has(cursorKey(t.asset)),
  );
  await mapWithConcurrency(quietTargets, COUNTERPARTY_READ_LIMIT, async (t) => {
    try {
      const newest = await fetchNewestOrderMatchBlock(t.asset, true);
      if (newest !== null && newest > cursors.get(cursorKey(t.asset))!) {
        bookChanged.add(t.asset);
      }
    } catch (error) {
      if (error instanceof CounterpartyReadDeferred) progress.deferred++;
      else progress.failed++;
    }
  });

  let inserted = 0;
  let firstRunsCompleted = 0;
  let firstRunAttempts = 0;

  for (const target of targets) {
    const known = cursors.get(cursorKey(target.asset));
    const firstRun = known === undefined;
    // An asset already caught up only gets looked at when one of its venues
    // moved — the pool reserve, or the book probe above. First run is the
    // exception: a launch that graduated before this existed has a perfectly
    // unchanged reserve and would otherwise never be indexed at all.
    if (!firstRun && !poolNeedsSync(target) && !bookChanged.has(target.asset)) continue;
    if (firstRun) {
      if (
        firstRunsCompleted >= FIRST_RUNS_PER_TICK ||
        firstRunAttempts >= MAX_FIRST_RUN_ATTEMPTS
      ) {
        progress.deferred++;
        continue; // next tick takes it
      }
      firstRunAttempts += 1;
    }

    const sinceBlock = firstRun ? 0 : known;

    // Both feeds or neither. fetchMatches throws on a failed or truncated
    // walk, and one venue's fills must never advance a cursor shared with a
    // venue that didn't answer — that strands the silent venue's fills behind
    // a watermark nothing will ever look under. Skipping writes nothing, so
    // the next tick retries the whole window from the same place.
    let rawPoolMatches: CpMatch[];
    let rawOrderMatches: CpMatch[];
    try {
      [rawPoolMatches, rawOrderMatches] = await Promise.all([
        fetchPoolMatches(target.asset, sinceBlock),
        fetchOrderMatches(target.asset, sinceBlock),
      ]);
    } catch (error) {
      if (error instanceof CounterpartyReadDeferred) progress.deferred++;
      else progress.failed++;
      continue;
    }

    // Fence match ingestion at this pass's verified `height`. If block H+1
    // mined mid-tick, committing H+1 trades/candles before `indexed_blocks`
    // records H+1 would bypass reorg detection and permanently poison
    // `price_candles.last_block` via foldCandles' `fill.block <= prior.lastBlock`.
    const poolMatches = rawPoolMatches.filter((m) => m.block_index <= height);
    const orderMatches = rawOrderMatches.filter((m) => m.block_index <= height);
    const hadFutureMatches =
      poolMatches.length < rawPoolMatches.length ||
      orderMatches.length < rawOrderMatches.length;

    const enrichmentErrors: unknown[] = [];
    const mergedTrades = await mergePairTrades(
      target.asset,
      poolMatches,
      orderMatches,
      async txHash => {
        try {
          return await fetchTransactionEvents(txHash);
        } catch (error) {
          enrichmentErrors.push(error);
          throw error;
        }
      },
    );
    // The shared browser merger can display its deterministic fallback, but
    // an index must not acknowledge unread transaction ordering permanently.
    // Retry the complete asset window without writing provisional identities.
    if (enrichmentErrors.length > 0) {
      if (enrichmentErrors.every(error => error instanceof CounterpartyReadDeferred)) progress.deferred++;
      else progress.failed++;
      continue;
    }
    const rows = toIndexedRows(target.asset, mergedTrades);

    // Same fills, folded a second way. A pool match has one trader and a book
    // match has two, but as a PRICE each is exactly one fill — so candles come
    // from the matches themselves, not from the per-address event rows, which
    // would double-count every order-book trade.
    // Reuse the transaction/event order already resolved above. Raw venue
    // feeds are newest-first and every fill in a block shares a timestamp;
    // folding those arrays directly reverses opens/closes inside the block.
    const fills = mergedTrades.flatMap<Fill>((trade) => {
      const xcp = rawInt(trade.xcpQuantity);
      const token = rawInt(trade.tokenQuantity);
      if (xcp === null || token === null || !trade.time) return [];
      return [{ time: trade.time, block: trade.block,
        txIndex: trade.txIndex, eventIndex: trade.eventIndex, xcp, token }];
    });
    if (fills.length > 0) {
      // A first run fetched from block 0, so every fill this asset ever had is
      // in hand and the fold is authoritative — there is nothing to merge onto,
      // and merging would double-count anything a half-finished earlier attempt
      // had already written. It is also the one pass where the read would be
      // expensive: a long-lived asset spans thousands of buckets.
      const stored = firstRun ? new Map() : await readCandles(db, target.asset, fills);
      await writeCandles(db, foldCandles(target.asset, fills, stored));
    }

    for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
      const chunk = rows.slice(i, i + INSERT_CHUNK);
      const stmt = db.prepare(
        `INSERT OR IGNORE INTO asset_events
           (id, event, address, asset, block_index, token_delta, xcp_delta, kind,
            tx_hash, tx_index, event_index, primary_actor, counterparty_address)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)`,
      );
      const results = await db.batch(
        chunk.map((r) =>
          stmt.bind(
            r.id,
            r.event,
            r.address,
            r.asset,
            r.block,
            r.tokenDelta.toString(),
            r.xcpDelta.toString(),
            r.kind,
            r.txHash,
            r.txIndex,
            r.eventIndex || null,
            r.primaryActor ? 1 : 0,
            r.counterpartyAddress,
          ),
        ),
      );
      inserted += results.reduce((sum, res) => sum + (res.meta.rows_written ?? 0), 0);

      // Buyer membership is append-only and materialized for the behavior
      // totals. Feed it only rows that were genuinely new in this batch: an
      // INSERT OR IGNORE over the full historical tape would touch every old
      // buy again on each active tick, which is precisely the D1 cost shape
      // the rollup exists to remove.
      const newBuyers = [
        ...new Set(
          chunk
            .filter(
              (row, index) =>
                row.kind === "buy" && (results[index]!.meta.rows_written ?? 0) > 0,
            )
            .map((row) => row.address),
        ),
      ];
      if (newBuyers.length > 0) {
        const buyerStatement = db.prepare(
          `INSERT OR IGNORE INTO behavior_buyers (address) VALUES (?1)`,
        );
        await db.batch(newBuyers.map((address) => buyerStatement.bind(address)));
      }
    }

    // Always advance the cursor, even when nothing was found. Without this an
    // asset that has never traded would look like a first run forever and
    // re-read both feeds on every single tick.
    //
    // The watermark comes from the MATCHES, not the converted rows: both
    // feeds were fully read through this block (a failure skipped the asset
    // above), so it is honest even when a malformed row was dropped — where
    // a rows-based watermark would stall on that row and re-read the same
    // window every tick forever.
    const seen = [...poolMatches, ...orderMatches].reduce(
      (max, m) => (m.block_index > max ? m.block_index : max),
      sinceBlock,
    );
    const next = Math.min(Math.max(seen, sinceBlock), height);
    if (next !== known) {
      await db
        .prepare(
          `INSERT INTO chain_state (key, value) VALUES (?1, ?2)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value
             WHERE chain_state.value IS NOT excluded.value`,
        )
        .bind(cursorKey(target.asset), String(next))
        .run();
    }
    // Launch reserves are stored before this function runs. Comparing against
    // that table loses the retry signal after a feed fails: the next tick sees
    // an unchanged pool and skips its unindexed trades forever. Acknowledge
    // the reserve here only after the complete pass has succeeded (and not when
    // H+1 matches were deferred to the next tick).
    if (
      !hadFutureMatches &&
      target.poolRevision !== null &&
      revisions.get(poolRevisionKey(target.asset)) !== target.poolRevision
    ) {
      await db.prepare(`INSERT INTO chain_state (key, value) VALUES (?1, ?2)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
        WHERE chain_state.value IS NOT excluded.value`)
        .bind(poolRevisionKey(target.asset), target.poolRevision).run();
    }
    if (firstRun) firstRunsCompleted += 1;
  }

  return inserted;
}

/**
 * The buckets these fills land in, as they currently stand.
 *
 * Bounded by the fills themselves — an incremental tick touches one or two
 * buckets per resolution, so this is a handful of rows read by primary key,
 * not a scan. A first-run backfill of a long-lived asset is the exception, and
 * it happens once per asset, ever.
 */
async function readCandles(db: D1Database, asset: string, fills: Fill[]): Promise<Stored> {
  const ids = [...new Set(fills.flatMap((f) => bucketIds(asset, f.time).map((b) => b.id)))];
  const stored: Stored = new Map();
  for (let i = 0; i < ids.length; i += INSERT_CHUNK) {
    const chunk = ids.slice(i, i + INSERT_CHUNK);
    const rows = await q<{
      id: string;
      asset: string;
      resolution: string;
      bucket_start: number;
      open: string;
      high: string;
      low: string;
      close: string;
      volume_xcp: string;
      trades: number;
      last_block: number;
    }>(
      db,
      `SELECT id, asset, resolution, bucket_start, open, high, low, close, volume_xcp, trades, last_block
         FROM price_candles
        WHERE id IN (${chunk.map(() => "?").join(",")})`,
      ...chunk,
    );
    for (const r of rows) {
      stored.set(r.id, {
        id: r.id,
        asset: r.asset,
        resolution: r.resolution,
        bucketStart: r.bucket_start,
        open: BigInt(r.open),
        high: BigInt(r.high),
        low: BigInt(r.low),
        close: BigInt(r.close),
        volume: BigInt(r.volume_xcp),
        trades: r.trades,
        lastBlock: r.last_block,
      });
    }
  }
  return stored;
}

/**
 * Upsert touched buckets, delta-guarded.
 *
 * A bucket is rewritten only while fills can still land in it. The guard is
 * what keeps that honest: re-running with the same fills produces identical
 * values, the WHERE clause matches nothing, and D1 bills no write. Without
 * it, every tick would rewrite the newest bucket forever — small, but
 * unbounded in time, which is exactly the shape that runs up a bill.
 */
async function writeCandles(db: D1Database, candles: Candle[]): Promise<void> {
  for (let i = 0; i < candles.length; i += INSERT_CHUNK) {
    const chunk = candles.slice(i, i + INSERT_CHUNK);
    const stmt = db.prepare(
      // The excluded values are already MERGED — foldCandles folded the new
      // fills onto the stored row — so this assigns rather than accumulates.
      // Accumulating in SQL would double-count the moment a batch retried.
      `INSERT INTO price_candles
         (id, asset, resolution, bucket_start, open, high, low, close, volume_xcp, trades, last_block)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)
       ON CONFLICT(id) DO UPDATE SET
         high = excluded.high,
         low = excluded.low,
         close = excluded.close,
         volume_xcp = excluded.volume_xcp,
         trades = excluded.trades,
         last_block = excluded.last_block
       WHERE price_candles.high IS NOT excluded.high
          OR price_candles.low IS NOT excluded.low
          OR price_candles.close IS NOT excluded.close
          OR price_candles.volume_xcp IS NOT excluded.volume_xcp
          OR price_candles.trades IS NOT excluded.trades
          OR price_candles.last_block IS NOT excluded.last_block`,
    );
    await db.batch(
      chunk.map((c) =>
        stmt.bind(
          c.id,
          c.asset,
          c.resolution,
          c.bucketStart,
          c.open.toString(),
          c.high.toString(),
          c.low.toString(),
          c.close.toString(),
          c.volume.toString(),
          c.trades,
          c.lastBlock,
        ),
      ),
    );
  }
}
