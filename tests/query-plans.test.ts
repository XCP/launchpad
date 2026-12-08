import { DatabaseSync } from "node:sqlite";
import { readFileSync, readdirSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";

/**
 * What SQLite actually does with the reads that run most often.
 *
 * A query whose results are right and whose plan is wrong looks fine in every
 * other test and shows up only as a bill. This one applies the real migration
 * history to a real SQLite and asserts the plan, so an index that gets dropped,
 * renamed, or ordered differently fails here rather than in production D1 a day
 * later.
 *
 * The reads pinned below were the ones production insights named. `USE TEMP
 * B-TREE FOR ORDER BY` is the specific thing being kept out: it means every row
 * matching the WHERE is read and sorted before LIMIT takes its slice, so the
 * work grows with the phase instead of with the page.
 */

const MIGRATIONS = fileURLToPath(new URL("../apps/api/migrations", import.meta.url));

let db: DatabaseSync;

beforeAll(() => {
  db = new DatabaseSync(":memory:");
  for (const file of readdirSync(MIGRATIONS).filter((f) => f.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(MIGRATIONS, file), "utf8"));
  }
});

/** The plan for one statement, as the lines SQLite prints. */
function plan(sql: string, ...params: (string | number)[]): string[] {
  return db
    .prepare(`EXPLAIN QUERY PLAN ${sql}`)
    .all(...params)
    .map((row) => String((row as { detail: string }).detail));
}

describe("listing a phase by soonest start", () => {
  // The ordering listLaunchPage uses for `scheduled`, and the sort key
  // SORT_SQL.soonest names. Production: 2,141 runs a day, 128,430 rows read,
  // efficiency 0.19 — about sixty rows read to return eleven.
  const SQL = `SELECT tx_hash, asset, phase, start_block, tx_index FROM launches
     WHERE conforming = 1 AND phase = ?1
     ORDER BY start_block ASC, tx_index DESC
     LIMIT ?2 OFFSET ?3`;

  it("seeks the phase rather than sorting it", () => {
    const detail = plan(SQL, "scheduled", 12, 0);
    expect(detail.join(" | ")).toContain("idx_launches_soonest");
  });

  it("builds no temp b-tree, so the cost follows the page and not the phase", () => {
    const detail = plan(SQL, "scheduled", 12, 0);
    expect(detail.some((line) => line.includes("TEMP B-TREE"))).toBe(false);
  });

  it("still seeks on a deep page", () => {
    // OFFSET makes SQLite walk what it skips, which is a real cost but a
    // smaller one than sorting the phase. What matters is that it is still a
    // seek down the index rather than a sort of everything.
    const detail = plan(SQL, "minting", 12, 240);
    expect(detail.join(" | ")).toContain("idx_launches_soonest");
    expect(detail.some((line) => line.includes("TEMP B-TREE"))).toBe(false);
  });
});

describe("the tradeable set", () => {
  // listTradeableAssets: the swap and limit pages' token list, read once per
  // render instead of being re-derived from a public Counterparty node.
  const SQL = `SELECT asset, pool_xcp_sats FROM launches
     WHERE conforming = 1 AND phase = 'graduated' AND pool_xcp_sats > 0
     ORDER BY pool_xcp_sats DESC`;

  it("seeks conforming graduated rows rather than scanning the table", () => {
    const detail = plan(SQL);
    expect(detail.join(" | ")).toMatch(/SEARCH launches USING (COVERING )?INDEX/);
    expect(detail.some((line) => line.includes("SCAN launches"))).toBe(false);
  });

  it("sorts only the rows it found", () => {
    // A temp b-tree is acceptable here and nowhere else on this table: the set
    // is the graduated launches, which is bounded and small, and no index can
    // order by pool depth without being rewritten on every pool change.
    const detail = plan(SQL);
    expect(detail.join(" | ")).toContain("idx_launches_listed");
  });
});

describe("the indexes these plans depend on", () => {
  it("exist under the names the plans name", () => {
    const names = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'launches'`)
      .all()
      .map((row) => String((row as { name: string }).name));

    expect(names).toContain("idx_launches_soonest");
    expect(names).toContain("idx_launches_listed");
    expect(names).toContain("idx_launches_rank");
  });

  it("keeps the soonest index partial, so non-conforming rows stay out of it", () => {
    const sql = String(
      (
        db
          .prepare(`SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_launches_soonest'`)
          .get() as { sql: string }
      ).sql,
    );
    expect(sql).toContain("WHERE conforming = 1");
  });
});

describe("burned supply reconciliation and activity totals plans", () => {
  it("uses the covering asset/tx index on token_burns instead of a full table scan", () => {
    const detail = plan(
      `SELECT l.tx_hash,
              CAST(COALESCE((
                SELECT SUM(CAST(b.quantity AS INTEGER))
                  FROM token_burns b
                 WHERE b.asset = l.asset
                   AND b.tx_index > l.tx_index
              ), 0) AS TEXT) AS next_burned
         FROM launches l
        WHERE l.asset IN (?1)`,
      "FEWGOODMAN",
    );
    expect(detail.join(" | ")).toContain("idx_token_burns_asset_tx");
    expect(detail.some((line) => line.includes("SCAN b"))).toBe(false);
  });

  it("materializes eligible mints once in activityTotals rather than re-joining per scalar subquery", () => {
    const detail = plan(
      `WITH eligible AS MATERIALIZED (
         SELECT m.source, m.paid_quantity, m.fee_sats
           FROM launch_mints m
           JOIN launches l ON l.tx_hash = m.launch_tx AND l.conforming = 1
       ),
       agg AS (
         SELECT COUNT(*) AS mints,
                COUNT(DISTINCT source) AS minters,
                CAST(COALESCE(SUM(CAST(paid_quantity AS INTEGER)), 0) AS INTEGER) AS paid_xcp,
                CAST(COALESCE(SUM(fee_sats), 0) AS INTEGER) AS fee_sats,
                COUNT(fee_sats) AS fee_samples
           FROM eligible
       ),
       ranked_fees AS (
         SELECT fee_sats,
                ROW_NUMBER() OVER (ORDER BY fee_sats) AS rn,
                COUNT(*) OVER () AS n
           FROM eligible
          WHERE fee_sats IS NOT NULL
       )
       SELECT agg.mints, agg.minters, agg.paid_xcp, agg.fee_sats, agg.fee_samples,
              COALESCE((SELECT CAST(AVG(fee_sats) AS INTEGER) FROM ranked_fees WHERE rn IN ((n + 1) / 2, (n + 2) / 2)), 0) AS median_fee_sats
         FROM agg`,
    );
    expect(detail.some((line) => line.includes("MATERIALIZE eligible"))).toBe(true);
    const launchMintsScans = detail.filter((line) => line.includes("launch_mints"));
    expect(launchMintsScans).toHaveLength(1);
  });
});
