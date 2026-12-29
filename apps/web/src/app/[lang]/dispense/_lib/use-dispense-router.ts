"use client";

import { useEffect, useRef, useState } from "react";
import { hex } from "@scure/base";
import type { Transaction } from "@scure/btc-signer";
import { parseRawInteger } from "@xcp/wallet-sdk/amounts";
import { useT } from "@/lib/i18n/client";
import type { T } from "@/lib/i18n/t";
import type { Dispenser } from "@/lib/api/counterparty";
import { fetchAddressUtxos } from "@/lib/esplora";
import { shortAddress } from "@/lib/format";
import { trackTx } from "@/lib/analytics";
import {
  type ComposedTransaction,
  fetchFeeRate,
  addressScriptPubKey,
  ownTransactionOutputs,
  parseTxInputs,
  pendingChangeInputs,
  recentlySpentUtxos,
  registerBroadcast,
  registerPending,
  relayingFetch,
  serializeComposeParams,
  serializeFeeRate,
  signComposedTransaction,
  type TransactionSigner,
  WalletSdkError,
  withAddressTransactionLock,
} from "@xcp/wallet-sdk";
import { useWallet } from "@/lib/wallet/wallet-context";
import { COUNTERPARTY_API_BASE } from "@/lib/constants";
import { assertSameTransaction, readPsbt, readTransaction } from "@/lib/transaction-verification";

/**
 * Multi-dispense router: fills one load across up to MAX_LEGS dispensers as
 * SEPARATE transactions, signed and broadcast serially (one wallet popup
 * per leg).
 *
 * The composer would double-spend by default — UTXOs are sorted largest-
 * first and selection is deterministic, and its in-process lock lives only
 * 3 seconds, far shorter than a human approval. So each leg is composed
 * with an explicit disjoint UTXO via inputs_set when that is possible. When
 * the wallet is fragmented, Core selects as many inputs as the first leg
 * needs; we parse the composed transaction, exclude its exact inputs from
 * every later leg, and allow those legs to spend its unconfirmed change.
 *
 * The extension rate-limits sign+broadcast to 10/origin/minute — 3 legs =
 * 6 calls, the ceiling that motivates MAX_LEGS = 3. A re-sign of the SAME
 * hex is deduped by the wallet (rejoins the open popup or replays the
 * result), which is what makes per-leg Retry safe.
 */

export const MAX_LEGS = 3;
/** Rough vbytes of a dispense tx, for the per-leg fee reserve. */
const FEE_VBYTES = 300;
/** Breather between legs: lets the wallet's popup monitor (5s close-grace) settle. */
const INTER_LEG_DELAY_MS = 1200;
const MAX_BTC_SATS = 2_100_000_000_000_000n;

export interface PlannedLeg {
  dispenser: Dispenser;
  units: number;
  btcSats: number;
}

export type LegStatus =
  | "pending"
  | "composing"
  | "signing"
  | "broadcasting"
  | "done"
  | "error";

export interface Leg extends PlannedLeg {
  status: LegStatus;
  rawHex: string | null;
  /** Core's PSBT for `rawHex`, for a wallet that cannot sign raw transactions (Horizon, Trezor). */
  psbt: string | null;
  txid: string | null;
  error: string | null;
  /** Disjoint UTXO assigned at plan time (txid:vout); absent for chained legs. */
  utxoAssigned?: string;
}

export type RouterPhase = "idle" | "running" | "done" | "partial";

interface Utxo {
  txid: string;
  vout: number;
  value: number;
}

/** This bridge routes one whole XCP per vend, with an exact BTC payment. */
function paymentForLeg(leg: PlannedLeg): bigint {
  const units = parseRawInteger(leg.units, { min: 1n });
  const rate = parseRawInteger(leg.dispenser.satoshirate, { min: 1n, max: MAX_BTC_SATS });
  const payment = parseRawInteger(leg.btcSats, { min: 1n, max: MAX_BTC_SATS });
  if (parseRawInteger(leg.dispenser.give_quantity) !== 100_000_000n || units * rate !== payment) {
    throw new WalletSdkError("invalid_argument", "Dispenser payment does not match the reviewed XCP quantity");
  }
  return payment;
}

function validateDispenseTransaction(raw: string, address: string, leg: PlannedLeg): Transaction {
  const payment = paymentForLeg(leg);
  const transaction = readTransaction(raw);
  const destination = addressScriptPubKey(leg.dispenser.source);
  const change = addressScriptPubKey(address);
  if (destination === change) throw new WalletSdkError("invalid_argument", "Source and dispenser must differ");
  let payments = 0;
  for (let i = 0; i < transaction.outputsLength; i++) {
    const output = transaction.getOutput(i);
    const script = hex.encode(output.script!);
    if (script === destination) {
      if (output.amount !== payment) throw new WalletSdkError("transaction_mismatch", "Dispenser payment amount changed");
      payments++;
    } else if (script !== change && !(output.script?.[0] === 0x6a && output.amount === 0n)) {
      throw new WalletSdkError("transaction_mismatch", "Unexpected dispense transaction output");
    }
  }
  if (payments !== 1) throw new WalletSdkError("transaction_mismatch", "Missing or repeated dispenser payment");
  return transaction;
}

/** Verify both Core's payment and the wallet's returned envelope before broadcast. */
export async function signDispenseLeg(composed: ComposedTransaction, address: string, leg: PlannedLeg, signer: TransactionSigner): Promise<string> {
  const expected = validateDispenseTransaction(composed.hex, address, leg);
  const signed = await signComposedTransaction(signer, address, composed);
  assertSameTransaction(expected, readTransaction(signed));
  return signed;
}

/**
 * The coins this load will be paid from.
 *
 * Through lib/esplora, not a bare fetch at one host: this call is the gate on
 * the whole buy flow — nothing below it runs until it answers — and it used to
 * be a single unguarded request to mempool.space. A user who could not reach
 * that host got the browser's raw `TypeError: Failed to fetch` printed under
 * the Buy button, and a user holding more than 500 UTXOs got an HTTP 400 that
 * host returns by policy. Neither had anything wrong with their wallet.
 */
async function fetchConfirmedUtxos(address: string): Promise<Utxo[]> {
  const rows = await fetchAddressUtxos(address);
  return rows
    .filter((r) => r.status.confirmed)
    .map((r) => ({ txid: r.txid, vout: r.vout, value: r.value }))
    .sort((a, b) => b.value - a.value);
}

export async function composeLeg(
  address: string,
  leg: PlannedLeg,
  feeRate: number,
  opts: { inputsSet?: string; excludeUtxos?: string[]; allowUnconfirmed?: boolean },
  t: T,
): Promise<ComposedTransaction> {
  const qp = serializeComposeParams("dispense", {
    dispenser: leg.dispenser.source,
    quantity: paymentForLeg(leg),
    sat_per_vbyte: serializeFeeRate(feeRate),
    exclude_utxos_with_balances: "true",
    verbose: "true",
  });
  if (opts.inputsSet) qp.set("inputs_set", opts.inputsSet);
  if (opts.excludeUtxos?.length) qp.set("exclude_utxos", opts.excludeUtxos.join(","));
  if (opts.allowUnconfirmed) qp.set("allow_unconfirmed_inputs", "true");

  const url = `${COUNTERPARTY_API_BASE}/addresses/${encodeURIComponent(address)}/compose/dispense?${qp}`;
  // A person is waiting on this request, so use the same unbudgeted relay
  // protection as the shared compose pipeline. The direct Counterparty host
  // can surface a CORS-hidden rate limit as the browser's raw "Failed to
  // fetch"; in that case the same-origin retry is the transaction path.
  const res = await relayingFetch(url, 30_000, { essential: true });
  const data = await res.json();
  if (!res.ok || data.error) {
    throw new Error(data.error?.description ?? data.error ?? t("Compose failed ({status})", { status: res.status }));
  }
  const raw = data.result?.rawtransaction;
  const transaction = validateDispenseTransaction(raw, address, leg);
  if (data.result.psbt) {
    assertSameTransaction(transaction, readPsbt(data.result.psbt));
  }
  return { hex: raw, psbt: data.result.psbt ?? null };
}

/** Live re-check of one dispenser right before composing its leg. Returns
 *  the reason it can no longer run, already in the visitor's language. */
export async function preflightLeg(leg: PlannedLeg, t: T): Promise<string | null> {
  try {
    paymentForLeg(leg);
    const res = await relayingFetch(
      `${COUNTERPARTY_API_BASE}/addresses/${encodeURIComponent(leg.dispenser.source)}/dispensers`,
      10_000,
    );
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rows: {
      asset: string;
      status: number;
      give_remaining: number;
      give_quantity: number;
      satoshirate: number;
      tx_hash: string;
      oracle_address: string | null;
    }[] = (await res.json()).result ?? [];
    const live = rows.find((r) => r.asset === "XCP");
    if (!live || live.status !== 0) return t("route just closed");
    if (live.tx_hash !== leg.dispenser.tx_hash || live.oracle_address !== null
      || parseRawInteger(live.satoshirate) !== parseRawInteger(leg.dispenser.satoshirate)
      || parseRawInteger(live.give_quantity) !== parseRawInteger(leg.dispenser.give_quantity)) return t("route price changed");
    if (parseRawInteger(live.give_remaining) < parseRawInteger(leg.units) * parseRawInteger(leg.dispenser.give_quantity))
      return t("route no longer has enough left");
    return null;
  } catch {
    // Core only checks the current dispenser, not the quantity the site quoted.
    return t("Could not refresh the quote. Try again.");
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** `btcUsd` is only ever used to value the conversion event — the router's
 *  behaviour does not depend on it, and a null rate just reports the purchase
 *  without a revenue figure. */
export function useDispenseRouter(btcUsd?: number | null) {
  const t = useT();
  const { address, signTransaction, signPsbt, broadcastTransaction } = useWallet();
  const currentAddress = useRef(address);
  useEffect(() => { currentAddress.current = address; }, [address]);
  const planAddress = useRef<string | null>(null);
  const [legs, setLegs] = useState<Leg[]>([]);
  const [phase, setPhase] = useState<RouterPhase>("idle");
  const [planError, setPlanError] = useState<string | null>(null);
  const legsRef = useRef<Leg[]>([]);
  const chainModeRef = useRef(false);
  const feeRateRef = useRef(3);
  const runningRef = useRef(false);
  const planningRef = useRef(false);

  const sync = () => setLegs([...legsRef.current]);
  const patch = (i: number, p: Partial<Leg>) => {
    legsRef.current[i] = { ...legsRef.current[i], ...p };
    sync();
  };

  /** Run legs from startIdx to completion (or first hard stop). */
  const run = async (startIdx: number) => {
    if (!address || runningRef.current) return;
    if (planAddress.current !== address) {
      setPlanError("Wallet address changed. Reconnect the account that started this load.");
      setPhase("partial");
      return;
    }
    runningRef.current = true;
    setPhase("running");
    try {
      await withAddressTransactionLock(address, async () => {
        // Planning happens before the lock because it includes public API
        // reads. If another tab broadcast while this one waited for approval,
        // discard any now-spent assignments and continue from the shared
        // pending-change journal instead.
        const latestSpent = new Set(recentlySpentUtxos(address));
        const staleLeg = legsRef.current.some((leg) => {
          if (leg.status === "done") return false;
          if (leg.utxoAssigned && latestSpent.has(leg.utxoAssigned)) return true;
          if (!leg.rawHex) return false;
          try {
            return parseTxInputs(leg.rawHex).some((input) =>
              latestSpent.has(`${input.txid}:${input.vout}`),
            );
          } catch {
            return true;
          }
        });
        if (staleLeg) {
          chainModeRef.current = true;
          legsRef.current = legsRef.current.map((leg) => ({
            ...leg,
            utxoAssigned: leg.status === "done" ? leg.utxoAssigned : undefined,
            rawHex: leg.status === "done" ? leg.rawHex : null,
            psbt: leg.status === "done" ? leg.psbt : null,
          }));
          sync();
        }

        for (let i = startIdx; i < legsRef.current.length; i++) {
          const leg = legsRef.current[i];
          if (leg.status === "done") continue;
          if (i > startIdx) await sleep(INTER_LEG_DELAY_MS);

          try {
            if (currentAddress.current !== address) throw new WalletSdkError("invalid_argument", "Wallet address changed before signing");
            // Even a cached transaction must still buy the reviewed XCP lot.
            // Core cannot enforce a previous quote on an ordinary BTC payment.
            const stale = await preflightLeg(leg, t);
            if (stale) throw new Error(t("Skipped: {reason}", { reason: stale }));
            // Compose (unless retrying an already-composed hex — same hex
            // re-sign is deduped by the wallet, so reuse it).
            let { rawHex, psbt } = leg;
            if (!rawHex) {
              patch(i, { status: "composing", error: null });
              const chainedInputs =
                chainModeRef.current && !leg.utxoAssigned
                  ? pendingChangeInputs(address)
                  : [];
              const composed = await composeLeg(address, leg, feeRateRef.current, {
                inputsSet: leg.utxoAssigned ?? (chainedInputs.join(",") || undefined),
                excludeUtxos:
                  chainModeRef.current && !leg.utxoAssigned
                    ? recentlySpentUtxos(address)
                    : undefined,
                allowUnconfirmed: chainedInputs.length > 0 || (
                  chainModeRef.current && !leg.utxoAssigned && i > 0
                ),
              }, t);
              rawHex = composed.hex;
              psbt = composed.psbt ?? null;
              patch(i, { rawHex, psbt });
            }

            const inputs = parseTxInputs(rawHex);

            patch(i, { status: "signing", error: null });
            if (currentAddress.current !== address) throw new WalletSdkError("invalid_argument", "Wallet address changed before signing");
            const signedHex = await signDispenseLeg({ hex: rawHex, psbt }, address, leg, {
              get address() { return currentAddress.current; },
              signTransaction,
              signPsbt,
            });
            // A wallet popup can stay open for minutes; re-check before the
            // irreversible BTC broadcast, then preserve the exact signed bytes.
            const moved = await preflightLeg(leg, t);
            if (moved) throw new Error(t("Skipped: {reason}", { reason: moved }));
            if (currentAddress.current !== address) throw new WalletSdkError("invalid_argument", "Wallet address changed before broadcast");

            patch(i, { status: "broadcasting" });
            const txid = await broadcastTransaction(signedHex);
            patch(i, { status: "done", txid });
            try {
              registerBroadcast(
                address,
                txid,
                inputs,
                ownTransactionOutputs(signedHex, address),
              );
            } catch (journalError) {
              console.warn("Could not record broadcast UTXO state", journalError);
            }
            registerPending({
              txid,
              kind: "dispense",
              label: t("Load {amount} XCP via {address}", {
                amount: leg.units * (leg.dispenser.give_quantity / 1e8),
                address: shortAddress(leg.dispenser.source),
              }),
              address: address ?? undefined,
            });
            // One event per LEG, not per plan: each leg is its own broadcast
            // that can succeed while a later one fails, so a plan that
            // half-filled must report the half that actually happened.
            trackTx(
              txid,
              "xcp purchased",
              btcUsd ? (leg.btcSats / 1e8) * btcUsd : null,
            );
          } catch (e) {
            patch(i, {
              status: "error",
              error: e instanceof Error ? e.message : t("Failed"),
            });
            setPhase("partial");
            return;
          }
        }
        setPhase(legsRef.current.every((l) => l.status === "done") ? "done" : "partial");
      });
    } finally {
      runningRef.current = false;
    }
  };

  const start = async (planned: PlannedLeg[], feeRateOverride?: number) => {
    if (!address || planned.length === 0 || runningRef.current || planningRef.current) return;
    planningRef.current = true;
    planAddress.current = address;
    setPlanError(null);
    setPhase("running");
    legsRef.current = planned.map((p) => ({
      ...p,
      status: "pending" as const,
      rawHex: null,
      psbt: null,
      txid: null,
      error: null,
      utxoAssigned: undefined,
    }));
    sync();

    try {
      for (const leg of planned) paymentForLeg(leg);
      feeRateRef.current = feeRateOverride ?? (await fetchFeeRate());
      serializeFeeRate(feeRateRef.current);
      const knownSpent = new Set(recentlySpentUtxos(address));
      const utxos = (await fetchConfirmedUtxos(address)).filter(
        (utxo) => !knownSpent.has(`${utxo.txid}:${utxo.vout}`),
      );
      const reserve = feeRateRef.current * FEE_VBYTES;
      const totalNeeded = planned.reduce((s, l) => s + l.btcSats + reserve, 0);
      const totalHave = utxos.reduce((s, u) => s + u.value, 0);
      if (totalHave < totalNeeded) {
        throw new Error(
          `Not enough BTC: this load needs ${(totalNeeded / 1e8).toFixed(8)} BTC including fees`,
        );
      }

      // Partition: best-fit one disjoint UTXO per leg (largest legs first).
      const pool = [...utxos];
      const order = [...legsRef.current.keys()].sort(
        (a, b) => legsRef.current[b].btcSats - legsRef.current[a].btcSats,
      );
      let partitioned = true;
      for (const idx of order) {
        const need = legsRef.current[idx].btcSats + reserve;
        let best = -1;
        for (let u = 0; u < pool.length; u++) {
          if (pool[u].value >= need && (best === -1 || pool[u].value < pool[best].value))
            best = u;
        }
        if (best === -1) {
          partitioned = false;
          break;
        }
        legsRef.current[idx] = {
          ...legsRef.current[idx],
          utxoAssigned: `${pool[best].txid}:${pool[best].vout}`,
        };
        pool.splice(best, 1);
      }

      chainModeRef.current = !partitioned;
      if (!partitioned) {
        // Do not pin leg zero to one coin: fragmentation is precisely the
        // case where no individual UTXO covers it. Core combines confirmed
        // inputs, then run() records the actual selection so subsequent legs
        // can safely spend either untouched coins or unconfirmed change.
        legsRef.current = legsRef.current.map((l) => ({
          ...l,
          utxoAssigned: undefined,
        }));
      }
      sync();
      await run(0);
    } catch (e) {
      setPlanError(e instanceof Error ? e.message : "Planning failed");
      setPhase(legsRef.current.some((l) => l.status === "done") ? "partial" : "idle");
    } finally {
      planningRef.current = false;
    }
  };

  /** Retry a failed leg (and continue any legs after it). */
  const retry = (idx: number) => {
    if (runningRef.current || planningRef.current) return;
    patch(idx, { status: "pending", error: null });
    run(idx);
  };

  const reset = () => {
    if (runningRef.current || planningRef.current) return;
    legsRef.current = [];
    chainModeRef.current = false;
    setLegs([]);
    setPhase("idle");
    setPlanError(null);
  };

  return { legs, phase, planError, start, retry, reset };
}
