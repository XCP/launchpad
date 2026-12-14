import { freshCounterpartyUrl } from "#api/integrations/fresh-read";
/**
 * The only module in this worker allowed to call the Counterparty API. The
 * poller reads through here; every read route answers from D1.
 */
import { parseJsonLossless, rawEquals, SATS_PER_UNIT } from "@launchpad/xcp69/numeric";
import type { PendingDispense } from "@launchpad/xcp69/dispenser-price";
import type { MempoolMint, MempoolOrder } from "@launchpad/xcp69/mempool";
import type { CounterpartyEvent } from "@launchpad/xcp69/trades";
import {
  acquireCounterpartyRead,
  assertCounterpartyReadAllowed,
  COUNTERPARTY_READ_TIMEOUT_MS,
  CounterpartyReadDeferred,
  recordCounterpartyCooldown,
  retryAfterDeadline,
} from "#api/integrations/cooldown";

export const DEFAULT_COUNTERPARTY_API_BASE = "https://api.counterparty.io:4000/v2";

let base = DEFAULT_COUNTERPARTY_API_BASE;

/**
 * Point every Counterparty read in this worker at `COUNTERPARTY_API_BASE`
 * (the `/v2` root), or back at the public node when it is unset. Called at
 * each entry point — the fetch and scheduled handlers and the Durable
 * Objects' constructors — because a Durable Object can run in an isolate the
 * handlers never touched. An unusable value throws rather than quietly
 * reading some other node.
 */
export function configureCounterpartyApi(env: { COUNTERPARTY_API_BASE?: string }): void {
  const raw = env.COUNTERPARTY_API_BASE?.trim();
  if (!raw) {
    base = DEFAULT_COUNTERPARTY_API_BASE;
    return;
  }
  const url = new URL(raw);
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.search || url.hash) {
    throw new Error(`COUNTERPARTY_API_BASE must be an http(s) /v2 root: ${raw}`);
  }
  base = url.href.replace(/\/+$/, "");
}

/** The `/v2` root reads go to, without a trailing slash. */
export function counterpartyApiBase(): string {
  return base;
}

export class CounterpartyHttpError extends Error {
  constructor(
    readonly status: number,
    path: string,
    message?: string,
  ) {
    super(message ?? `Counterparty ${path} -> HTTP ${status}`);
    this.name = "CounterpartyHttpError";
  }
}

export type CounterpartyProtocolStatus =
  | "compatible"
  | "upgrade_pending"
  | "incompatible"
  | "unknown"
  | "stale"
  | "bypassed";

export type BlockingProtocolStatus = "incompatible" | "unknown";

export interface UpstreamProtocolStatus {
  status: CounterpartyProtocolStatus;
  required_version: string | null;
  observed_at: number;
}

const PROTOCOL_STATUS_HEADER = "x-counterparty-protocol-status";
const PROTOCOL_REQUIRED_VERSION_HEADER = "x-counterparty-required-version";
const KNOWN_PROTOCOL_STATUSES = new Set<string>([
  "compatible",
  "upgrade_pending",
  "incompatible",
  "unknown",
  "stale",
  "bypassed",
]);

/**
 * Thrown when Counterparty Core v11.6+ rejects a read with HTTP 503 because
 * the upstream node's protocol state is `incompatible` or `unknown`
 * (`protocol_upgrade_required` / `protocol_status_unknown`). Distinguishes a
 * protocol halt from transient 5xx outages so callers fail fast.
 */
export class CounterpartyProtocolError extends CounterpartyHttpError {
  constructor(
    path: string,
    readonly protocolStatus: BlockingProtocolStatus,
    readonly requiredVersion: string | null,
  ) {
    const versionSuffix = requiredVersion ? ` (required ${requiredVersion})` : "";
    super(
      503,
      path,
      `Counterparty ${path} -> HTTP 503 protocol ${protocolStatus}${versionSuffix}`,
    );
    this.name = "CounterpartyProtocolError";
  }
}

let upstreamProtocolStatus: UpstreamProtocolStatus | null = null;
let lastProtocolStateKey: string | null = null;

/** Latest Counterparty Core v11.6+ protocol-compatibility status observed in this isolate. */
export function getUpstreamProtocolStatus(): UpstreamProtocolStatus | null {
  return upstreamProtocolStatus ? { ...upstreamProtocolStatus } : null;
}

function observeProtocolHeaders(
  res: Response,
  path: string,
): { status: CounterpartyProtocolStatus | null; requiredVersion: string | null } {
  const rawStatus = res.headers?.get(PROTOCOL_STATUS_HEADER)?.trim().toLowerCase();
  const status =
    rawStatus && KNOWN_PROTOCOL_STATUSES.has(rawStatus)
      ? (rawStatus as CounterpartyProtocolStatus)
      : null;
  const requiredVersion = res.headers?.get(PROTOCOL_REQUIRED_VERSION_HEADER)?.trim() || null;

  if (status !== null) {
    upstreamProtocolStatus = {
      status,
      required_version: requiredVersion,
      observed_at: Math.floor(Date.now() / 1000),
    };
    const stateKey = `${status}:${requiredVersion ?? ""}`;
    if (stateKey !== lastProtocolStateKey) {
      lastProtocolStateKey = stateKey;
      if (status !== "compatible") {
        console.warn({
          event: "counterparty_protocol_status",
          status,
          required_version: requiredVersion,
          http_status: res.status,
          path: path.split("?")[0],
        });
      }
    }
  }

  return { status, requiredVersion };
}

/**
 * Isolated public-read Counterparty gate for HTTP read routes (/v2/mempool,
 * /v2/prices). Kept separate from the cron indexer's `cooldown.ts` (matching
 * `read/node.ts`) so a cron-triggered 429 never silently trips user-facing
 * routes or causes empty safety data to be served.
 */
const PUBLIC_READ_TIMEOUT_MS = 8_000;
const PUBLIC_DEFAULT_COOLDOWN_MS = 30_000;
let publicReadNotBefore = 0;

async function getPublicRead<T>(path: string): Promise<T> {
  if (Date.now() < publicReadNotBefore) {
    throw new CounterpartyReadDeferred(publicReadNotBefore);
  }
  const signal = AbortSignal.timeout(PUBLIC_READ_TIMEOUT_MS);
  const res = await fetch(freshCounterpartyUrl(`${base}${path}`), { signal });
  const protocol = observeProtocolHeaders(res, path);
  if (
    res.status === 503 &&
    (protocol.status === "incompatible" || protocol.status === "unknown")
  ) {
    await res.body?.cancel().catch(() => undefined);
    throw new CounterpartyProtocolError(path, protocol.status, protocol.requiredVersion);
  }
  if (!res.ok) {
    if (res.status === 429) {
      const now = Date.now();
      publicReadNotBefore = Math.max(
        publicReadNotBefore,
        retryAfterDeadline(res.headers.get("retry-after"), now) ?? now + PUBLIC_DEFAULT_COOLDOWN_MS,
      );
    }
    await res.body?.cancel().catch(() => undefined);
    throw new CounterpartyHttpError(res.status, path);
  }
  return parseJsonLossless<T>(await res.text());
}

async function get<T>(path: string): Promise<T> {
  const startedAt = Date.now();
  const deadline = startedAt + COUNTERPARTY_READ_TIMEOUT_MS;
  const signal = AbortSignal.timeout(COUNTERPARTY_READ_TIMEOUT_MS);
  let release: (() => void) | undefined;
  let stage = "admission";
  try {
    release = await acquireCounterpartyRead(signal, deadline);
    // A concurrent response may establish a cooldown after this read joined
    // the queue. Check again immediately before starting its own request.
    assertCounterpartyReadAllowed();
    signal.throwIfAborted();
    stage = "fetch";
    const res = await fetch(freshCounterpartyUrl(`${base}${path}`), { signal });
    stage = "body";
    const protocol = observeProtocolHeaders(res, path);
    if (
      res.status === 503 &&
      (protocol.status === "incompatible" || protocol.status === "unknown")
    ) {
      await res.body?.cancel().catch(() => undefined);
      throw new CounterpartyProtocolError(path, protocol.status, protocol.requiredVersion);
    }
    if (!res.ok) {
      if (res.status === 429) recordCounterpartyCooldown(res.headers.get("retry-after"));
      // A Worker holds six outbound connections, and a Response whose body is
      // neither read nor cancelled keeps its slot until collection. One indexer
      // tick makes many of these calls, so a throw that leaves the body open
      // costs a connection that some later, unrelated request pays for: past
      // six, the runtime cancels the OLDEST in-flight response and logs a
      // stalled-response warning against whichever request happened to be it.
      await res.body?.cancel().catch(() => undefined);
      throw new CounterpartyHttpError(res.status, path);
    }
    // Native res.json() rounds integers past 2^53 — exactly what XCP-69's 1e16
    // hard cap sits above. Parse losslessly so unsafe magnitudes survive as
    // strings instead of silently drifting, the same way the web app does.
    return parseJsonLossless<T>(await res.text());
  } catch (error) {
    if (signal.aborted) console.warn({
      event: "counterparty_read_timeout", path: path.split("?")[0], stage,
      duration_ms: Date.now() - startedAt,
    });
    throw error;
  } finally {
    release?.();
  }
}

export interface CpFairminter {
  tx_hash: string;
  tx_index: number;
  block_index: number;
  source: string;
  asset: string;
  asset_longname: string | null;
  description: string;
  price: number | string;
  quantity_by_price: number | string;
  hard_cap: number | string;
  soft_cap: number | string;
  soft_cap_deadline_block: number;
  start_block: number;
  end_block: number;
  burn_payment: boolean;
  max_mint_per_tx: number | string;
  max_mint_per_address: number | string | null;
  /** Core 11.3+ display companion; raw value above remains the indexed source of truth. */
  max_mint_per_address_normalized?: string | null;
  premint_quantity: number | string;
  minted_asset_commission_int: number | string | null;
  lock_description: boolean;
  lock_quantity: boolean;
  divisible: boolean;
  pool_quantity: number | string | null;
  /** Core 11.3+ display companion; intentionally not persisted for conformance math. */
  pool_quantity_normalized?: string | null;
  lp_asset: string | null;
  status: string;
  earned_quantity: number | string | null;
  paid_quantity: number | string | null;
}

/** Every fairminter on the chain, paginated to exhaustion — never a fixed
 *  page count, per the project's standing rule on Counterparty pagination. */
export async function fetchAllFairminters(): Promise<CpFairminter[]> {
  const rows: CpFairminter[] = [];
  let cursor: number | null = null;
  for (let page = 0; page < 50; page++) {
    const qs = cursor ? `&cursor=${cursor}` : "";
    const data: { result: CpFairminter[]; next_cursor: number | null } =
      await get(`/fairminters?limit=500&verbose=true${qs}`);
    rows.push(...data.result);
    cursor = data.next_cursor;
    if (!cursor) break;
  }
  return rows;
}

/** Mempool shapes. `params` is field-for-field the record /fairminters
 *  returns once confirmed, minus the two fields that only exist once mints
 *  happen — the same equivalence the web app relies on. */
interface MempoolFairminterEvent {
  tx_hash: string;
  params: Omit<CpFairminter, "earned_quantity" | "paid_quantity">;
}

interface MempoolFairmintEvent {
  tx_hash: string;
  params: {
    asset: string;
    source: string;
    fairminter_tx_hash?: string;
    earn_quantity: number | string | null;
    paid_quantity: number | string | null;
    status?: string;
    asset_info?: { divisible?: boolean } | null;
  };
}

interface MempoolOrderEvent {
  tx_hash: string;
  params: {
    source: string;
    give_asset: string;
    get_asset: string;
    give_quantity: number | string;
    get_quantity: number | string;
    status?: string;
  };
}

export type { MempoolMint, MempoolOrder } from "@launchpad/xcp69/mempool";

/** Unconfirmed launches. Empty on any failure: the mempool is a nice-to-have
 *  signal, and a Counterparty hiccup should leave the header chip absent, not
 *  the page broken. */
export async function fetchMempoolFairminters(): Promise<CpFairminter[]> {
  try {
    const data = await get<{ result: MempoolFairminterEvent[] }>(
      `/mempool/events/NEW_FAIRMINTER?limit=500`,
    );
    return data.result.map((e) => ({
      ...e.params,
      earned_quantity: null,
      paid_quantity: null,
    }));
  } catch {
    return [];
  }
}

/**
 * Unconfirmed mints across every launch.
 *
 * `earn_quantity` / `paid_quantity` are per-MINT amounts here, not the
 * fairminter's running totals, so they are present on a real mint — but the
 * standing guard still applies: a malformed or invalid event can carry null,
 * and null must never reach arithmetic. Those rows are dropped rather than
 * counted as zero, which would quietly understate a total the page presents as
 * exact.
 */
export interface MempoolFairmintTarget {
  asset: string;
  fairminterTxHash: string;
}

/**
 * Unconfirmed mints plus the distinct fairminter tx_hashes to nudge in
 * LaunchRoom (keyed by fairminter tx_hash). Shares one Counterparty fetch.
 */
export async function fetchMempoolFairmintTargets(): Promise<{
  mints: MempoolMint[];
  rooms: MempoolFairmintTarget[];
}> {
  try {
    const data = await get<{ result: MempoolFairmintEvent[] }>(
      `/mempool/events/NEW_FAIRMINT?limit=500`,
    );
    const valid = data.result.filter(
      (e) =>
        // An invalid mint sits in the mempool but will never credit anyone.
        (e.params.status === undefined || e.params.status === "valid") &&
        e.params.earn_quantity !== null &&
        e.params.paid_quantity !== null,
    );
    const mints: MempoolMint[] = valid.map((e) => ({
      txHash: e.tx_hash,
      asset: e.params.asset,
      source: e.params.source,
      earnQuantity: e.params.earn_quantity!,
      paidQuantity: e.params.paid_quantity!,
      divisible: e.params.asset_info?.divisible ?? true,
    }));
    const roomByTx = new Map<string, string>();
    for (const e of valid) {
      const fmTx = e.params.fairminter_tx_hash?.toLowerCase();
      if (fmTx && /^[a-f0-9]{64}$/.test(fmTx) && e.params.asset) {
        roomByTx.set(fmTx, e.params.asset.toUpperCase());
      }
    }
    const rooms = [...roomByTx.entries()].map(([fairminterTxHash, asset]) => ({
      asset,
      fairminterTxHash,
    }));
    return { mints, rooms };
  } catch {
    return { mints: [], rooms: [] };
  }
}

export async function fetchMempoolFairmints(): Promise<MempoolMint[]> {
  return (await fetchMempoolFairmintTargets()).mints;
}

/**
 * Unconfirmed dispenser fills.
 *
 * The dispense page hides any dispenser with a pending fill: another buyer is
 * already racing that transaction and can forfeit BTC if the escrow empties
 * first. That safety rule is live by nature, so it cannot be answered from D1
 * on a five-minute cron — but it also does not need every browser asking
 * Counterparty for it, which is what the page did before this: one request per
 * open tab every ten seconds, the same shape the header chip's poll was
 * consolidated out of.
 *
 * Unfiltered on purpose. The set is small, and the client matches by
 * `dispenser_tx_hash` against whichever dispensers it is showing, so deciding
 * here which ones matter would only let the two disagree.
 */
export async function fetchMempoolDispenses(): Promise<PendingDispense[]> {
  try {
    const data = await get<{ result: { params?: Partial<PendingDispense> }[] }>(
      `/mempool/events/DISPENSE?limit=500`,
    );
    return (data.result ?? [])
      .map((event) => event.params)
      .filter(
        (params): params is PendingDispense =>
          typeof params?.dispenser_tx_hash === "string" &&
          // Raw-unit quantities can exceed 2^53 and arrive as strings, so this
          // is a presence check; big() in the shared matcher does the parsing.
          params.dispense_quantity !== undefined &&
          params.dispense_quantity !== null,
      );
  } catch {
    return [];
  }
}

export interface MempoolRouteSnapshot {
  fairminters: CpFairminter[];
  mints: MempoolMint[];
  orders: MempoolOrder[];
  dispenses: PendingDispense[];
  /** True only when the dispenser-safety mempool feed actually succeeded. */
  dispensesOk: boolean;
  /** True only when all four mempool feeds succeeded (safe to edge-cache). */
  allOk: boolean;
}

/**
 * Strict, cron-isolated mempool reader for `GET /v2/mempool`.
 *
 * Uses `getPublicRead` instead of the indexer's shared cooldown so a cron 429
 * cannot wipe out buyer dispenser safety checks, and reports per-feed success
 * so the route refuses to edge-cache empty `200 OK` fallback arrays.
 */
export async function fetchMempoolFeedsForRoute(): Promise<MempoolRouteSnapshot> {
  const [fmRes, mintRes, orderRes, dispRes] = await Promise.allSettled([
    getPublicRead<{ result: MempoolFairminterEvent[] }>(`/mempool/events/NEW_FAIRMINTER?limit=500`),
    getPublicRead<{ result: MempoolFairmintEvent[] }>(`/mempool/events/NEW_FAIRMINT?limit=500`),
    getPublicRead<{ result: MempoolOrderEvent[] }>(`/mempool/events/OPEN_ORDER?limit=500`),
    getPublicRead<{ result: { params?: Partial<PendingDispense> }[] }>(`/mempool/events/DISPENSE?limit=500`),
  ]);

  const fairminters: CpFairminter[] =
    fmRes.status === "fulfilled"
      ? (fmRes.value.result ?? []).map((e) => ({
          ...e.params,
          earned_quantity: null,
          paid_quantity: null,
        }))
      : [];

  const mints: MempoolMint[] =
    mintRes.status === "fulfilled"
      ? (mintRes.value.result ?? [])
          .filter(
            (e) =>
              (e.params.status === undefined || e.params.status === "valid") &&
              e.params.earn_quantity !== null &&
              e.params.paid_quantity !== null,
          )
          .map((e) => ({
            txHash: e.tx_hash,
            asset: e.params.asset,
            source: e.params.source,
            earnQuantity: e.params.earn_quantity!,
            paidQuantity: e.params.paid_quantity!,
            divisible: e.params.asset_info?.divisible ?? true,
          }))
      : [];

  const orders: MempoolOrder[] =
    orderRes.status === "fulfilled"
      ? (orderRes.value.result ?? [])
          .filter((e) => e.params.status === undefined || e.params.status === "open")
          .map((e) => ({
            txHash: e.tx_hash,
            source: e.params.source,
            asset: e.params.give_asset === "XCP" ? e.params.get_asset : e.params.give_asset,
            giveAsset: e.params.give_asset,
            getAsset: e.params.get_asset,
            giveQuantity: e.params.give_quantity,
            getQuantity: e.params.get_quantity,
          }))
      : [];

  const dispensesOk = dispRes.status === "fulfilled";
  const dispenses: PendingDispense[] = dispensesOk
    ? (dispRes.value.result ?? [])
        .map((event) => event.params)
        .filter(
          (params): params is PendingDispense =>
            typeof params?.dispenser_tx_hash === "string" &&
            params.dispense_quantity !== undefined &&
            params.dispense_quantity !== null,
        )
    : [];

  const allOk =
    fmRes.status === "fulfilled" &&
    mintRes.status === "fulfilled" &&
    orderRes.status === "fulfilled" &&
    dispensesOk;

  return { fairminters, mints, orders, dispenses, dispensesOk, allOk };
}

/** Open XCP dispensers via the cron-isolated public reader (for /v2/prices). */
export async function fetchXcpDispensersPublic(): Promise<CpDispenser[]> {
  try {
    const data = await getPublicRead<{ result: CpDispenser[] }>(
      `/assets/XCP/dispensers?status=open&exclude_with_oracle=true&sort=price:asc&limit=100`,
    );
    return (data.result ?? []).filter((d) => rawEquals(d.give_quantity, SATS_PER_UNIT));
  } catch {
    return [];
  }
}

/** Pending XCP dispenser fills via the cron-isolated public reader (for /v2/prices). */
export async function fetchPendingXcpDispensesPublic(): Promise<CpPendingXcpDispense[]> {
  try {
    const data = await getPublicRead<{ result: { params?: Partial<CpPendingXcpDispense> }[] }>(
      `/mempool/events/DISPENSE?limit=500`,
    );
    return (data.result ?? [])
      .map((event) => event.params)
      .filter(
        (params): params is CpPendingXcpDispense =>
          typeof params?.dispenser_tx_hash === "string" &&
          (typeof params.dispense_quantity === "number" ||
            typeof params.dispense_quantity === "string"),
      );
  } catch {
    return [];
  }
}

/** Unconfirmed order-book offers. Pair filtering belongs in /v2/mempool,
 * where the conforming asset set is available. */
export async function fetchMempoolOrders(): Promise<MempoolOrder[]> {
  try {
    const data = await get<{ result: MempoolOrderEvent[] }>(
      `/mempool/events/OPEN_ORDER?limit=500`,
    );
    return data.result
      .filter((e) => e.params.status === undefined || e.params.status === "open")
      .map((e) => ({
        txHash: e.tx_hash,
        source: e.params.source,
        // Resolved after the covered-set check in the route.
        asset: e.params.give_asset === "XCP" ? e.params.get_asset : e.params.give_asset,
        giveAsset: e.params.give_asset,
        getAsset: e.params.get_asset,
        giveQuantity: e.params.give_quantity,
        getQuantity: e.params.get_quantity,
      }));
  } catch {
    return [];
  }
}

/** One order on a pair's book, in any state. Non-verbose: the fields the
 *  activity tape needs are all in the plain row, and asset divisibility is
 *  answered from D1 rather than from `*_asset_divisible` so one database
 *  decides how a quantity is scaled. */
export interface CpOrder {
  tx_hash: string;
  tx_index: number;
  block_index: number;
  source: string;
  give_asset: string;
  give_quantity: number | string;
  give_remaining: number | string;
  get_asset: string;
  get_quantity: number | string;
  get_remaining: number | string;
  /** Blocks the order stays open for; 0 means it never expires. */
  expiration: number;
  /** The block it expires at, or null for an order that never expires. */
  expire_index: number | null;
  /** `open`, `filled`, `cancelled` or `expired`. Counterparty has no
   *  "partially filled" status — that is an open order whose remaining is
   *  below its original, and the tape derives it. */
  status: string;
}

/** Runaway bound, not a page budget — see fetchMatches. A single pair's whole
 *  order history is tens of rows today; this is far above any real one. */
const MAX_ORDER_PAGES = 20;

/**
 * Every order ever placed on one asset, in any state, newest first.
 *
 * Per-asset rather than chain-wide, and that is forced rather than chosen.
 * `/orders` unfiltered is 566,000 rows — 260,000 filled, 216,000 expired —
 * so there is no page budget at which a chain-wide walk both terminates and
 * tells the truth. Filtering it to `status=open` was tractable (about four
 * pages) but can only ever show the live book, which is half the question:
 * an order that filled is the more interesting event.
 *
 * Asked per asset, the same question is small. This site knows exactly which
 * assets have a market — the caller passes them — and each one's entire order
 * history arrives in one request.
 *
 * Failures throw. An empty book and a failed lookup must not be the same
 * answer; the caller decides what to do with a pair it could not read.
 */
export async function fetchAssetOrders(asset: string): Promise<CpOrder[]> {
  const rows: CpOrder[] = [];
  let cursor: number | null = null;
  for (let page = 0; page < MAX_ORDER_PAGES; page++) {
    const qs = cursor ? `&cursor=${cursor}` : "";
    const data: { result: CpOrder[]; next_cursor: number | null } = await get(
      `/assets/${encodeURIComponent(asset)}/orders?limit=500${qs}`,
    );
    rows.push(...data.result);
    cursor = data.next_cursor;
    if (!cursor) return rows;
  }
  throw new Error(`order history truncated after ${MAX_ORDER_PAGES} pages: ${asset}`);
}

/**
 * A pool's lifecycle, as Counterparty reports it.
 *
 * `params` differs by event: OPEN_POOL names the opening reserves and the LP
 * asset it minted, while a deposit or withdrawal names the quantities moved
 * and the LP minted or destroyed against them. One interface with optional
 * halves rather than three, because the route normalises all three into one
 * row anyway and three shapes would only move that branch upstream.
 */
export interface CpPoolEvent {
  event: string;
  event_index: number;
  block_index: number;
  params: {
    asset_a: string;
    asset_b: string;
    source: string;
    tx_hash: string;
    /** Absent on OPEN_POOL, which cannot be invalid — the pool either opened
     *  or the event was never written. */
    status?: string;
    lp_asset?: string;
    reserve_a?: number | string;
    reserve_b?: number | string;
    quantity_a?: number | string;
    quantity_b?: number | string;
    quantity_minted?: number | string;
    quantity_destroyed?: number | string;
  };
}

/** Runaway bound, not a page budget. Chain-wide these three feeds are tens of
 *  events in total — a pool opens when a launch graduates and is otherwise
 *  touched by hand — so this is orders of magnitude above any real history. */
const MAX_POOL_EVENT_PAGES = 20;

/**
 * Pool creations, deposits and withdrawals across the whole chain, newest
 * first, unfiltered.
 *
 * Chain-wide and NOT per-asset, which is the opposite of how the order book
 * has to be read — and for the opposite reason. Orders are half a million
 * rows, so they can only be asked for one market at a time; these are counted
 * in tens, so one request per event type answers for every launch at once and
 * costs nothing extra as the site grows. The covered-set filter runs in the
 * route, where D1 is.
 *
 * A failed feed throws rather than returning what it had: a partial history
 * here is indistinguishable from a quiet one, and the caller decides.
 */
export async function fetchPoolEvents(name: string): Promise<CpPoolEvent[]> {
  const rows: CpPoolEvent[] = [];
  let cursor: number | null = null;
  for (let page = 0; page < MAX_POOL_EVENT_PAGES; page++) {
    const qs = cursor ? `&cursor=${cursor}` : "";
    const data: { result: CpPoolEvent[]; next_cursor: number | null } = await get(
      `/events/${name}?limit=500${qs}`,
    );
    rows.push(...(data.result ?? []));
    cursor = data.next_cursor;
    if (!cursor) return rows;
  }
  throw new Error(`pool event feed truncated after ${MAX_POOL_EVENT_PAGES} pages: ${name}`);
}

/** One fairminter by tx_hash — O(1), for the live room's poll tick. Never
 *  used by the main indexer pass, which already has every row from the
 *  bulk listing; this is only for the single asset someone is watching. */
export async function fetchFairminter(txHash: string): Promise<CpFairminter | null> {
  try {
    const data: { result: CpFairminter | null } = await get(
      `/fairminters/${txHash}?verbose=true`,
    );
    return data.result ?? null;
  } catch {
    return null;
  }
}

export async function fetchBlockHeight(): Promise<number> {
  return (await fetchNodeStatus()).height;
}

export interface NodeStatus {
  height: number;
  /** Core's release, `11.5.0`; null when the node does not say. */
  version: string | null;
}

/** The API root: how far the node has parsed and which Core release did it. */
export async function fetchNodeStatus(): Promise<NodeStatus> {
  const data: { result: { counterparty_height: number; version?: unknown } } = await get("/");
  const version = data.result.version;
  return {
    height: data.result.counterparty_height,
    version: typeof version === "string" && version ? version : null,
  };
}

export interface CpBlockHashes {
  block_index: number;
  block_hash: string | null;
  ledger_hash: string | null;
  messages_hash: string | null;
}

/** Core's consensus hashes for the newest `limit` blocks at or below `cursor`
 *  (the tip when absent), newest first. One request. */
export async function fetchBlockHashes(limit: number, cursor?: number): Promise<CpBlockHashes[]> {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (cursor !== undefined) qs.set("cursor", String(cursor));
  const data: { result: CpBlockHashes[] | null } = await get(`/blocks?${qs.toString()}`);
  return (data.result ?? []).map((b) => ({
    block_index: Number(b.block_index),
    block_hash: typeof b.block_hash === "string" ? b.block_hash : null,
    ledger_hash: typeof b.ledger_hash === "string" ? b.ledger_hash : null,
    messages_hash: typeof b.messages_hash === "string" ? b.messages_hash : null,
  }));
}

export interface CpAddressReceive {
  tx_index: number;
  tx_hash: string;
  block_index: number;
  source: string;
  destination: string;
  asset: string;
  quantity: number | string;
  status: string;
  msg_index: number;
  /** The address route currently returns sends, but keep the discriminator so
   * protocol escrow credits can never become burns if that route broadens. */
  send_type?: string;
}

export interface CpAddressReceivePage {
  result: CpAddressReceive[];
  next_cursor: number | null;
}

/**
 * Sends received by one address, newest first.
 *
 * The burn monitor uses this address-scoped route instead of polling the
 * chain-wide SEND event tables. That keeps a quiet tick to one tiny response
 * no matter how large Counterparty's send history becomes.
 */
export function fetchAddressReceives(
  address: string,
  limit: number,
  cursor?: number,
): Promise<CpAddressReceivePage> {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (cursor !== undefined) qs.set("cursor", String(cursor));
  return get<CpAddressReceivePage>(
    `/addresses/${encodeURIComponent(address)}/receives?${qs.toString()}`,
  );
}

/** Every confirmed send received by one address. This is only for rare
 * reconciliation/backfill work; the live monitor above reads a one-row probe
 * and then only the pages newer than its cursor. */
export async function fetchAllAddressReceives(address: string): Promise<CpAddressReceive[]> {
  const rows: CpAddressReceive[] = [];
  let cursor: number | null = null;
  for (let page = 0; page < 50; page++) {
    const result = await fetchAddressReceives(
      address,
      1_000,
      cursor === null ? undefined : cursor,
    );
    rows.push(...result.result);
    cursor = result.next_cursor;
    if (cursor === null) return rows;
  }
  throw new Error("Address receive pagination exceeded safety limit");
}

export interface CpAssetDestructionEvent {
  event_index: number;
  event: "ASSET_DESTRUCTION";
  tx_hash: string | null;
  block_index: number;
  params: {
    tx_hash: string;
    tx_index: number;
    block_index: number;
    source: string;
    asset: string;
    quantity: number | string;
    status: string;
    tag: string;
  };
}

export interface CpAssetDestructionPage {
  result: CpAssetDestructionEvent[];
  next_cursor: number | null;
}

/** Explicit Counterparty destroy messages, newest first. These are ledger
 * events rather than SEND rows, even though both permanently reduce supply. */
export function fetchAssetDestructions(
  limit: number,
  cursor?: number,
): Promise<CpAssetDestructionPage> {
  const qs = new URLSearchParams({ limit: String(limit) });
  if (cursor !== undefined) qs.set("cursor", String(cursor));
  return get<CpAssetDestructionPage>(
    `/events/ASSET_DESTRUCTION?${qs.toString()}`,
  );
}

/** Full destruction history for one-time reconciliation. The global feed is
 * currently small enough to backfill once; normal ticks use a one-row probe. */
export async function fetchAllAssetDestructions(): Promise<CpAssetDestructionEvent[]> {
  const rows: CpAssetDestructionEvent[] = [];
  let cursor: number | null = null;
  for (let page = 0; page < 50; page++) {
    const result = await fetchAssetDestructions(
      1_000,
      cursor === null ? undefined : cursor,
    );
    rows.push(...result.result);
    cursor = result.next_cursor;
    if (cursor === null) return rows;
  }
  throw new Error("Asset destruction pagination exceeded safety limit");
}

export interface CpAssetBalance {
  address: string | null;
  utxo_address?: string | null;
  quantity: number | string;
}

export interface CpAssetDispenser {
  source: string;
  origin?: string | null;
  status: number;
  dispense_count: number;
}

/** Full current holder list for one selected launch. This is cron-only: the
 * public dashboard reads the aggregate D1 row produced from it. */
export async function fetchAssetBalances(asset: string): Promise<CpAssetBalance[]> {
  const rows: CpAssetBalance[] = [];
  let cursor: number | null = null;
  for (let page = 0; page < 20; page++) {
    const qs: string = cursor === null ? "" : `&cursor=${cursor}`;
    const data: {
      result: CpAssetBalance[];
      next_cursor: number | null;
    } = await get(`/assets/${encodeURIComponent(asset)}/balances?limit=1000${qs}`);
    rows.push(...data.result);
    cursor = data.next_cursor;
    if (cursor === null) break;
  }
  return rows;
}

/** Dispensers are a separate sale route from pools and orders. The launch
 * worklist is at most ten assets, so reading by asset is bounded and avoids
 * the six-figure global dispenser event stream. */
export async function fetchAssetDispensers(asset: string): Promise<CpAssetDispenser[]> {
  const rows: CpAssetDispenser[] = [];
  let cursor: number | null = null;
  for (let page = 0; page < 20; page++) {
    const qs: string = cursor === null ? "" : `&cursor=${cursor}`;
    const data: {
      result: CpAssetDispenser[];
      next_cursor: number | null;
    } = await get(`/assets/${encodeURIComponent(asset)}/dispensers?limit=1000&verbose=true${qs}`);
    rows.push(...data.result);
    cursor = data.next_cursor;
    if (cursor === null) break;
  }
  return rows;
}

/** Unix time for one confirmed block. Used only by write-once historical
 * facts, never by a read route. A missing block is retryable, not time zero. */
export async function fetchBlockTime(blockIndex: number): Promise<number | null> {
  try {
    const data: { result: { block_time?: number } | null } = await get(
      `/blocks/${blockIndex}`,
    );
    const value = data.result?.block_time;
    return typeof value === "number" && value > 0 ? value : null;
  } catch {
    return null;
  }
}

/** The append-only creation event. Its own block_index is when the
 *  announcement confirmed — the one fact the /fairminters row stops being
 *  able to answer once a launch has opened. */
export async function fetchAnnounceFacts(
  txHash: string,
): Promise<{ announceBlock: number | null; originalDeadline: number | null }> {
  const data: {
    result: { block_index: number; params: { soft_cap_deadline_block: number } }[];
  } = await get(`/transactions/${txHash}/events/NEW_FAIRMINTER`);
  const event = data.result?.[0];
  return {
    announceBlock: event?.block_index ?? null,
    originalDeadline: event?.params?.soft_cap_deadline_block ?? null,
  };
}

export interface CpFairmint {
  tx_hash: string;
  /** Counterparty's global transaction counter, which is what orders two
   *  mints that landed in the SAME block — block_index alone cannot. Read for
   *  the crown's tiebreak; see migration 0013. */
  tx_index: number;
  block_index: number;
  source: string;
  earn_quantity: number | string;
  paid_quantity: number | string;
}

/** All mints for one fairminter, paginated to exhaustion. */
export async function fetchFairmints(fairminterTx: string): Promise<CpFairmint[]> {
  const rows: CpFairmint[] = [];
  let cursor: number | null = null;
  for (let page = 0; page < 50; page++) {
    const qs = cursor ? `&cursor=${cursor}` : "";
    const data: { result: CpFairmint[]; next_cursor: number | null } = await get(
      `/fairminters/${fairminterTx}/fairmints?limit=500${qs}`,
    );
    rows.push(...data.result);
    cursor = data.next_cursor;
    if (!cursor) break;
  }
  return rows;
}

export interface CpPool {
  asset_a: string;
  asset_b: string;
  reserve_a: number | string;
  reserve_b: number | string;
}

/**
 * A pool lookup that says whether it actually got an answer.
 *
 * The distinction is load-bearing, and collapsing it cost a launch its status. This is the
 * launched-versus-refunded oracle: no pool means the sale failed and the XCP went back. So a
 * `fetchPool` that returned null on a timeout was reporting "this launch refunded" every time the
 * node was slow — and SEISMONSTER, which had graduated with 529 XCP in its pool, was rewritten as
 * refunded and vanished from the site.
 *
 * A pool that does not exist answers 404. Anything else — a timeout, a 429, a 503 — is the node
 * declining to say, which is not the same as saying no. Only the first is an answer.
 */
export type PoolLookup = { known: true; pool: CpPool | null } | { known: false; deferred?: boolean };

/** Recovery must reconsider absent pools too. Read the complete set once,
 * rather than issuing one request for every historical refunded launch.
 * A failed/incomplete listing cannot establish absence for any asset. */
export async function fetchRecoveryPools(): Promise<
  { known: true; pools: Map<string, CpPool> } | { known: false; deferred?: boolean }
> {
  try {
    const pools = new Map<string, CpPool>();
    const seen = new Set<string>();
    let cursor: string | number | null = null;
    for (;;) {
      const suffix = cursor === null ? "" : `&cursor=${encodeURIComponent(cursor)}`;
      const data: { result: CpPool[]; next_cursor: string | number | null } =
        // Recovery only needs asset names and raw reserves. Verbose asset
        // metadata can push even a short pool list past Core's response cap.
        await get(`/pools?limit=100&verbose=false${suffix}`);
      if (!Array.isArray(data.result) || !("next_cursor" in data)) throw new Error("Incomplete pool listing");
      for (const pool of data.result) {
        if (typeof pool.asset_a !== "string" || typeof pool.asset_b !== "string"
          || pool.reserve_a == null || pool.reserve_b == null) throw new Error("Invalid pool listing");
        if (pool.asset_a === "XCP") pools.set(pool.asset_b, pool);
        else if (pool.asset_b === "XCP") pools.set(pool.asset_a, pool);
      }
      if (data.next_cursor === null) return { known: true, pools };
      if (!["string", "number"].includes(typeof data.next_cursor)
        || seen.has(String(data.next_cursor))) throw new Error("Invalid pool cursor");
      cursor = data.next_cursor;
      seen.add(String(cursor));
    }
  } catch (error) {
    return { known: false, deferred: error instanceof CounterpartyReadDeferred };
  }
}

export async function fetchPool(asset: string): Promise<PoolLookup> {
  const path = `/pools/${encodeURIComponent(asset)}/XCP?verbose=true`;
  try {
    const data: { result: CpPool | null } = await get(path);
    return { known: true, pool: data.result ?? null };
  } catch (error) {
    // 404 is the node telling us there is no such pool, which is exactly the fact being asked
    // for. Every other failure leaves the question open.
    if (error instanceof Error && error.message.endsWith("HTTP 404")) {
      return { known: true, pool: null };
    }
    return { known: false, deferred: error instanceof CounterpartyReadDeferred };
  }
}

export interface CpDispenser {
  tx_hash: string;
  give_quantity: number | string;
  give_remaining: number | string;
  satoshirate: number | string;
}

export interface CpPendingXcpDispense {
  dispenser_tx_hash: string;
  dispense_quantity: number | string;
}

/**
 * Open XCP dispensers, cheapest first — the book the project marks XCP at.
 *
 * Mirrors the web app's `fetchXcpDispensers` deliberately: the same filters
 * (no oracle-priced rows, 1 XCP per vend) so the alert quotes the same ask the
 * site prints. One page is enough because only the head of the book is ever
 * read; the standing pagination rule is about exhausting a listing you intend
 * to index, and this indexes nothing.
 */
export async function fetchXcpDispensers(): Promise<CpDispenser[]> {
  try {
    const data: { result: CpDispenser[] } = await get(
      `/assets/XCP/dispensers?status=open&exclude_with_oracle=true&sort=price:asc&limit=100`,
    );
    // rawEquals, not `=== 1e8`: give_quantity arrives as a raw integer that
    // may have come through parseJsonLossless as a string, and coercing money
    // to a double to compare it is the one thing this repo does not do.
    return (data.result ?? []).filter((d) => rawEquals(d.give_quantity, SATS_PER_UNIT));
  } catch {
    return [];
  }
}

/** Pending XCP fills used to project dispenser escrow through the mempool. */
export async function fetchPendingXcpDispenses(): Promise<CpPendingXcpDispense[]> {
  try {
    const data: { result: { params?: Partial<CpPendingXcpDispense> }[] } = await get(
      `/mempool/events/DISPENSE?limit=500`,
    );
    return (data.result ?? [])
      .map((event) => event.params)
      .filter(
        (params): params is CpPendingXcpDispense =>
          typeof params?.dispenser_tx_hash === "string" &&
          (typeof params.dispense_quantity === "number" ||
            typeof params.dispense_quantity === "string"),
      );
  } catch {
    return [];
  }
}

/** A filled trade against a TOKEN/XCP pair, either side. Both legs arrive in
 *  one row, which is what makes this cheap: the XCP amount never has to be
 *  chased through a separate, chain-wide feed. */
export interface CpMatch {
  [key: string]: unknown;
  id?: string;
  tx_hash?: string;
  tx_index?: number;
  tx1_hash?: string;
  tx1_index?: number;
  block_index: number;
  /** Pool match: the trader. The pool itself is the counterparty. */
  source?: string;
  /** Order match: `forward_asset` is what THIS address gets (order.py:697). */
  tx1_address?: string;
  /** Order match: the other side, who gets `backward_asset`. */
  tx0_address?: string;
  forward_asset: string;
  forward_quantity: number | string;
  backward_asset: string;
  backward_quantity: number | string;
  /** Real Unix seconds — the bucket a candle folds this fill into. */
  block_time?: number;
}

/**
 * Pool and order-book fills for one asset against XCP, newest first, stopping
 * as soon as a page reaches `sinceBlock`.
 *
 * Counterparty has no "since" filter, but it does return these in descending
 * block order, so an asset that hasn't traded since the last pass costs one
 * page and nothing else. `>=` rather than `>`: several fills can share the
 * boundary block, and the caller's INSERT OR IGNORE makes re-reading that one
 * block free.
 *
 * A mid-walk failure THROWS rather than returning what it had. This used to
 * `break` — which handed the caller a partial list indistinguishable from a
 * complete one, and the caller's high-water cursor then advanced past fills
 * the failed feed never delivered. Those fills became permanently
 * unreachable: the book probe only fires on strictly-newer matches, and the
 * candle fold's lastBlock guard would drop them even after a manual cursor
 * reset. An error must look like an error. The page cap exists only as a
 * runaway bound — far above any real pair's history — and hitting it is the
 * same lie a failed page was, so it throws too.
 */
const MAX_MATCH_PAGES = 200;

async function fetchMatches(path: string, sinceBlock: number): Promise<CpMatch[]> {
  const rows: CpMatch[] = [];
  let cursor: number | null = null;
  let limit = 500;
  let page = 0;
  while (page < MAX_MATCH_PAGES) {
    const qs = cursor ? `&cursor=${cursor}` : "";
    let data: { result: CpMatch[]; next_cursor: number | null };
    try {
      data = await get(
        `${path}${path.includes("?") ? "&" : "?"}limit=${limit}${qs}`,
      );
    } catch (error) {
      // Counterparty caps serialized responses at 8 MB (HTTP 422
      // response_too_large). Verbose match rows repeat asset descriptions on
      // every row, so an asset with a large description (e.g. MEMENOME at
      // ~147 KB/row) overflows at limit=500. Shrink the page size and retry
      // the same cursor without counting the rejected probe against the page
      // bound.
      if (error instanceof CounterpartyHttpError && error.status === 422 && limit > 1) {
        limit = Math.max(1, Math.floor(limit / 4));
        continue;
      }
      throw error;
    }
    page++;
    rows.push(...data.result);
    // Descending order means the oldest row on this page bounds the page: once
    // it is at or below what we already have, nothing older can be new.
    const oldest = data.result[data.result.length - 1];
    if (!oldest || oldest.block_index < sinceBlock) {
      return rows.filter((r) => r.block_index >= sinceBlock);
    }
    cursor = data.next_cursor;
    if (!cursor) return rows.filter((r) => r.block_index >= sinceBlock);
  }
  throw new Error(`match feed truncated after ${MAX_MATCH_PAGES} pages: ${path}`);
}

export function fetchPoolMatches(asset: string, sinceBlock: number): Promise<CpMatch[]> {
  return fetchMatches(`/pools/${encodeURIComponent(asset)}/XCP/matches?verbose=true`, sinceBlock);
}

export function fetchOrderMatches(asset: string, sinceBlock: number): Promise<CpMatch[]> {
  return fetchMatches(
    `/orders/${encodeURIComponent(asset)}/XCP/matches?status=completed&verbose=true`,
    sinceBlock,
  );
}

/**
 * The newest completed book match's block, or null when the pair has never
 * traded on the book. Legacy callers can treat a failed probe as no news;
 * the indexer requests strict failure reporting so its partial pass is visible.
 *
 * This is the cheap question behind the indexer's gate: a fill between two
 * resting orders moves no pool reserve, so the reserve check alone left book
 * fills unindexed until the next pool swap happened to force a pass. Same
 * feed and same descending-order guarantee `fetchMatches` already relies on;
 * one request, one row, no verbose.
 */
export async function fetchNewestOrderMatchBlock(asset: string, strict = false): Promise<number | null> {
  try {
    const data: { result: CpMatch[] } = await get(
      `/orders/${encodeURIComponent(asset)}/XCP/matches?status=completed&limit=1`,
    );
    return data.result?.[0]?.block_index ?? null;
  } catch (error) {
    if (strict) throw error;
    return null;
  }
}

/** Exact message order for the rare transaction that crosses more than one
 * venue or price level. Match listings omit event_index, so callers only use
 * this immutable transaction-local list when a transaction is ambiguous. */
export async function fetchTransactionEvents(txHash: string): Promise<CounterpartyEvent[]> {
  const data: { result: CounterpartyEvent[] } = await get(
    `/transactions/${encodeURIComponent(txHash)}/events?limit=1000`,
  );
  return data.result ?? [];
}
