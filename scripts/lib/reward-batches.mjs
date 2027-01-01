/** Every mint a recorded batch has paid for. One line: it goes on a command line. */
export const PAID_MINTS_SQL = "SELECT mint_tx_hash, batch_id FROM reward_batch_mints";

/** Every transaction a recorded batch was paid by. One line, for the same reason. */
export const BATCH_TRANSACTIONS_SQL = "SELECT tx_hash, batch_id FROM reward_transactions";

/**
 * The mints the next batch pays for: the programme's order with everything
 * already paid taken off the front.
 *
 * The paid ones must be exactly the first ones. Anything else means the order
 * moved after a batch was paid, or a batch was recorded from a different list,
 * and a number range can no longer say who is owed. Stops rather than guesses.
 */
export function nextBatch(mints, paidHashes) {
  const paid = new Set(paidHashes);
  const unpaid = mints.slice(paid.size);
  if (mints.slice(0, paid.size).some((m) => !paid.has(m.tx_hash)) || unpaid.some((m) => paid.has(m.tx_hash))) {
    throw new Error(`The ${paid.size} mints already paid are not the first ${paid.size} in programme order`);
  }
  if (mints.length <= paid.size) {
    throw new Error(`Mints 1 to ${paid.size} are already paid; the cutoff must be higher`);
  }
  return { first: paid.size + 1, mints: unpaid };
}

/** What `source` sent, per destination, leaving out what paid earlier batches. */
export function paymentsByAddress(sends, earlierTxids) {
  const earlier = new Set(earlierTxids);
  const paid = new Map();
  for (const { destination, quantity, txid } of sends) {
    if (earlier.has(txid)) continue;
    const prior = paid.get(destination) ?? { quantity: 0n, txids: new Set() };
    prior.quantity += BigInt(quantity);
    prior.txids.add(txid);
    paid.set(destination, prior);
  }
  return paid;
}
