import { q } from "#api/db";
import {
  fetchAllAssetDestructions,
  fetchAllAddressReceives,
  fetchAddressReceives,
  fetchAssetDestructions,
  type CpAddressReceive,
  type CpAssetDestructionEvent,
} from "#api/integrations/counterparty";
import {
  lpBurned,
  tokenBurned,
  type Announcement,
} from "#api/telegram/format";
export const COUNTERPARTY_BURN_ADDRESS = "1CounterpartyXXXXXXXXXXXXXXXUWLpVr";
const CURSOR_KEY = "telegram_burn_receive_tx_index";
const DESTRUCTION_CURSOR_KEY = "telegram_asset_destruction_event_index";
// Versioned because v1 incorrectly seeded from this address's live balance,
// while v2 included SENDs but missed explicit ASSET_DESTRUCTION events.
const SUPPLY_SEED_KEY = "burned_supply_from_chain_events_seeded";
/** Set by a ledger rollback (indexer/ledger.ts) to the first block it removed.
 *  Both cursors are Core indexes that a re-parse hands out again from the
 *  fork, so the scan cannot trust them past it: it re-reads by block instead,
 *  and then resets both cursors to what it found. */
export const BURN_RESCAN_KEY = "telegram_burn_rescan_from_block";
const PAGE_SIZE = 100;
const MAX_PAGES = 20;
// A post-rollback rescan may span weeks of chain-wide destructions; use
// Counterparty's 1,000-row page size and the same 50-page ceiling as
// fetchAllAssetDestructions so recovery cannot permanently wedge.
const RESCAN_PAGE_SIZE = 1_000;
const MAX_RESCAN_PAGES = 50;

export interface BurnAnnouncement {
  key: string;
  block: number;
  a: Announcement;
}

export interface BurnScan {
  announcements: BurnAnnouncement[];
  /** Persist only after every matching message has reached the durable queue. */
  nextCursor: number | null;
  nextDestructionCursor: number | null;
  seeded: boolean;
  /** The block a rollback asked this scan to re-read from, or null on a
   *  normal scan. Passed back to advanceBurnCursor, which clears it. */
  rescanFrom: number | null;
}

/**
 * Newest-first pages until `reached` says a row is already covered. Rows past
 * it are handed to `take`; the page bound keeps a runaway feed from spinning.
 */
async function readBack<T>(
  fetchPage: (cursor: number | undefined) => Promise<{ result: T[]; next_cursor: number | null }>,
  reached: (row: T) => boolean,
  take: (row: T) => void,
  what: string,
  maxPages = MAX_PAGES,
): Promise<void> {
  let cursor: number | undefined;
  for (let pageNumber = 0; pageNumber < maxPages; pageNumber++) {
    const page = await fetchPage(cursor);
    let done = false;
    for (const row of page.result) {
      if (reached(row)) {
        done = true;
        continue;
      }
      take(row);
    }
    if (done || page.next_cursor === null) return;
    cursor = page.next_cursor;
  }
  throw new Error(`${what} pagination exceeded safety limit; cursor not advanced`);
}

const txIndex = (row: CpAddressReceive) => Number(row.tx_index);
const burnKey = (row: CpAddressReceive) =>
  `burn:${row.tx_hash}:${row.msg_index}:${row.asset}`;

interface IndexedBurn {
  key: string;
  tx_hash: string;
  tx_index: number;
  msg_index: number;
  block_index: number;
  source: string;
  destination: string;
  asset: string;
  quantity: number | string;
}

const sendBurn = (row: CpAddressReceive): IndexedBurn => ({
  key: burnKey(row),
  tx_hash: row.tx_hash,
  tx_index: row.tx_index,
  msg_index: row.msg_index,
  block_index: row.block_index,
  source: row.source,
  destination: row.destination,
  asset: row.asset,
  quantity: row.quantity,
});

const destructionBurn = (row: CpAssetDestructionEvent): IndexedBurn => ({
  key: `destroy:${row.event_index}:${row.params.asset}`,
  tx_hash: row.params.tx_hash || row.tx_hash || `event:${row.event_index}`,
  tx_index: row.params.tx_index,
  // event_index is globally unique and preserves deterministic ordering.
  msg_index: row.event_index,
  block_index: row.params.block_index,
  source: row.params.source,
  destination: COUNTERPARTY_BURN_ADDRESS,
  asset: row.params.asset,
  quantity: row.params.quantity,
});

async function recordBurns(db: D1Database, rows: IndexedBurn[]): Promise<void> {
  if (rows.length === 0) return;
  const insert = db.prepare(
    `INSERT OR IGNORE INTO token_burns
       (key, tx_hash, tx_index, msg_index, block_index, source, destination, asset, quantity)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  );
  // D1 batches are deliberately kept small. A normal run is one row; this
  // bound also makes recovery after a long outage predictable.
  for (let i = 0; i < rows.length; i += 50) {
    await db.batch(
      rows.slice(i, i + 50).map((row) =>
        insert.bind(
          row.key,
          row.tx_hash,
          row.tx_index,
          row.msg_index,
          row.block_index,
          row.source,
          row.destination,
          row.asset,
          String(row.quantity),
        ),
      ),
    );
  }
}

/** Replace indexed launches' burn amounts with confirmed SENDs to the
 * canonical address plus explicit ASSET_DESTRUCTION events recorded for that
 * incarnation. A canonical-address balance is not evidence of either.
 *
 * Delta-guarded so unchanged rows incur zero D1 writes, and optionally scoped
 * to the specific assets touched by the current scan. */
export async function reconcileBurnedSupply(
  db: D1Database,
  assets?: string[],
): Promise<void> {
  // Keep the sum inside SQLite's exact int64 arithmetic. The tx-index clause
  // matters when a ticker is relaunched: burns that cleared the old issuance
  // cannot reduce the new launch's 100M supply.
  if (assets !== undefined) {
    const unique = [...new Set(assets)];
    for (let i = 0; i < unique.length; i += 50) {
      const chunk = unique.slice(i, i + 50);
      const placeholders = chunk.map((_, n) => `?${n + 1}`).join(", ");
      await db
        .prepare(
          `UPDATE launches
              SET burned_quantity = totals.next_burned
             FROM (
               SELECT l.tx_hash,
                      CAST(COALESCE((
                        SELECT SUM(CAST(b.quantity AS INTEGER))
                          FROM token_burns b
                         WHERE b.asset = l.asset
                           AND b.tx_index > l.tx_index
                      ), 0) AS TEXT) AS next_burned
                 FROM launches l
                WHERE l.asset IN (${placeholders})
             ) AS totals
            WHERE launches.tx_hash = totals.tx_hash
              AND launches.burned_quantity IS NOT totals.next_burned`,
        )
        .bind(...chunk)
        .run();
    }
  } else {
    await db
      .prepare(
        `UPDATE launches
            SET burned_quantity = totals.next_burned
           FROM (
             SELECT l.tx_hash,
                    CAST(COALESCE((
                      SELECT SUM(CAST(b.quantity AS INTEGER))
                        FROM token_burns b
                       WHERE b.asset = l.asset
                         AND b.tx_index > l.tx_index
                    ), 0) AS TEXT) AS next_burned
               FROM launches l
           ) AS totals
          WHERE launches.tx_hash = totals.tx_hash
            AND launches.burned_quantity IS NOT totals.next_burned`,
      )
      .run();
  }
  await db
    .prepare(
      `INSERT INTO chain_state (key, value) VALUES (?1, '1')
       ON CONFLICT(key) DO UPDATE SET value = '1'
       WHERE chain_state.value IS NOT '1'`,
    )
    .bind(SUPPLY_SEED_KEY)
    .run();
}

export const isConfirmedBurnSend = (row: CpAddressReceive): boolean => {
  if (
    row.destination !== COUNTERPARTY_BURN_ADDRESS ||
    row.status !== "valid" ||
    row.send_type !== "send"
  ) {
    return false;
  }
  try {
    return BigInt(String(row.quantity)) > 0n;
  } catch {
    return false;
  }
};

export const isConfirmedAssetDestruction = (
  row: CpAssetDestructionEvent,
): boolean => {
  if (
    row.event !== "ASSET_DESTRUCTION" ||
    row.params.status !== "valid" ||
    // Counterparty emits an ASSET_DESTRUCTION with this protocol tag when a
    // fairminter misses its soft cap. That is automatic failed-mint cleanup,
    // already covered by the refunded launch announcement, not a holder burn.
    row.params.tag.trim().toLowerCase() === "soft cap not reached" ||
    row.params.asset.length === 0 ||
    !Number.isFinite(Number(row.params.tx_index))
  ) {
    return false;
  }
  try {
    return BigInt(String(row.params.quantity)) > 0n;
  } catch {
    return false;
  }
};

interface CoveredBurn {
  launchAsset: string;
  kind: "token" | "lp";
}

/** Match both sides explicitly. Numeric asset names are not enough to prove
 * something is an LP; launches.lp_asset is the protocol relationship that
 * lets us announce the burn as locked liquidity for the right launch. */
async function coveredBurns(
  db: D1Database,
  assets: string[],
): Promise<Map<string, CoveredBurn>> {
  const covered = new Map<string, CoveredBurn>();
  for (let i = 0; i < assets.length; i += 50) {
    const chunk = assets.slice(i, i + 50);
    const wanted = new Set(chunk);
    const assetPlaceholders = chunk.map((_, n) => `?${n + 1}`).join(", ");
    const lpPlaceholders = chunk
      .map((_, n) => `?${chunk.length + n + 1}`)
      .join(", ");
    const rows = await q<{ asset: string; lp_asset: string | null }>(
      db,
      `SELECT asset, lp_asset
         FROM launches
        WHERE conforming = 1
          AND (asset IN (${assetPlaceholders}) OR lp_asset IN (${lpPlaceholders}))`,
      ...chunk,
      ...chunk,
    );
    for (const row of rows) {
      if (wanted.has(row.asset)) {
        covered.set(row.asset, { launchAsset: row.asset, kind: "token" });
      }
      if (row.lp_asset && wanted.has(row.lp_asset) && !covered.has(row.lp_asset)) {
        covered.set(row.lp_asset, { launchAsset: row.asset, kind: "lp" });
      }
    }
  }
  return covered;
}

/** One-time history seed for supply math. This records both genuine SENDs and
 * explicit destroy messages without replaying old announcements to Telegram. */
async function seedBurnEvents(db: D1Database): Promise<void> {
  const validSends = (await fetchAllAddressReceives(COUNTERPARTY_BURN_ADDRESS))
    .filter(isConfirmedBurnSend);
  const validDestructions = (await fetchAllAssetDestructions())
    .filter(isConfirmedAssetDestruction);
  const assets = [...new Set([
    ...validSends.map((row) => row.asset),
    ...validDestructions.map((row) => row.params.asset),
  ])];
  const covered = assets.length > 0
    ? await coveredBurns(db, assets)
    : new Map<string, CoveredBurn>();
  await recordBurns(
    db,
    [
      ...validSends
        .filter((row) => covered.get(row.asset)?.kind === "token")
        .map(sendBurn),
      ...validDestructions
        // LP destruction is routine during pool withdrawal. It neither burns
        // launch-token supply nor proves the remaining liquidity is locked.
        .filter((row) => covered.get(row.params.asset)?.kind === "token")
        .map(destructionBurn),
    ],
  );
  await reconcileBurnedSupply(db);
}

/** Find newly confirmed supply reductions: launch-token SENDs to the canonical
 * address and explicit Counterparty destroy messages. LP SENDs remain a
 * distinct liquidity-lock announcement; routine LP destructions are ignored. */
export async function scanBurnReceives(db: D1Database): Promise<BurnScan> {
  const state = await q<{ key: string; value: string }>(
    db,
    `SELECT key, value FROM chain_state WHERE key IN (?1, ?2, ?3, ?4)`,
    CURSOR_KEY,
    DESTRUCTION_CURSOR_KEY,
    SUPPLY_SEED_KEY,
    BURN_RESCAN_KEY,
  );
  const states = new Map(state.map((row) => [row.key, row.value]));
  const receiveValue = states.get(CURSOR_KEY);
  const receiveStored = receiveValue === undefined ? null : Number(receiveValue);
  const destructionValue = states.get(DESTRUCTION_CURSOR_KEY);
  const destructionStored = destructionValue === undefined
    ? null
    : Number(destructionValue);
  const rescanValue = states.get(BURN_RESCAN_KEY);
  const rescanFrom = rescanValue === undefined ? null : Number(rescanValue);
  let reconciled = false;
  if (states.get(SUPPLY_SEED_KEY) !== "1") {
    await seedBurnEvents(db);
    reconciled = true;
  }

  const pageSize = rescanFrom !== null ? RESCAN_PAGE_SIZE : PAGE_SIZE;
  const maxPages = rescanFrom !== null ? MAX_RESCAN_PAGES : MAX_PAGES;

  // Two one-row probes are the entire foreign read on a normal quiet tick.
  const latestReceives = await fetchAddressReceives(COUNTERPARTY_BURN_ADDRESS, 1);
  const latestReceive = latestReceives.result[0];
  let nextCursor = receiveStored;
  const freshSends = new Map<string, CpAddressReceive>();
  const receivePage = (cursor: number | undefined) =>
    fetchAddressReceives(COUNTERPARTY_BURN_ADDRESS, pageSize, cursor);
  const takeSend = (row: CpAddressReceive) => {
    freshSends.set(`${row.tx_hash}:${row.msg_index}:${row.asset}`, row);
  };
  if (latestReceive) {
    const newest = txIndex(latestReceive);
    if (rescanFrom !== null) {
      // After a rollback the node's newest row is the cursor, even below the
      // old one: the old one may number a transaction that no longer exists.
      nextCursor = newest;
      await readBack(
        receivePage,
        (row) => row.block_index < rescanFrom,
        takeSend,
        "Burn receive",
        maxPages,
      );
    } else {
      nextCursor = newest > (receiveStored ?? -1) ? newest : receiveStored;
      if (receiveStored !== null && newest > receiveStored) {
        await readBack(
          receivePage,
          (row) => txIndex(row) <= receiveStored,
          takeSend,
          "Burn receive",
          maxPages,
        );
      }
    }
  }

  const latestDestructions = await fetchAssetDestructions(1);
  const latestDestruction = latestDestructions.result[0];
  let nextDestructionCursor = destructionStored;
  const freshDestructions = new Map<number, CpAssetDestructionEvent>();
  const destructionPage = (cursor: number | undefined) => fetchAssetDestructions(pageSize, cursor);
  const takeDestruction = (row: CpAssetDestructionEvent) => {
    freshDestructions.set(row.event_index, row);
  };
  if (latestDestruction) {
    const newest = latestDestruction.event_index;
    if (rescanFrom !== null) {
      nextDestructionCursor = newest;
      await readBack(
        destructionPage,
        (row) => row.block_index < rescanFrom,
        takeDestruction,
        "Asset destruction",
        maxPages,
      );
    } else {
      nextDestructionCursor = newest > (destructionStored ?? -1)
        ? newest
        : destructionStored;
      if (destructionStored !== null && newest > destructionStored) {
        await readBack(
          destructionPage,
          (row) => row.event_index <= destructionStored,
          takeDestruction,
          "Asset destruction",
          maxPages,
        );
      }
    }
  }

  const validSends = [...freshSends.values()].filter(isConfirmedBurnSend);
  const validDestructions = [...freshDestructions.values()]
    .filter(isConfirmedAssetDestruction);
  const assets = [...new Set([
    ...validSends.map((row) => row.asset),
    ...validDestructions.map((row) => row.params.asset),
  ])];
  const covered = assets.length > 0
    ? await coveredBurns(db, assets)
    : new Map<string, CoveredBurn>();

  validSends.sort((a, b) => txIndex(a) - txIndex(b) || a.msg_index - b.msg_index);
  const matchingSends = validSends.flatMap((row) => {
    const match = covered.get(row.asset);
    return match ? [{ row, match }] : [];
  });
  validDestructions.sort((a, b) =>
    a.params.tx_index - b.params.tx_index || a.event_index - b.event_index
  );
  const matchingDestructions = validDestructions.filter(
    (row) => covered.get(row.params.asset)?.kind === "token",
  );
  // /activity's burn count is a circulating-supply measure. LP SENDs can be
  // announced as locks but are excluded; LP destroys from withdrawals are
  // neither supply burns nor locks and are ignored entirely.
  const tokenBurns: IndexedBurn[] = [
    ...matchingSends
    .filter(({ match }) => match.kind === "token")
      .map(({ row }) => sendBurn(row)),
    ...matchingDestructions.map(destructionBurn),
  ];
  await recordBurns(db, tokenBurns);
  if (tokenBurns.length > 0 && !reconciled) {
    await reconcileBurnedSupply(db, tokenBurns.map((row) => row.asset));
  }
  const announcements: BurnAnnouncement[] = [
    ...matchingSends.map(({ row, match }) => ({
      key: burnKey(row),
      block: row.block_index,
      a: match.kind === "lp"
        ? lpBurned({
            asset: match.launchAsset,
            lpRaw: BigInt(String(row.quantity)),
            source: row.source,
            txHash: row.tx_hash,
          })
        : tokenBurned({
            asset: match.launchAsset,
            tokenRaw: BigInt(String(row.quantity)),
            source: row.source,
            txHash: row.tx_hash,
          }),
    })),
    ...matchingDestructions.map((row) => ({
      key: destructionBurn(row).key,
      block: row.params.block_index,
      a: tokenBurned({
        asset: row.params.asset,
        tokenRaw: BigInt(String(row.params.quantity)),
        source: row.params.source,
        txHash: row.params.tx_hash,
        method: "destroy",
      }),
    })),
  ];

  return {
    announcements,
    nextCursor,
    nextDestructionCursor,
    seeded: receiveStored === null && destructionStored === null,
    rescanFrom,
  };
}

/** Monotonic even if a retry races another caller after durable acceptance,
 * except after a rollback's rescan (`rescanFrom`): its cursors are the node's
 * newest and may sit below the old ones. Those writes and the marker's
 * removal are one batch, and the marker goes only if it still names the block
 * this scan re-read from, so a second rollback in between is not forgotten. */
export async function advanceBurnCursor(
  db: D1Database,
  nextCursor: number | null,
  nextDestructionCursor?: number | null,
  rescanFrom: number | null = null,
): Promise<void> {
  const guard = rescanFrom === null
    ? `
       WHERE CAST(excluded.value AS INTEGER) > CAST(chain_state.value AS INTEGER)`
    : "";
  const statements: D1PreparedStatement[] = [];
  if (nextCursor !== null) {
    statements.push(db.prepare(
      `INSERT INTO chain_state (key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value${guard}`,
    ).bind(CURSOR_KEY, String(nextCursor)));
  }
  if (nextDestructionCursor !== undefined && nextDestructionCursor !== null) {
    statements.push(db.prepare(
      `INSERT INTO chain_state (key, value) VALUES (?1, ?2)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value${guard}`,
    ).bind(DESTRUCTION_CURSOR_KEY, String(nextDestructionCursor)));
  }
  if (rescanFrom !== null) {
    statements.push(
      db.prepare(`DELETE FROM chain_state WHERE key = ?1 AND value = ?2`)
        .bind(BURN_RESCAN_KEY, String(rescanFrom)),
    );
  }
  if (statements.length > 0) await db.batch(statements);
}
