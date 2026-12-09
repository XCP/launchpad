import { classifyDescription } from "@launchpad/xcp69/description";
import { big } from "@launchpad/xcp69/numeric";
import { one, q } from "#api/db";
import { CounterpartyReadDeferred } from "#api/integrations/cooldown";
import {
  fetchAllFairminters,
  fetchAnnounceFacts,
  fetchBlockTime,
  fetchFairmints,
  fetchNodeStatus,
  fetchPool,
  fetchRecoveryPools,
} from "#api/integrations/counterparty";
import { coreVersionGate } from "#api/indexer/core-version";
import { checkLedger, rollbackIndexTo, ROLLUPS_STALE_KEY, verifyLedgerTip, type LedgerCheck } from "#api/indexer/ledger";
import {
  fetchXcpUsd,
  fetchXcpUsdHistory,
  historicalXcpUsdAt,
} from "#api/integrations/price";
import { syncAssetEvents, type GraduatedTarget } from "#api/indexer/events";
import { refreshRollup, rollupIsStale } from "#api/indexer/rollup";
import {
  behaviorRollupIsStale,
  refreshBehaviorRollup,
} from "#api/indexer/behavior-rollup";
import {
  refreshRewardAccounts,
  rewardAccountsAreStale,
} from "#api/indexer/reward-rollup";
import { fetchTxFee } from "#api/integrations/mempool";
import { recordBlockHeight, storedBlockHeight } from "#api/indexer/height";
import {
  isXcp69,
  launchPhase,
  MEMPOOL_BLOCK_INDEX,
  windowIsExact,
  xcp69Params,
  type Fairminter,
} from "@launchpad/xcp69/xcp69";

const CONFORMANCE_VERSION = 1;
const WORKLIST_LIMIT = 15;
const FEE_LOOKUP_CONCURRENCY = 10;
// SQLite's own bound-parameter ceiling (D1 doesn't raise it) — chunk any
// IN (...) built from a candidate list so this stays safe regardless of how
// many launches xcp.fun ends up tracking.
const SQL_VAR_LIMIT = 100;
// How many launch upserts ride in one batch. Same bound as the mint inserts'
// INSERT_CHUNK, for the same reason.
const UPSERT_CHUNK = 100;
const DESCRIPTION_BACKFILL_LIMIT = 15;
const DISPLAY_DESCRIPTION_MAX = 2_000;
const METADATA_ORIGIN = "https://xcp.fun";

interface StoredLaunch {
  tx_hash: string;
  status: string;
  earned_quantity: string | null;
  paid_quantity: string | null;
  current_deadline_block: number;
  mints: number;
  minters: number;
  pool_xcp_reserve: string | null;
  /** Carried so a tick that cannot reach the pool oracle can keep what was already
   *  established rather than recomputing a verdict it has no evidence for. */
  phase: string;
  pool_token_reserve: string | null;
  pool_xcp_sats: number | null;
  conforming: number | null;
  conformance_version: number;
  announce_block: number | null;
}

/** One batched read instead of one SELECT per candidate inside the main
 *  loop — at "hundreds of launches" scale, a per-row round trip serialized
 *  inside a for-loop is hundreds of sequential D1 reads every 2 minutes for
 *  no reason this data couldn't answer in one (chunked) query. */
async function fetchStoredByTxHash(
  db: D1Database,
  txHashes: string[],
): Promise<Map<string, StoredLaunch>> {
  const out = new Map<string, StoredLaunch>();
  for (let i = 0; i < txHashes.length; i += SQL_VAR_LIMIT) {
    const chunk = txHashes.slice(i, i + SQL_VAR_LIMIT);
    const placeholders = chunk.map((_, idx) => `?${idx + 1}`).join(",");
    const rows = await q<StoredLaunch>(
      db,
      `SELECT tx_hash, status, earned_quantity, paid_quantity, current_deadline_block,
              mints, minters, pool_xcp_reserve, phase, pool_token_reserve, pool_xcp_sats,
              conforming, conformance_version, announce_block
         FROM launches WHERE tx_hash IN (${placeholders})`,
      ...chunk,
    );
    for (const row of rows) out.set(row.tx_hash, row);
  }
  return out;
}

const truthy = (raw: unknown) => raw !== null && raw !== undefined && raw !== 0 && raw !== "0";

export interface SyncResult {
  candidates: number;
  written: number;
  resolved: number;
  mints_ingested: number;
  events_ingested: number;
  announce_backfilled: number;
  fees_backfilled: number;
  descriptions_backfilled: number;
  /** Write-once launch/USD baselines filled this tick. */
  launch_prices_backfilled: number;
  /** Rows the /v2/stats rollup rewrote. 0 on a tick where nothing that feeds
   *  it moved — which should be most of them. */
  rollup_written: number;
  /** Materialized address/cohort rows changed this tick. The historical fold
   *  is skipped entirely when no mint, trade, graduation, or verdict moved. */
  behavior_written: number;
  reward_accounts_written: number;
  /** The node's Core release is too old for its height; nothing was indexed. */
  paused: boolean;
  /** Recorded blocks compared with the node's ledger hashes this tick. */
  ledger_blocks_compared: number;
  /** The block the index was rolled back to after Core re-parsed later ones. */
  ledger_rolled_back_to: number | null;
  /** The ledger comparison could not be made this tick; the next one repeats it. */
  ledger_check_failed: boolean;
  partial: boolean;
  pool_lookups_failed: number;
  pool_lookups_deferred: number;
  mint_feeds_failed: number;
  mint_feeds_deferred: number;
  event_assets_failed: number;
  event_assets_deferred: number;
  announce_reads_failed: number;
  announce_reads_deferred: number;
}

const FEE_BACKFILL_LIMIT = 15;

/**
 * One poll: list every fairminter, keep only the ones whose fixed parameters
 * could conform at all (xcp69Params — free, no subrequest), and mirror just
 * those into D1. Every write is delta-guarded: an unchanged row costs
 * nothing, because D1 bills per row a statement TOUCHES, not per row that
 * changed.
 */
export async function syncLaunches(
  db: D1Database,
  metadata: R2Bucket,
): Promise<SyncResult> {
  const node = await fetchNodeStatus();
  const height = node.height;
  // A node parsing past an activation on the release before it has the wrong
  // ledger from there on; taking nothing is the only correct index of it.
  const gate = coreVersionGate(node.version, height);
  if (!gate.ok) {
    console.warn({ event: "indexer_paused", reason: "core_version", height, ...gate });
    return pausedResult();
  }
  // Before anything is read back from D1: a rollback changes what is stored.
  const ledger = await checkLedgerSafely(db);
  if (!ledger) return { ...pausedResult(), ledger_check_failed: true };
  let rolledBackThisTick = ledger.rolled_back_this_tick;
  const pending = await one<{value:string}>(db,"SELECT value FROM chain_state WHERE key='pending_index_height'");
  if (pending) {
    const pendingHeight = Number(pending.value);
    // If checkLedger already rolled back this tick at or below pendingHeight,
    // the interrupted pass's height is already repaired. Never re-run a deep
    // rollback against a pre-existing ledger_recovery marker from an earlier
    // tick — doing so wipes weeks of indexed_blocks and burns.
    if (!ledger.rolled_back_this_tick || (ledger.rolled_back_to ?? Infinity) > pendingHeight) {
      const rollbackTo = ledger.rolled_back_this_tick
        ? Math.min(pendingHeight, ledger.rolled_back_to ?? pendingHeight)
        : pendingHeight;
      await rollbackIndexTo(db, rollbackTo);
      rolledBackThisTick = true;
      ledger.rolled_back_to = ledger.rolled_back_to === null
        ? rollbackTo
        : Math.min(ledger.rolled_back_to, rollbackTo);
      // rollbackIndexTo also removes identities above the repair point. Re-read
      // them before fencing the resumed pass.
      if (!await checkLedgerSafely(db)) return { ...pausedResult(), ledger_check_failed: true };
    }
  }
  await verifyLedgerTip(db, height);
  // Record the last completed height (clamped to `height`), not the new tip
  // being indexed: if this pass crashes while advancing e.g. 998 -> 1000, the
  // next tick runs `rollbackIndexTo(db, 998)` (`WHERE block_index > 998`) and
  // actually clears partial writes from blocks 999-1000. On a quiet tick at an
  // unchanged tip (`priorHeight === height`), the marker remains `height`.
  const priorHeight = await storedBlockHeight(db);
  const pendingAnchor = priorHeight === null ? height : Math.min(priorHeight, height);
  await db
    .prepare(
      "INSERT INTO chain_state(key,value) VALUES('pending_index_height',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .bind(String(pendingAnchor))
    .run();
  const all = await fetchAllFairminters();
  const reindexed = ledger.rolled_back_to !== null;
  const recoveryPools = reindexed ? await fetchRecoveryPools() : null;
  // Remembered so what runs after this pass can judge "now" without a node
  // read of its own. The feed announces straight after this, which is exactly
  // when the node is likeliest to be refusing us; see currentHeight.
  await recordBlockHeight(db, height);
  const candidates = all.filter((fm) => fm.asset && xcp69Params(fm));
  const storedByTxHash = await fetchStoredByTxHash(
    db,
    candidates.map((fm) => fm.tx_hash),
  );

  let written = 0;
  let mintsIngested = 0;
  let poolLookupsFailed = 0;
  let poolLookupsDeferred = 0;
  let mintFeedsFailed = 0;
  let mintFeedsDeferred = 0;
  const eventTargets: GraduatedTarget[] = [];
  const newGraduations = new Set<string>();
  const now = Math.floor(Date.now() / 1000);
  // Collected through the loop and sent together below. Awaiting each upsert
  // inside the loop made the tick one sequential D1 round trip PER LAUNCH —
  // the same shape fetchStoredByTxHash exists to avoid on the read side, left
  // in place on the write side. The statements are unchanged and still
  // delta-guarded; only the number of trips to the database changes.
  const upserts: D1PreparedStatement[] = [];

  for (const fm of candidates) {
    // Pending rows can be judged immediately — their own block_index IS the
    // announcement block until the launch opens and it gets rewritten. Past
    // pending, the verdict needs the creation event (resolved below) and
    // stays NULL (undecided) until then; once decided it is never
    // recomputed here, only by the worklist pass, so a first-time decision
    // is never silently overwritten back to NULL on the next tick.
    const pendingVerdict = fm.status === "pending" ? isXcp69(fm, undefined) : null;

    // Capture the announcement block NOW, while the row still knows it. A
    // pending row's own block_index IS that block; the moment the launch
    // opens, Counterparty rewrites the field to the opening block and the
    // fact is gone from the listing forever. It used to be recorded only by
    // resolveUndecided, which a pending row never reaches — it already has a
    // verdict — so any launch this indexer first saw while pending kept a
    // NULL announce_block for life, and sorted as block 0 wherever age was
    // the measure. Unconfirmed rows carry the mempool sentinel, not a height.
    const announceBlock =
      fm.status === "pending" &&
      fm.block_index > 0 &&
      fm.block_index < MEMPOOL_BLOCK_INDEX
        ? fm.block_index
        : null;

    let poolXcpReserve: string | null = null;
    let poolTokenReserve: string | null = null;
    let poolXcpSats = 0;
    let hasPool = false;
    // True when the pool was asked about and the node would not say. The phase must then be left
    // exactly as it was: absence of a pool means the sale REFUNDED, so treating an unanswered
    // question as "no pool" rewrites a graduated launch as a failed one. That is not theoretical
    // -- SEISMONSTER had graduated with 529 XCP in its pool and was demoted to refunded, losing
    // its reserves from the site's market cap and pool totals along with it.
    let poolUnknown = false;
    const priorLaunch = storedByTxHash.get(fm.tx_hash) ?? null;
    // A closed launch already on record as refunded is never asked again. The
    // pool is created in the block that closes the fairminter, and `refunded`
    // is only ever written from a definitive "no such pool" (an unanswered
    // lookup keeps the prior phase, below), so asking again can only return
    // the same answer. It was the bulk of this tick's node traffic — every
    // refunded launch with a pool parameter, some 45 requests every five
    // minutes — and the reason the node's rate limit tripped mid-tick.
    if (
      fm.status === "closed" &&
      truthy(fm.pool_quantity) &&
      (reindexed || priorLaunch?.phase !== "refunded")
    ) {
      const lookup = recoveryPools
        ? recoveryPools.known
          ? { known: true as const, pool: recoveryPools.pools.get(fm.asset) ?? null }
          : recoveryPools
        : await fetchPool(fm.asset);
      poolUnknown = !lookup.known;
      if (!lookup.known) {
        if (lookup.deferred) poolLookupsDeferred++;
        else poolLookupsFailed++;
      }
      const pool = lookup.known ? lookup.pool : null;
      if (pool) {
        hasPool = true;
        const xcpIsA = pool.asset_a === "XCP";
        const xcpReserve = xcpIsA ? pool.reserve_a : pool.reserve_b;
        const tokenReserve = xcpIsA ? pool.reserve_b : pool.reserve_a;
        poolXcpReserve = String(xcpReserve);
        poolTokenReserve = String(tokenReserve);
        // Through big() rather than Number() straight off the wire: the
        // reserve arrives as a lossless string when it is large, and big()
        // is the one place that parsing is defined. Narrowing to a Number
        // afterwards is safe HERE and only here — this is an XCP balance, and
        // XCP's whole supply is ~2.6e14 satoshi, two orders below 2^53. A
        // token reserve would not survive the same treatment, which is why
        // pool_token_reserve stays a string.
        poolXcpSats = Number(big(xcpReserve));
      }
    }
    // An unanswered pool question keeps whatever was already believed. With nothing stored there
    // is nothing to keep, so the launch is skipped for this tick rather than recorded as a
    // failure it may not be -- the next tick will ask again.
    if (poolUnknown && !priorLaunch?.phase) {
      console.warn({ event: "pool_unknown_skipped", asset: fm.asset });
      continue;
    }
    const phase = poolUnknown ? priorLaunch!.phase : launchPhase(fm, hasPool);
    if (poolUnknown) {
      // Keep the reserves too. Blanking them would drop this launch out of market cap and pool
      // totals for as long as the node stays quiet.
      poolXcpReserve = priorLaunch!.pool_xcp_reserve ?? null;
      poolTokenReserve = priorLaunch!.pool_token_reserve ?? null;
      poolXcpSats = priorLaunch!.pool_xcp_sats ?? 0;
    }
    if (phase === "graduated" && priorLaunch?.phase !== "graduated") {
      newGraduations.add(fm.tx_hash);
    }

    // earned_quantity moves only when a new mint lands, and it's already in
    // hand from the /fairminters listing — free, no extra request. Reading
    // it back before deciding means an unchanged launch skips the fairmints
    // re-fetch and re-batch entirely, instead of re-paginating and
    // re-diffing its whole mint history every tick forever. Pre-fetched
    // above in one batched query, not one SELECT per candidate here.
    const stored = storedByTxHash.get(fm.tx_hash) ?? null;
    const earnedChanged =
      String(fm.earned_quantity ?? "") !== String(stored?.earned_quantity ?? "");

    let mints = stored?.mints ?? 0;
    let minters = stored?.minters ?? 0;
    let deferredFutureMints = false;
    if ((fm.status === "open" || fm.status === "closed") && (!stored || earnedChanged)) {
      let rawFairmints: Awaited<ReturnType<typeof fetchFairmints>>;
      try {
        rawFairmints = await fetchFairmints(fm.tx_hash);
      } catch (error) {
        if (error instanceof CounterpartyReadDeferred) mintFeedsDeferred++;
        else mintFeedsFailed++;
        // Keep this launch's old earned value so the next pass still knows
        // its mint history needs reading. Continue to reconcile earlier
        // committed mints instead of throwing away the whole pass's rollup.
        newGraduations.delete(fm.tx_hash);
        continue;
      }
      // Fence mint ingestion at this pass's verified `height`. If block H+1
      // mined mid-tick, accepting H+1 rows before `indexed_blocks` records H+1
      // would bypass reorg detection if H+1 is subsequently orphaned. Defer
      // any H+1 mints to the next tick and keep `earned_quantity` below the
      // H+1 total so the next pass still sees `earnedChanged === true`.
      const fairmints = rawFairmints.filter((m) => m.block_index <= height);
      deferredFutureMints = fairmints.length < rawFairmints.length;
      mints = fairmints.length;
      minters = new Set(fairmints.map((m) => m.source)).size;
      if (fairmints.length > 0) {
        // Counterparty's own list has no "since" filter, so the read above is
        // always the full history — that's a subrequest cost, not a D1 one.
        // The write is the one that must not repeat: without this guard,
        // every tick a launch mints would INSERT OR IGNORE its ENTIRE mint
        // history again, and D1 bills per row a statement TOUCHES (a
        // conflicting row still counts) — a launch with M mints so far would
        // cost an M-row write on every single tick it's still active, the
        // same "unconditional write over a full listing" shape that ran up
        // the prior project's bill. Only mints at or after the highest
        // block already on file are even candidates for insertion; the ones
        // already known are filtered out client-side before they ever reach
        // D1, not just de-duplicated by it. (`>=`, not `>`: multiple mints
        // can land in the boundary block, and OR IGNORE is what makes
        // re-checking that one block free.)
        const highWater = await one<{ max_block: number | null }>(
          db,
          `SELECT MAX(block_index) AS max_block FROM launch_mints WHERE launch_tx = ?1`,
          fm.tx_hash,
        );
        const sinceBlock = highWater?.max_block ?? -1;
        const candidates = fairmints.filter((m) => m.block_index >= sinceBlock);

        const stmt = db.prepare(
          `INSERT OR IGNORE INTO launch_mints
             (tx_hash, launch_tx, block_index, tx_index, source, earn_quantity, paid_quantity)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
        );
        const batch = candidates.map((m) =>
          stmt.bind(
            m.tx_hash,
            fm.tx_hash,
            m.block_index,
            // Ordering for mints that share a block — see migration 0013.
            // Coalesced because it is the one field here a pre-0013 row will
            // not have, and a null would make the tiebreak unorderable rather
            // than merely undecided.
            m.tx_index ?? 0,
            m.source,
            String(m.earn_quantity),
            String(m.paid_quantity),
          ),
        );
        const results = candidates.length > 0 ? await db.batch(batch) : [];
        // Only rows this statement actually inserted — a mint already on
        // file is never asked about again, so the fee lookup below runs
        // exactly once per mint for the lifetime of the launch.
        const newlyInserted = candidates.filter(
          (_, idx) => (results[idx]!.meta.rows_written ?? 0) > 0,
        );
        mintsIngested += newlyInserted.length;

        /**
         * The crown: this launch's most recent mint block.
         *
         * Costs nothing on a quiet tick. It is keyed off newlyInserted, which
         * is already computed above and is empty on almost every tick — the
         * common case runs no statement at all, not a statement that finds
         * nothing to do.
         *
         * The max comes from the rows just inserted rather than from a fresh
         * MAX() over launch_mints, so this adds no read either. That is sound
         * because launch_mints is append-only and the guard below is `<`:
         * the column only ever moves forward, so a batch that happens to land
         * entirely at or below the stored value writes nothing.
         *
         * Delta-guarded and by primary key, so this touches exactly one row
         * and only when the answer actually changed — D1 bills rows a
         * statement touches, and a conflicting row still counts.
         */
        if (newlyInserted.length > 0) {
          const newest = newlyInserted.reduce(
            (max, m) => (m.block_index > max ? m.block_index : max),
            -1,
          );

          // How many of this launch's mints are in that block, and the last of
          // them — the two halves of the tiebreak (migration 0013).
          //
          // Read back rather than counted from `newlyInserted`, because a
          // block can be ingested across two ticks: the high-water filter
          // above is `>=` precisely so the boundary block is re-checked, so
          // this batch is not necessarily all of it. Counting the batch would
          // undercount a block that arrived in pieces, and the count decides
          // who wears the crown.
          //
          // One indexed lookup on (launch_tx, block_index), reading only the
          // mints in a single block, and only on a tick that ingested
          // something — which is almost never.
          const tie = await one<{ n: number; ti: number | null }>(
            db,
            `SELECT COUNT(*) AS n, MAX(tx_index) AS ti
               FROM launch_mints
              WHERE launch_tx = ?1 AND block_index = ?2`,
            fm.tx_hash,
            newest,
          );

          await db
            .prepare(
              // Distinctness on all three, so a tick that re-reads the same
              // block writes nothing, and `<=` so this can only ever move the
              // crown forward. D1 bills rows a statement touches.
              `UPDATE launches
                  SET last_mint_block = ?1, last_mint_count = ?2, last_mint_tx_index = ?3
                WHERE tx_hash = ?4
                  AND (last_mint_block IS NULL OR last_mint_block <= ?1)
                  AND (last_mint_block IS NOT ?1
                       OR last_mint_count IS NOT ?2
                       OR last_mint_tx_index IS NOT ?3)`,
            )
            .bind(newest, tie?.n ?? newlyInserted.length, tie?.ti ?? 0, fm.tx_hash)
            .run();
        }

        // Concurrent, not sequential: a burst of new mints in one tick used
        // to pay for every fee lookup back-to-back (up to a 10s timeout
        // each), which could run the whole job past the lock's 110s lease
        // and let the next cron tick start concurrently. Capped batches keep
        // worst case bounded regardless of burst size.
        for (let i = 0; i < newlyInserted.length; i += FEE_LOOKUP_CONCURRENCY) {
          const slice = newlyInserted.slice(i, i + FEE_LOOKUP_CONCURRENCY);
          await Promise.all(
            slice.map(async (m) => {
              const fee = await fetchTxFee(m.tx_hash);
              if (fee) {
                await db
                  .prepare(
                    `UPDATE launch_mints SET fee_sats = ?1, weight_wu = ?2 WHERE tx_hash = ?3`,
                  )
                  .bind(fee.feeSats, fee.weightWu, m.tx_hash)
                  .run();
              }
            }),
          );
        }
      }
    }

    const earnedQuantity = deferredFutureMints
      ? (stored?.earned_quantity ?? null)
      : fm.earned_quantity === null
        ? null
        : String(fm.earned_quantity);
    const paidQuantity = deferredFutureMints
      ? (stored?.paid_quantity ?? null)
      : fm.paid_quantity === null
        ? null
        : String(fm.paid_quantity);
    const pendingConforming = pendingVerdict === null ? null : pendingVerdict ? 1 : 0;
    const needsUpsert =
      !stored ||
      stored.status !== fm.status ||
      stored.phase !== phase ||
      stored.earned_quantity !== earnedQuantity ||
      stored.paid_quantity !== paidQuantity ||
      stored.current_deadline_block !== fm.soft_cap_deadline_block ||
      stored.mints !== mints ||
      stored.minters !== minters ||
      stored.pool_xcp_reserve !== poolXcpReserve ||
      stored.pool_token_reserve !== poolTokenReserve ||
      stored.pool_xcp_sats !== poolXcpSats ||
      (pendingConforming !== null && stored.conforming === null) ||
      (announceBlock !== null && stored.announce_block === null) ||
      stored.conformance_version < CONFORMANCE_VERSION;

    if (needsUpsert) {
      const upsert = db
        .prepare(
          `INSERT INTO launches (
             tx_hash, tx_index, asset, asset_longname, source, divisible,
             start_block, end_block, price, quantity_by_price, hard_cap,
             soft_cap, pool_quantity, max_mint_per_tx, max_mint_per_address,
             premint_quantity, minted_asset_commission_int, burn_payment,
             lock_quantity, lock_description, lp_asset, description,
             conforming, conformance_version,
             status, phase, earned_quantity, paid_quantity,
             current_deadline_block, mints, minters,
             pool_xcp_reserve, pool_token_reserve, pool_xcp_sats,
             seen_at_block, updated_at, announce_block
           ) VALUES (
             ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15,
             ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ${CONFORMANCE_VERSION},
             ?24, ?25, ?26, ?27, ?28, ?29, ?30, ?31, ?32, ?33, ?34, ?35, ?36
           )
           ON CONFLICT(tx_hash) DO UPDATE SET
             status = excluded.status,
             phase = excluded.phase,
             earned_quantity = excluded.earned_quantity,
             paid_quantity = excluded.paid_quantity,
             current_deadline_block = excluded.current_deadline_block,
             mints = excluded.mints,
             minters = excluded.minters,
             pool_xcp_reserve = excluded.pool_xcp_reserve,
             pool_token_reserve = excluded.pool_token_reserve,
             pool_xcp_sats = excluded.pool_xcp_sats,
             seen_at_block = excluded.seen_at_block,
             updated_at = excluded.updated_at,
             -- A stale conformance_version means the standard's own predicate
             -- changed since this row was last judged: its old verdict is
             -- reopened to NULL so it re-enters resolveUndecided's worklist
             -- and gets judged fresh, rather than grandfathering a verdict the
             -- current predicate never actually produced.
             conforming = CASE
               WHEN ?23 IS NOT NULL THEN ?23
               WHEN launches.conformance_version < ${CONFORMANCE_VERSION} THEN NULL
               ELSE launches.conforming
             END,
             conformance_version = ${CONFORMANCE_VERSION},
             -- Write-once. The stored value came from the row while it was
             -- pending (or from the creation event); the incoming one is NULL
             -- for every non-pending row, and re-deriving it is impossible
             -- once Counterparty has rewritten block_index. COALESCE fills the
             -- gap and never clobbers a fact already known.
             announce_block = COALESCE(launches.announce_block, excluded.announce_block)
           WHERE launches.status IS NOT excluded.status
              OR launches.phase IS NOT excluded.phase
              OR launches.earned_quantity IS NOT excluded.earned_quantity
              OR launches.paid_quantity IS NOT excluded.paid_quantity
              OR launches.current_deadline_block IS NOT excluded.current_deadline_block
              OR launches.mints IS NOT excluded.mints
              OR launches.minters IS NOT excluded.minters
              OR launches.pool_xcp_reserve IS NOT excluded.pool_xcp_reserve
              OR launches.pool_token_reserve IS NOT excluded.pool_token_reserve
              OR launches.pool_xcp_sats IS NOT excluded.pool_xcp_sats
              OR (?23 IS NOT NULL AND launches.conforming IS NULL)
              OR (?36 IS NOT NULL AND launches.announce_block IS NULL)
              OR launches.conformance_version < ${CONFORMANCE_VERSION}`,
        )
        .bind(
          fm.tx_hash,
          fm.tx_index,
          fm.asset,
          fm.asset_longname,
          fm.source,
          fm.divisible ? 1 : 0,
          fm.start_block,
          fm.end_block,
          String(fm.price),
          String(fm.quantity_by_price),
          String(fm.hard_cap),
          String(fm.soft_cap),
          fm.pool_quantity === null ? null : String(fm.pool_quantity),
          String(fm.max_mint_per_tx),
          fm.max_mint_per_address === null ? null : String(fm.max_mint_per_address),
          String(fm.premint_quantity),
          fm.minted_asset_commission_int === null
            ? null
            : String(fm.minted_asset_commission_int),
          fm.burn_payment ? 1 : 0,
          fm.lock_quantity ? 1 : 0,
          fm.lock_description ? 1 : 0,
          fm.lp_asset,
          fm.description ?? null,
          pendingConforming,
          fm.status,
          phase,
          earnedQuantity,
          paidQuantity,
          fm.soft_cap_deadline_block,
          mints,
          minters,
          poolXcpReserve,
          poolTokenReserve,
          poolXcpSats,
          fm.status === "closed" ? fm.block_index : height,
          now,
          announceBlock,
        );
      upserts.push(upsert);
    }

    // Trades are only possible once a pool exists. The reserve moving proves
    // one happened, but the converse doesn't hold — a book-only fill moves no
    // reserve — so this flag is a fast-path hint, not the whole gate:
    // syncAssetEvents probes the book feed for quiet-pool assets itself.
    if (phase === "graduated" && pendingVerdict !== false) {
      eventTargets.push({
        asset: fm.asset,
        poolRevision: poolXcpReserve !== null && poolTokenReserve !== null
          ? JSON.stringify([poolXcpReserve, poolTokenReserve]) : null,
      });
    }
  }

  // Chunked for the same reason the mint inserts are: a batch is one implicit
  // transaction and D1 bounds how much one can carry, so the limit belongs on
  // the batch rather than on however many launches the chain happens to hold.
  // Rolling back a chunk is harmless here — every statement is an idempotent
  // upsert that the next tick, five minutes later, simply repeats.
  for (let i = 0; i < upserts.length; i += UPSERT_CHUNK) {
    const results = await db.batch(upserts.slice(i, i + UPSERT_CHUNK));
    written += results.filter((r) => (r.meta.rows_written ?? 0) > 0).length;
  }

  const eventProgress = { failed: 0, deferred: 0 };
  const eventsIngested = await syncAssetEvents(db, eventTargets, height, eventProgress);
  const announceProgress = { failed: 0, deferred: 0 };
  const resolved = await resolveUndecided(db, announceProgress);
  const announceBackfilled = await backfillAnnounceBlocks(db, announceProgress);
  const feesBackfilled = await backfillMissingFees(db);
  const descriptionsBackfilled = await backfillDisplayDescriptions(db, metadata);
  const launchPricesBackfilled = await backfillLaunchPrices(db, newGraduations);

  // Last, because it summarises everything above — and only when something
  // above could have changed the summary. On a quiet tick this is skipped
  // entirely, which is the whole reason materialising /v2/stats pays for
  // itself rather than just moving the cost from read time to write time.
  // A rollback marks `rollups_stale` so all three rebuild once after rows were
  // removed, without re-scanning all three on every partial recovery tick.
  const rollupsNeedRebuild = rolledBackThisTick
    || (await one<{ value: string }>(db, "SELECT value FROM chain_state WHERE key = ?1", ROLLUPS_STALE_KEY)) !== null;
  const stale = rollupsNeedRebuild || rollupIsStale({ mintsIngested, feesBackfilled, resolved });
  const rollup = stale ? await refreshRollup(db) : null;
  const behaviorStale = rollupsNeedRebuild || behaviorRollupIsStale({
    mintsIngested,
    eventsIngested,
    resolved,
    graduations: newGraduations.size,
  });
  const behaviorRollup = behaviorStale ? await refreshBehaviorRollup(db) : null;

  // Same shape and the same reason: the programme account is a fold over every
  // eligible mint, it does not depend on who is asking, and it was the largest
  // row reader on this database when every asker rebuilt it. Eligibility is
  // joined to `launches.conforming`, so a changed verdict counts as staleness
  // alongside new mints.
  const rewardsStale = rollupsNeedRebuild || rewardAccountsAreStale({
    mintsIngested,
    resolved,
    graduations: newGraduations.size,
  });
  const rewardRollup = rewardsStale ? await refreshRewardAccounts(db) : null;
  if (rollupsNeedRebuild) {
    await db.prepare("DELETE FROM chain_state WHERE key = ?1").bind(ROLLUPS_STALE_KEY).run();
  }

  let verified = true;
  try { await verifyLedgerTip(db,height); }
  catch (error) {
    verified = false;
    console.warn({event:"ledger_fence_failed",error:error instanceof Error ? error.message : String(error)});
  }
  const partial = !verified || poolLookupsFailed + poolLookupsDeferred + mintFeedsFailed + mintFeedsDeferred
    + eventProgress.failed + eventProgress.deferred + announceProgress.failed + announceProgress.deferred > 0;
  if (verified) await db.prepare("DELETE FROM chain_state WHERE key='pending_index_height'").run();
  if (!partial) await db.prepare("DELETE FROM chain_state WHERE key='ledger_recovery'").run();
  return {
    partial,
    paused: !verified,
    ledger_blocks_compared: ledger?.compared ?? 0,
    ledger_rolled_back_to: ledger?.rolled_back_to ?? null,
    ledger_check_failed: !verified,
    pool_lookups_failed: poolLookupsFailed,
    pool_lookups_deferred: poolLookupsDeferred,
    mint_feeds_failed: mintFeedsFailed,
    mint_feeds_deferred: mintFeedsDeferred,
    event_assets_failed: eventProgress.failed,
    event_assets_deferred: eventProgress.deferred,
    announce_reads_failed: announceProgress.failed,
    announce_reads_deferred: announceProgress.deferred,
    candidates: candidates.length,
    written,
    resolved,
    mints_ingested: mintsIngested,
    events_ingested: eventsIngested,
    announce_backfilled: announceBackfilled,
    fees_backfilled: feesBackfilled,
    descriptions_backfilled: descriptionsBackfilled,
    launch_prices_backfilled: launchPricesBackfilled,
    rollup_written: rollup
      ? rollup.totals_written + rollup.buckets_written
      : 0,
    behavior_written: behaviorRollup
      ? behaviorRollup.wallets_written + behaviorRollup.totals_written
      : 0,
    reward_accounts_written: rewardRollup
      ? rewardRollup.sources_written + rewardRollup.sources_removed
      : 0,
  };
}

/** A failed verification pauses the pass and preserves its recovery markers. */
async function checkLedgerSafely(db: D1Database): Promise<LedgerCheck | null> {
  try {
    return await checkLedger(db);
  } catch (error) {
    console.warn({
      event: "ledger_check_failed",
      error: error instanceof Error ? error.message : String(error),
    });
    return null;
  }
}

function pausedResult(): SyncResult {
  return {
    candidates: 0,
    written: 0,
    resolved: 0,
    mints_ingested: 0,
    events_ingested: 0,
    announce_backfilled: 0,
    fees_backfilled: 0,
    descriptions_backfilled: 0,
    launch_prices_backfilled: 0,
    rollup_written: 0,
    behavior_written: 0,
    reward_accounts_written: 0,
    paused: true,
    ledger_blocks_compared: 0,
    ledger_rolled_back_to: null,
    ledger_check_failed: false,
    partial: true,
    pool_lookups_failed: 0,
    pool_lookups_deferred: 0,
    mint_feeds_failed: 0,
    mint_feeds_deferred: 0,
    event_assets_failed: 0,
    event_assets_deferred: 0,
    announce_reads_failed: 0,
    announce_reads_deferred: 0,
  };
}

interface MissingLaunchPrice {
  tx_hash: string;
  last_mint_block: number | null;
  seen_at_block: number;
}

/**
 * Stamp the dollar baseline once, when the token's market launches.
 *
 * Graduation is the launch moment: the final mint closes the fairminter and
 * opens its pool. For a graduation observed on this tick, the live xcp.fun
 * XCP mark is the closest available point-in-time quote. Older rows use the
 * explorer's historical daily calendar on that exact block's UTC day.
 *
 * The worklist is intentionally self-draining. A normal tick does one indexed
 * empty lookup and no subrequests; only a missing row fetches price history
 * and its block timestamp. Failed sources leave NULL and retry later.
 */
async function backfillLaunchPrices(
  db: D1Database,
  newGraduations: Set<string>,
): Promise<number> {
  const missing = await q<MissingLaunchPrice>(
    db,
    `SELECT tx_hash, last_mint_block, seen_at_block
       FROM launches
      WHERE conforming = 1
        AND phase = 'graduated'
        AND launch_xcp_usd IS NULL
      ORDER BY tx_index
      LIMIT ?1`,
    WORKLIST_LIMIT,
  );
  if (missing.length === 0) return 0;

  const needsLive = missing.some((row) => newGraduations.has(row.tx_hash));
  const [history, liveXcpUsd, timed] = await Promise.all([
    fetchXcpUsdHistory(),
    needsLive ? fetchXcpUsd() : Promise.resolve(null),
    Promise.all(
      missing.map(async (row) => ({
        row,
        time: await fetchBlockTime(row.last_mint_block ?? row.seen_at_block),
      })),
    ),
  ]);

  const statements: D1PreparedStatement[] = [];
  for (const { row, time } of timed) {
    if (!time) continue;
    const historical = historicalXcpUsdAt(history, time);
    const xcpUsd =
      newGraduations.has(row.tx_hash) && liveXcpUsd
        ? liveXcpUsd
        : historical;
    if (!xcpUsd) continue;
    statements.push(
      db
        .prepare(
          `UPDATE launches
              SET launch_time = ?1, launch_xcp_usd = ?2
            WHERE tx_hash = ?3 AND launch_xcp_usd IS NULL`,
        )
        .bind(time, xcpUsd, row.tx_hash),
    );
  }
  if (statements.length === 0) return 0;
  const results = await db.batch(statements);
  return results.filter((result) => (result.meta.rows_written ?? 0) > 0).length;
}

/** Flatten prose before it enters a list response. The metadata writer already
 * caps descriptions at 2,000 characters; repeating that boundary here keeps
 * imported/plain-text launches from making the mirror unbounded. */
function displayDescription(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw.replace(/\s+/g, " ").trim().slice(0, DISPLAY_DESCRIPTION_MAX);
}

/**
 * Mirror creator prose once, in a bounded worklist that drains to empty.
 *
 * The on-chain description is often only a pointer to xcp.fun JSON. Browsers
 * should not fan out to that JSON for every card, and the API must never fetch
 * an issuer-controlled URL. Our own metadata is safe to read directly from
 * its R2 bucket; literal on-chain prose is already in hand; every other URL
 * resolves to the checked empty-string state. Transient R2 failures stay NULL
 * and retry on a later tick.
 *
 * An inscribed launch resolves to that same checked-empty state: its
 * description field holds content, not words — GENXSIXNINE's is 33 KB of an
 * HTML mint viewer — and mirroring the first 2,000 characters of that put
 * `<!doctype html><html lang="en">…` on the card, in the detail blockquote,
 * and in the og:description of every shared link. The owner writes real words
 * for those through the metadata editor instead, which updates this column
 * directly (see updateIndexedDescription in the web app).
 */
async function backfillDisplayDescriptions(
  db: D1Database,
  metadata: R2Bucket,
): Promise<number> {
  const missing = await q<{ tx_hash: string; asset: string; description: string | null }>(
    db,
    `SELECT tx_hash, asset, description FROM launches
      WHERE display_description IS NULL
      ORDER BY tx_index LIMIT ?1`,
    DESCRIPTION_BACKFILL_LIMIT,
  );
  if (missing.length === 0) return 0;

  let backfilled = 0;
  for (const row of missing) {
    const pointer = row.description?.trim() ?? "";
    let prose = "";
    // D1 stores the description but not the fairminter's mime_type, so the
    // shared classifier reads the shape of the bytes instead — the same
    // verdict the site reaches from the mime_type it still has in hand.
    const kind = classifyDescription(pointer);

    if (kind === "prose") {
      prose = displayDescription(pointer);
    } else if (kind === "url") {
      let url: URL;
      try {
        url = new URL(pointer);
      } catch {
        url = new URL(METADATA_ORIGIN);
      }
      if (url.origin === METADATA_ORIGIN && url.pathname.toLowerCase().endsWith(".json")) {
        try {
          // The public URL is only the provenance check. The object itself is
          // keyed by the indexed asset, so a launch cannot make us read some
          // other creator's JSON by pointing at a different xcp.fun path.
          const object = await metadata.get(`j/${row.asset.toUpperCase()}`);
          // Missing or malformed metadata is a settled absence. R2 errors are
          // the transient case and leave NULL for a later retry.
          if (object) {
            const meta = (await new Response(object.body).json().catch(() => null)) as {
              description?: unknown;
            } | null;
            prose = displayDescription(meta?.description);
          }
        } catch {
          continue;
        }
      }
    }

    const result = await db
      .prepare(
        `UPDATE launches SET display_description = ?1
          WHERE tx_hash = ?2 AND display_description IS NULL`,
      )
      .bind(prose, row.tx_hash)
      .run();
    if ((result.meta.rows_written ?? 0) > 0) backfilled += 1;
  }
  return backfilled;
}

async function readAnnounceFacts(txHash: string, progress: { failed: number; deferred: number }) {
  try {
    return await fetchAnnounceFacts(txHash);
  } catch (error) {
    if (error instanceof CounterpartyReadDeferred) progress.deferred++;
    else progress.failed++;
    // An unread creation event cannot change conformance. Leave it retryable
    // and finish the rollups for other launches already committed this pass.
    return null;
  }
}

/**
 * Repairs rows that opened before this indexer recorded their announcement
 * block — the historical shape of the bug fixed above.
 *
 * Pending rows are excluded deliberately: theirs arrives free with the next
 * upsert, so asking Counterparty about them would buy a subrequest for a fact
 * already in hand. What's left is the genuinely unrecoverable set — rows past
 * pending whose block_index has been rewritten — and only the creation event
 * still knows the answer.
 *
 * A one-time worklist that drains to empty and stays there, backed by a
 * partial index so the probe costs nothing once it has.
 */
async function backfillAnnounceBlocks(db: D1Database, progress: { failed: number; deferred: number }): Promise<number> {
  const missing = await q<{ tx_hash: string }>(
    db,
    `SELECT tx_hash FROM launches
      WHERE announce_block IS NULL AND status != 'pending'
      ORDER BY tx_index LIMIT ?1`,
    WORKLIST_LIMIT,
  );
  if (missing.length === 0) return 0;

  let repaired = 0;
  for (const row of missing) {
    const facts = await readAnnounceFacts(row.tx_hash, progress);
    if (!facts) continue;
    const { announceBlock, originalDeadline } = facts;
    if (announceBlock === null) continue; // event not visible yet — ask again next tick

    // The verdict is left exactly as it stands. It was reached from this same
    // launch's own pending row, where block_index WAS the announcement block,
    // so re-deriving it here could only reproduce the same answer at the cost
    // of reconstructing the whole record. This pass restores a missing fact;
    // it does not re-judge conformance.
    const res = await db
      .prepare(
        `UPDATE launches
            SET announce_block = ?1,
                original_deadline = COALESCE(original_deadline, ?2),
                updated_at = ?3
          WHERE tx_hash = ?4 AND announce_block IS NULL`,
      )
      .bind(announceBlock, originalDeadline, Math.floor(Date.now() / 1000), row.tx_hash)
      .run();
    if ((res.meta.rows_written ?? 0) > 0) repaired += 1;
  }
  return repaired;
}

/** A mint's fee lookup normally happens exactly once, the tick it's first
 *  inserted (see above) — but a single transient mempool.space failure used
 *  to leave it NULL forever, which the site had to caveat in its own UI
 *  ("6 of 8 known") rather than just show a real number. Retrying a small,
 *  bounded batch every tick means a miss self-heals within a few minutes
 *  instead of needing a one-off manual backfill ever again. */
async function backfillMissingFees(db: D1Database): Promise<number> {
  const missing = await q<{ tx_hash: string }>(
    db,
    `SELECT tx_hash FROM launch_mints WHERE fee_sats IS NULL LIMIT ?1`,
    FEE_BACKFILL_LIMIT,
  );
  if (missing.length === 0) return 0;

  let backfilled = 0;
  for (let i = 0; i < missing.length; i += FEE_LOOKUP_CONCURRENCY) {
    const slice = missing.slice(i, i + FEE_LOOKUP_CONCURRENCY);
    const results = await Promise.all(
      slice.map(async (row) => {
        const fee = await fetchTxFee(row.tx_hash);
        if (!fee) return false;
        await db
          .prepare(`UPDATE launch_mints SET fee_sats = ?1, weight_wu = ?2 WHERE tx_hash = ?3`)
          .bind(fee.feeSats, fee.weightWu, row.tx_hash)
          .run();
        return true;
      }),
    );
    backfilled += results.filter(Boolean).length;
  }
  return backfilled;
}

/** Rows whose parameters match but whose timing verdict is still unknown —
 *  each is asked about exactly once, ever, and drops out of this worklist
 *  the moment it's answered. */
async function resolveUndecided(db: D1Database, progress: { failed: number; deferred: number }): Promise<number> {
  const undecided = await db
    .prepare(
      `SELECT tx_hash, asset, source, divisible, start_block, end_block, price,
              quantity_by_price, hard_cap, soft_cap, pool_quantity,
              max_mint_per_tx, max_mint_per_address, premint_quantity,
              minted_asset_commission_int, burn_payment, lock_quantity,
              lock_description, lp_asset, description, status,
              current_deadline_block
       FROM launches WHERE conforming IS NULL ORDER BY tx_index LIMIT ?1`,
    )
    .bind(WORKLIST_LIMIT)
    .all<{
      tx_hash: string;
      asset: string;
      source: string;
      divisible: number;
      start_block: number;
      end_block: number;
      price: string;
      quantity_by_price: string;
      hard_cap: string;
      soft_cap: string;
      pool_quantity: string | null;
      max_mint_per_tx: string;
      max_mint_per_address: string | null;
      premint_quantity: string;
      minted_asset_commission_int: string | null;
      burn_payment: number;
      lock_quantity: number;
      lock_description: number;
      lp_asset: string | null;
      description: string | null;
      status: string;
      current_deadline_block: number;
    }>();

  let resolved = 0;
  for (const row of undecided.results) {
    const facts = await readAnnounceFacts(row.tx_hash, progress);
    if (!facts) continue;
    const { announceBlock, originalDeadline } = facts;
    if (announceBlock === null) continue; // not confirmed yet — ask again next tick

    // Reconstructed straight from the stored columns — this is a non-pending
    // row (pending ones are decided in the main pass and never reach this
    // worklist), so block_index/confirmed are irrelevant to the predicate;
    // only announceBlock (passed explicitly below) matters for timing.
    const fm: Fairminter = {
      tx_hash: row.tx_hash,
      tx_index: 0,
      block_index: 0,
      source: row.source,
      asset: row.asset,
      asset_longname: null,
      description: row.description ?? "",
      price: row.price,
      quantity_by_price: row.quantity_by_price,
      hard_cap: row.hard_cap,
      soft_cap: row.soft_cap,
      soft_cap_deadline_block: row.current_deadline_block,
      start_block: row.start_block,
      end_block: row.end_block,
      burn_payment: Boolean(row.burn_payment),
      max_mint_per_tx: row.max_mint_per_tx,
      max_mint_per_address: row.max_mint_per_address,
      premint_quantity: row.premint_quantity,
      minted_asset_commission_int: row.minted_asset_commission_int,
      lock_description: Boolean(row.lock_description),
      lock_quantity: Boolean(row.lock_quantity),
      divisible: Boolean(row.divisible),
      pool_quantity: row.pool_quantity,
      lp_asset: row.lp_asset,
      status: row.status,
      earned_quantity: null,
      paid_quantity: null,
    };

    const conforming =
      isXcp69(fm, announceBlock) &&
      (row.status !== "closed" || windowIsExact(fm, originalDeadline));

    await db
      .prepare(
        `UPDATE launches
         SET announce_block = ?1, original_deadline = ?2, conforming = ?3, updated_at = ?4
         WHERE tx_hash = ?5 AND conforming IS NULL`,
      )
      .bind(announceBlock, originalDeadline, conforming ? 1 : 0, Math.floor(Date.now() / 1000), row.tx_hash)
      .run();
    resolved += 1;
  }
  return resolved;
}
