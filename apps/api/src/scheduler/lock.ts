/**
 * A cheap D1 lease so an overrunning poll can't overlap the next cron tick.
 * One row, one guarded UPDATE — costs a single write win-or-lose, never a
 * scan.
 *
 * The lease is renewed while the work runs, so it can stay short enough for a
 * crash to clear quickly without expiring under a pass that is only slow.
 */
export async function withLock(
  db: D1Database,
  leaseSeconds: number,
  run: () => Promise<unknown>,
): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000);
  // Store `<expiry>:<token>`: SQLite's `CAST(value AS INTEGER)` parses the
  // leading epoch seconds for expiry checks while the unique suffix ensures
  // finally() only releases the lease this invocation actually owns.
  const token = crypto.randomUUID();
  const leaseValue = `${now + leaseSeconds}:${token}`;
  await db
    .prepare(
      `INSERT INTO chain_state (key, value) VALUES ('poll_lock_until', '0')
       ON CONFLICT(key) DO NOTHING`,
    )
    .run();
  const claim = await db
    .prepare(
      `UPDATE chain_state SET value = ?1
       WHERE key = 'poll_lock_until' AND CAST(value AS INTEGER) < ?2`,
    )
    .bind(leaseValue, now)
    .run();
  if ((claim.meta.rows_written ?? 0) === 0) return false;

  const renewal = setInterval(() => {
    void db
      .prepare(
        `UPDATE chain_state SET value = ?1
          WHERE key = 'poll_lock_until' AND value LIKE '%:' || ?2`,
      )
      .bind(`${Math.floor(Date.now() / 1000) + leaseSeconds}:${token}`, token)
      .run()
      .catch((error: unknown) => {
        console.warn({ event: "poll_lock_renewal_failed", error: String(error) });
      });
  }, (leaseSeconds * 1000) / 3);
  try {
    await run();
  } finally {
    clearInterval(renewal);
    await db
      .prepare(
        `UPDATE chain_state SET value = '0'
          WHERE key = 'poll_lock_until' AND value LIKE '%:' || ?1`,
      )
      .bind(token)
      .run();
  }
  return true;
}
