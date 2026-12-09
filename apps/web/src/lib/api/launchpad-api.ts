/**
 * Reads the index from launchpad-api's D1 mirror instead of deriving it from
 * a few-hundred-row Counterparty fan-out on every request. Any failure —
 * timeout, non-200, an empty or malformed body — returns null, and the
 * caller falls back to the live derivation. The API is a cache with
 * provenance, not a new source of truth: nothing here is the only place a
 * fact lives.
 */
import type { Fairminter, LaunchPhase } from "@/lib/xcp69";
import type { MempoolMint } from "@/lib/api/counterparty";
import type { PendingDispense } from "@launchpad/xcp69/dispenser-price";
import type { MempoolOrder } from "@launchpad/xcp69/mempool";
import { PRICE_SCALE } from "@launchpad/xcp69/candles";
import { discard } from "@/lib/net";
import { type Raw, ratio } from "@/lib/numeric";

/**
 * The custom domain remains the canonical browser API origin and the host in
 * docs and examples. Deployed server renders use the direct Worker binding;
 * local development, static generation, browsers, and WebSockets continue to
 * use the public origin.
 *
 * NOT for a caching reason, despite the folklore. The Cache API is widely
 * described as a no-op on workers.dev subdomains; measured against this
 * worker on a fresh cache key it is not — both hosts returned
 * cf-cache-status: HIT identically. The edge cache in apps/api's read router
 * works on either. If that ever changes, this comment is the place that was
 * checked.
 *
 * LaunchRoom and SitePresence use wss://api.xcp.fun. The workers.dev host
 * stays enabled for older clients that still connect to its original URLs.
 */
const API_BASE = process.env.NEXT_PUBLIC_LAUNCHPAD_API_BASE ?? "https://api.xcp.fun";

type NextFetchInit = RequestInit & { next?: { revalidate?: number } };

interface WorkerBinding {
  fetch(request: Request): Promise<Response>;
}

/**
 * Calls launchpad-api through a service binding during deployed server
 * renders. This module is also used in Client Components, so the Cloudflare
 * runtime import must stay behind the server branch.
 */
/**
 * Every read here carries a deadline chosen for a visitor waiting on a page.
 * Static generation is not that: it saturates every core, and a three-second
 * timer created on a busy worker can expire before its fetch is even issued.
 * Observed directly, as a 0ms "operation was aborted due to timeout".
 *
 * The cost of that is not a missing section. Every caller in this file falls
 * back to deriving the same answer from Counterparty, which is three reads per
 * launch on the home page and ~260 on the swap page — so a spurious timeout
 * does not degrade the build, it stampedes a public node in the middle of one.
 * Twenty seconds is far past any healthy response from our own worker and well
 * inside the 180-second page budget.
 */
const BUILD_DEADLINE_MS = 20_000;

/**
 * The deadline for a server render that is not a build — in practice, an ISR
 * revalidation running in the background queue. Longer than the two to six
 * seconds these call sites ask for, because those numbers were chosen for a
 * browser, and shorter than a build's because the queue does hold a slot.
 */
const SERVER_DEADLINE_MS = 10_000;

/**
 * How long a server render may reuse an answer from this API when the caller
 * names no window of its own.
 *
 * Thirty seconds because the routes behind it are edge-cached for fifteen to
 * sixty on the API's side already, so a tighter number here buys freshness the
 * upstream is not offering anyway. Browsers are unaffected: they keep whatever
 * `cache` the caller set, which for the polled routes is `no-store`.
 */
const SERVER_REVALIDATE_S = 30;

async function launchpadApiFetch(path: string, init: NextFetchInit = {}): Promise<Response> {
  const url = `${API_BASE}${path}`;
  if (typeof window === "undefined") {
    // `cache: "no-store"` is here for polled routes, so a browser re-asking
    // every few seconds is actually re-asking. On the server it is wrong in
    // two different ways, and both were live.
    //
    // During static generation Next will not perform an uncached read at all,
    // so the call never happens, the helper sees a failure, and the page
    // silently takes its live-derivation fallback. Measured: zero
    // `/v2/launches?phase=` requests in a full production build, every build,
    // while the home page derived the same answer from a public node at three
    // reads per launch over every launch on the chain.
    //
    // During revalidation it is worse than useless, it throws: "Page changed
    // from static to dynamic at runtime /en/rewards, reason: revalidate: 0
    // fetch", observed in production. A page that declares `revalidate` cannot
    // contain a no-store read, and every caller here sits on one.
    //
    // So: no-store is a browser instruction. On the server the page's own
    // freshness window governs, and a caller that wants something tighter says
    // so with `next.revalidate`.
    const rest = { ...init };
    delete rest.cache;
    init = rest;
    if (init.next?.revalidate === undefined) {
      init.next = { ...init.next, revalidate: SERVER_REVALIDATE_S };
    }
    // Deadlines here were written for a visitor waiting on a fetch. No server
    // render is that. A build has nobody waiting at all, and an ISR
    // revalidation runs in the background queue after the visitor has already
    // been served the cached page — so in both, a short timer buys nothing and
    // costs a lot.
    //
    // It cost exactly that: "The revalidation for xcp.fun/ko/swap has failed
    // after 6 retries. It will not be tried again", alongside fourteen
    // TimeoutErrors in one queue invocation. A page that stops revalidating is
    // a far worse outcome than a background render taking ten seconds.
    init.signal = AbortSignal.timeout(
      process.env.NEXT_PHASE === "phase-production-build"
        ? BUILD_DEADLINE_MS
        : SERVER_DEADLINE_MS,
    );
  }

  if (typeof window === "undefined" && process.env.NEXT_PHASE !== "phase-production-build") {
    try {
      const { getCloudflareContext } = await import("@opennextjs/cloudflare");
      const { env, cf } = await getCloudflareContext({ async: true });
      const binding = (env as typeof env & { LAUNCHPAD_API?: WorkerBinding }).LAUNCHPAD_API;

      // Service bindings bypass Next's patched global fetch, so `init.next` is
      // ignored here (freshness in production Workers is governed by each
      // page's `export const revalidate` plus `launchpad-api`'s edge cache).
      // Strip `next` before constructing Request; `init.next` stays active on
      // the global `fetch(url, init)` path used by `next build` and `next dev`.
      if (cf && binding) {
        const bindingInit: RequestInit = { ...init };
        delete (bindingInit as NextFetchInit).next;
        return drained(await binding.fetch(new Request(url, bindingInit)));
      }
    } catch {
      // Next development and static generation use the configured public URL.
    }
  }

  return drained(await fetch(url, init));
}

/**
 * Every caller of `launchpadApiFetch` answers a failure with `return null` or
 * `return []` and never looks at the body — two dozen of them. Releasing the
 * connection here rather than at each call site means the next one added is
 * right by default. A successful response is untouched: the caller still owns
 * and reads it.
 */
async function drained(response: Response): Promise<Response> {
  if (!response.ok) await discard(response);
  return response;
}

interface ApiLaunchRow {
  tx_hash: string;
  tx_index: number;
  asset: string;
  asset_longname: string | null;
  source: string;
  divisible: number;
  start_block: number;
  end_block: number;
  price: string;
  quantity_by_price: string;
  hard_cap: string;
  /** Optional during the API/web rolling deploy. */
  burned_quantity?: string;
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
  phase: LaunchPhase;
  earned_quantity: string | null;
  paid_quantity: string | null;
  current_deadline_block: number;
  pool_xcp_sats: number;
  pool_xcp_reserve: string | null;
  pool_token_reserve: string | null;
  announce_block: number | null;
  original_deadline?: number | null;
  conforming?: number | null;
  minters: number;
  /** Optional because a worker older than migration 0012 does not send it. */
  last_mint_block?: number | null;
  /** Optional during the migration/API/web rolling deploy. */
  launch_time?: number | null;
  launch_xcp_usd?: number | null;
  /** Optional during the API/web rolling deploy. */
  display_description?: string | null;
  /** Graduated only: the price 24 hours ago in the candle unit (XCP sats per
   *  whole token × PRICE_SCALE), or the pool's opening ratio for a launch
   *  younger than that. Optional during the API/web rolling deploy. */
  price_24h_ago?: string | null;
}

export interface IndexedLaunch {
  fm: Fairminter;
  phase: LaunchPhase;
  /** True only for a verified verdict; detail reads can include rejected or
   *  not-yet-verified rows even though the listings filter those out. */
  conforming: boolean;
  xcpDepth: bigint;
  /** Live pool reserves. Their ratio is XCP sats per raw token unit, which
   *  prices a holding without a per-asset pool lookup. */
  poolXcpReserve: string | null;
  poolTokenReserve: string | null;
  /** The block the launch was ANNOUNCED in — its real age. `fm.block_index`
   *  is a stand-in for start_block on this path and can't answer that. */
  announceBlock: number | null;
  /** Immutable creation deadline, before an early settlement rewrites it. */
  originalDeadline: number | null;
  /** Distinct addresses that have minted. The one participation number every
   *  phase has, which is what makes it the cross-phase column in search. */
  minters: number;
  /** Block of this launch's most recent mint; null if it has never minted.
   *  What the crown is ordered by, and what the badge counts back from. */
  lastMintBlock: number | null;
  /** Fixed at graduation; current USD performance compares against this
   *  historical XCP/USD mark instead of cancelling XCP's own move. */
  launchTime: number | null;
  launchXcpUsd: number | null;
  /** XCP per whole token 24 hours ago — the 24h change's baseline. Null
   *  before graduation, and from a worker that does not send it yet. */
  priceDayAgoXcp: number | null;
  /** Creator prose from D1; null until the bounded metadata worklist resolves it. */
  displayDescription: string | null;
  /** Launch tokens actually destroyed, net of any pre-graduation pool reservation. */
  burnedQuantity: string;
}

function toFairminter(row: ApiLaunchRow): Fairminter {
  return {
    tx_hash: row.tx_hash,
    tx_index: row.tx_index,
    // Not stored (only used by the live path to order un-indexed rows);
    // start_block is a harmless stand-in since nothing downstream reads it.
    block_index: row.start_block,
    source: row.source,
    asset: row.asset,
    asset_longname: row.asset_longname,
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
    earned_quantity: row.earned_quantity,
    paid_quantity: row.paid_quantity,
  };
}

export interface FeeSummary {
  totalFeeSats: number;
  counted: number;
  mints: number;
}

interface ApiFeeSummary {
  total_fee_sats: number;
  counted: number;
  mints: number;
}

/** Bitcoin-side fee total for a launch's mints — data only apps/api has
 *  (fetched server-side from mempool.space, once per mint, ever); the live
 *  Counterparty derivation has no equivalent to fall back to, so a failure
 *  here just hides the stat. */
export async function fetchLaunchFees(asset: string): Promise<FeeSummary | null> {
  try {
    const res = await launchpadApiFetch(`/v2/launches/${asset}/fees`, {
      signal: AbortSignal.timeout(3_000),
      next: { revalidate: 60 },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: ApiFeeSummary | null };
    if (!data.result) return null;
    return {
      totalFeeSats: data.result.total_fee_sats,
      counted: data.result.counted,
      mints: data.result.mints,
    };
  } catch {
    return null;
  }
}

/**
 * The tradeable set from our own index, deepest pool first — or null.
 *
 * Null on any failure, like every other read in this file, so the caller falls
 * back to deriving it live. The API is a cache with provenance, not a new
 * source of truth.
 *
 * The fallback is not decoration here: it is ~260 requests at a public
 * Counterparty node per render, which is what this read exists to avoid. It is
 * a correctness net for a bad deploy, not a mode to run in.
 */
export async function fetchTradeableFromIndex(revalidate = 60): Promise<string[] | null> {
  // Giving up here does not mean showing less, it means asking Counterparty
  // for the same answer ~260 times, so it is worth a second try. The deadline
  // itself is handled centrally; see BUILD_DEADLINE_MS.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await launchpadApiFetch(`/v2/launches/tradeable`, {
        signal: AbortSignal.timeout(6_000),
        next: { revalidate },
      });
      if (!res.ok) {
        await discard(res);
        continue;
      }
      const data = (await res.json()) as { result?: { asset?: unknown }[] };
      if (!Array.isArray(data.result)) continue;
      const assets = data.result
        .map((row) => row.asset)
        .filter((asset): asset is string => typeof asset === "string" && asset.length > 0);
      // An empty index is indistinguishable from an index that has not been
      // built yet, and "nothing has graduated" is exactly the false statement
      // this whole change exists to stop pages from making. Fall back instead.
      if (assets.length > 0) return assets;
    } catch {
      // Try once more, then let the caller derive it live.
    }
  }
  return null;
}

export interface MempoolSnapshot {
  fairminters: Fairminter[];
  mints: MempoolMint[];
  orders: MempoolOrder[];
  /** Unconfirmed dispenser fills, for the one rule on the dispense page that
   *  has to be live: a dispenser with a pending fill is hidden, because a
   *  second buyer racing that transaction can forfeit BTC. */
  dispenses: PendingDispense[];
  /** Server-side fetch time, seconds. The client turns it into "updated Ns
   *  ago", and it comes from the response rather than from arrival so every
   *  tab sharing one cached answer agrees on its age. */
  fetchedAt: number;
}

export interface ResearchLaunchBehavior {
  asset: string;
  phase: "graduated" | "minting";
  minters: number;
  earnedQuantity: string | null;
  softCap: string;
  hardCap: string;
  burnedQuantity: string;
  poolXcpReserve: string | null;
  poolTokenReserve: string | null;
  behavior: {
    trackedMinters: number;
    holdingSignal: number;
    minterTraders: number;
    immediateDumpers: number;
    laterDumpers: number;
    dumpersExited: number;
    dumpersRemaining: number;
    dumperOverhang: string;
    fastDumpersExited: number;
    fastDumpersRemaining: number;
    fastDumperOverhang: string;
    knownFastMinters: number;
    knownFastInventory: string;
    repeatDumpMinters: number;
    repeatDumpInventory: string;
    heldWithoutSale: number;
    movedWithoutSale: number;
    sellersHolding: number;
    sellerBalance: string;
    dumpersHolding: number;
    dumperBalance: string;
    dispenserSellers: number;
    buyers: number;
    buyerOnly: number;
    boughtXcp: string;
    soldXcp: string;
  };
}

export interface RepeatFastExit {
  address: string;
  mintedLaunches: number;
  holdingLaunches: number;
  tradedLaunches: number;
  immediateDumpLaunches: number;
  laterDumpLaunches: number;
  exitedLaunches: number;
  graduatedNoSaleLaunches: number;
}

export interface ResearchBehaviorSnapshot {
  launches: ResearchLaunchBehavior[];
  cohorts: {
    minterAddresses: number;
    mintAndHolding: number;
    mintAndTrading: number;
    immediateDumpers: number;
    laterDumpers: number;
    buyers: number;
    graduatedMinterAddresses: number;
    graduatedNeverSold: number;
    sellerAddresses: number;
    redeployAndHold: number;
    redeployAndExit: number;
    holdWithoutRedeploy: number;
    exitWithoutRedeploy: number;
    redeployedPaid: string;
    repeatFast: RepeatFastExit[];
  };
  fastExitBlocks: number;
}

interface ApiResearchBehavior {
  asset: string;
  phase: "graduated" | "minting";
  minters: number;
  earned_quantity: string | null;
  soft_cap: string;
  hard_cap: string;
  burned_quantity?: string;
  pool_xcp_reserve: string | null;
  pool_token_reserve: string | null;
  behavior: {
    tracked_minters: number;
    holding_signal: number;
    minter_traders: number;
    immediate_dumpers: number;
    later_dumpers: number;
    dumpers_exited: number;
    dumpers_remaining: number;
    dumper_overhang: string;
    fast_dumpers_exited: number;
    fast_dumpers_remaining: number;
    fast_dumper_overhang: string;
    known_fast_minters: number;
    known_fast_inventory: string;
    repeat_dump_minters: number;
    repeat_dump_inventory: string;
    held_without_sale: number;
    moved_without_sale: number;
    sellers_holding: number;
    seller_balance_raw: string;
    fast_sellers_holding: number;
    fast_seller_balance_raw: string;
    dispenser_sellers: number;
    buyers: number;
    buyer_only: number;
    bought_xcp: string;
    sold_xcp: string;
  };
}

interface ApiRepeatFastExit {
  address: string;
  minted_launches: number;
  holding_launches: number;
  traded_launches: number;
  immediate_dump_launches: number;
  later_dump_launches: number;
  exited_launches: number;
  graduated_no_sale_launches: number;
}

/** Confirmed address behavior for the research dashboard. The 15-second
 * mempool snapshot is merged by the component instead of being cached here. */
export async function fetchResearchBehavior(): Promise<ResearchBehaviorSnapshot | null> {
  try {
    const res = await launchpadApiFetch(`/v2/research/behavior`, {
      signal: AbortSignal.timeout(8_000),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: ApiResearchBehavior[];
      cohorts?: {
        minter_addresses: number;
        mint_and_holding: number;
        mint_and_trading: number;
        immediate_dumpers: number;
        later_dumpers: number;
        buyers: number;
        graduated_minter_addresses: number;
        graduated_never_sold: number;
        seller_addresses: number;
        redeploy_and_hold: number;
        redeploy_and_exit: number;
        hold_without_redeploy: number;
        exit_without_redeploy: number;
        redeployed_paid_raw: string;
        repeat_fast: ApiRepeatFastExit[];
      };
      fast_exit_blocks?: number;
    };
    if (
      !Array.isArray(data.result) ||
      !data.cohorts ||
      typeof data.fast_exit_blocks !== "number"
    ) return null;
    return {
      launches: data.result.map((row) => ({
        asset: row.asset,
        phase: row.phase,
        minters: row.minters,
        earnedQuantity: row.earned_quantity,
        softCap: row.soft_cap,
        hardCap: row.hard_cap,
        burnedQuantity: row.burned_quantity ?? "0",
        poolXcpReserve: row.pool_xcp_reserve,
        poolTokenReserve: row.pool_token_reserve,
        behavior: {
          trackedMinters: row.behavior.tracked_minters,
          holdingSignal: row.behavior.holding_signal,
          minterTraders: row.behavior.minter_traders,
          immediateDumpers: row.behavior.immediate_dumpers,
          laterDumpers: row.behavior.later_dumpers,
          dumpersExited: row.behavior.dumpers_exited,
          dumpersRemaining: row.behavior.dumpers_remaining,
          dumperOverhang: row.behavior.dumper_overhang,
          fastDumpersExited: row.behavior.fast_dumpers_exited,
          fastDumpersRemaining: row.behavior.fast_dumpers_remaining,
          fastDumperOverhang: row.behavior.fast_dumper_overhang,
          knownFastMinters: row.behavior.known_fast_minters,
          knownFastInventory: row.behavior.known_fast_inventory,
          repeatDumpMinters: row.behavior.repeat_dump_minters,
          repeatDumpInventory: row.behavior.repeat_dump_inventory,
          heldWithoutSale: row.behavior.held_without_sale,
          movedWithoutSale: row.behavior.moved_without_sale,
          sellersHolding: row.behavior.sellers_holding,
          sellerBalance: row.behavior.seller_balance_raw,
          dumpersHolding: row.behavior.fast_sellers_holding,
          dumperBalance: row.behavior.fast_seller_balance_raw,
          dispenserSellers: row.behavior.dispenser_sellers,
          buyers: row.behavior.buyers,
          buyerOnly: row.behavior.buyer_only,
          boughtXcp: row.behavior.bought_xcp,
          soldXcp: row.behavior.sold_xcp,
        },
      })),
      cohorts: {
        minterAddresses: data.cohorts.minter_addresses,
        mintAndHolding: data.cohorts.mint_and_holding,
        mintAndTrading: data.cohorts.mint_and_trading,
        immediateDumpers: data.cohorts.immediate_dumpers,
        laterDumpers: data.cohorts.later_dumpers,
        buyers: data.cohorts.buyers,
        graduatedMinterAddresses: data.cohorts.graduated_minter_addresses,
        graduatedNeverSold: data.cohorts.graduated_never_sold,
        sellerAddresses: data.cohorts.seller_addresses,
        redeployAndHold: data.cohorts.redeploy_and_hold,
        redeployAndExit: data.cohorts.redeploy_and_exit,
        holdWithoutRedeploy: data.cohorts.hold_without_redeploy,
        exitWithoutRedeploy: data.cohorts.exit_without_redeploy,
        redeployedPaid: data.cohorts.redeployed_paid_raw,
        repeatFast: (data.cohorts.repeat_fast ?? []).map((row) => ({
          address: row.address,
          mintedLaunches: row.minted_launches,
          holdingLaunches: row.holding_launches,
          tradedLaunches: row.traded_launches,
          immediateDumpLaunches: row.immediate_dump_launches,
          laterDumpLaunches: row.later_dump_launches,
          exitedLaunches: row.exited_launches,
          graduatedNoSaleLaunches: row.graduated_no_sale_launches,
        })),
      },
      fastExitBlocks: data.fast_exit_blocks,
    };
  } catch {
    return null;
  }
}

/**
 * The mempool, already filtered to XCP-69.
 *
 * This used to be two Counterparty requests plus a launch-index download, run
 * independently by every open tab — the header chip carries the poll and the
 * header is on every page. Behind the API's edge cache it is one request, and
 * a thousand tabs collapse into roughly one Counterparty call per colo.
 *
 * Returns null on any failure so the caller can hold its last good answer
 * rather than blink the chip out over one bad request.
 */
export async function fetchMempoolSnapshot(): Promise<MempoolSnapshot | null> {
  try {
    const res = await launchpadApiFetch(`/v2/mempool`, {
      signal: AbortSignal.timeout(6_000),
      // A polled endpoint must never be answered by the browser's own cache:
      // the poll IS the freshness, and a cached reply makes it a timer that
      // reports the same answer forever. Not theoretical here — Cloudflare
      // rewrites `max-age` on anything it serves from its cache to the zone's
      // Browser Cache TTL, so this route asks for 30 seconds and the browser
      // is told four hours.
      //
      // The edge cache is what protects D1, and it is untouched by this: the
      // request still stops at the colo, it just stops being answered from
      // memory in the tab.
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: {
        fairminters?: Fairminter[];
        mints?: MempoolMint[];
        orders?: MempoolOrder[];
        dispenses?: PendingDispense[];
        fetched_at?: number;
      };
    };
    if (!data.result) return null;
    return {
      fairminters: data.result.fairminters ?? [],
      mints: data.result.mints ?? [],
      orders: data.result.orders ?? [],
      dispenses: data.result.dispenses ?? [],
      // Seconds on the wire, milliseconds here — the unit changes at this
      // boundary and nowhere else, so callers can treat it like any other
      // Date.now() value. Falls back to arrival time if the field is absent,
      // since "updated Ns ago" reading 1970 is worse than being a moment off.
      fetchedAt: data.result.fetched_at ? data.result.fetched_at * 1000 : Date.now(),
    };
  } catch {
    return null;
  }
}

export interface MyLaunch {
  txHash: string;
  asset: string;
  phase: LaunchPhase;
  status: string;
  conforming: boolean | null;
  announceBlock: number | null;
}

interface ApiMyLaunchRow {
  tx_hash: string;
  asset: string;
  phase: LaunchPhase;
  status: string;
  conforming: number | null;
  announce_block: number | null;
}

/** A connected wallet's own launches — unfiltered by conformance verdict,
 *  since this is the creator's own view, not the public index. */
export async function fetchLaunchesBySource(source: string): Promise<MyLaunch[] | null> {
  try {
    const res = await launchpadApiFetch(`/v2/launches/by/${encodeURIComponent(source)}`, {
      signal: AbortSignal.timeout(3_000),
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: ApiMyLaunchRow[] };
    if (!Array.isArray(data.result)) return null;
    return data.result.map((row) => ({
      txHash: row.tx_hash,
      asset: row.asset,
      phase: row.phase,
      status: row.status,
      conforming: row.conforming === null ? null : Boolean(row.conforming),
      announceBlock: row.announce_block,
    }));
  } catch {
    return null;
  }
}

export interface MintRecord {
  txHash: string;
  asset: string;
  phase: LaunchPhase;
  divisible: boolean;
  block: number;
  earned: string;
  paid: string;
}

interface ApiMintRow {
  tx_hash: string;
  asset: string;
  phase: LaunchPhase;
  divisible: number;
  block_index: number;
  earn_quantity: string;
  paid_quantity: string;
}

/** An address's mints across every launch. Only apps/api can answer this —
 *  the on-chain ledger records a mint's XCP leg without naming the asset. */
export async function fetchMintsBySource(source: string): Promise<MintRecord[] | null> {
  try {
    const rows: ApiMintRow[] = [];
    let offset = 0;
    do {
      const res = await launchpadApiFetch(
        `/v2/mints/by/${encodeURIComponent(source)}?limit=1000&offset=${offset}`,
        { signal: AbortSignal.timeout(3_000), cache: "no-store" },
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { result?: ApiMintRow[]; next_offset?: number | null };
      if (!Array.isArray(data.result)) return null;
      rows.push(...data.result);
      if (data.next_offset === null || data.next_offset === undefined) break;
      offset = data.next_offset;
    } while (offset <= 100_000);
    return rows.map((r) => ({
      txHash: r.tx_hash,
      asset: r.asset,
      phase: r.phase,
      divisible: Boolean(r.divisible),
      block: r.block_index,
      earned: r.earn_quantity,
      paid: r.paid_quantity,
    }));
  } catch {
    return null;
  }
}

export interface AssetEvent {
  event: string;
  asset: string;
  block: number;
  tokenDelta: string;
  xcpDelta: string;
  kind: string;
}

interface ApiEventRow {
  event: string;
  asset: string;
  block_index: number;
  token_delta: string;
  xcp_delta: string;
  kind: string;
}

/** An address's trades on XCP-69 assets, from the indexer. One request,
 *  answered by an index — the browser no longer walks the whole ledger. */
export async function fetchEventsBySource(source: string): Promise<AssetEvent[] | null> {
  try {
    const rows: ApiEventRow[] = [];
    let offset = 0;
    do {
      const res = await launchpadApiFetch(
        `/v2/events/by/${encodeURIComponent(source)}?limit=2000&offset=${offset}`,
        { signal: AbortSignal.timeout(3_000), cache: "no-store" },
      );
      if (!res.ok) return null;
      const data = (await res.json()) as { result?: ApiEventRow[]; next_offset?: number | null };
      if (!Array.isArray(data.result)) return null;
      rows.push(...data.result);
      if (data.next_offset === null || data.next_offset === undefined) break;
      offset = data.next_offset;
    } while (offset <= 100_000);
    return rows.map((r) => ({
      event: r.event,
      asset: r.asset,
      block: r.block_index,
      tokenDelta: r.token_delta,
      xcpDelta: r.xcp_delta,
      kind: r.kind,
    }));
  } catch {
    return null;
  }
}

export interface LaunchpadAddressSummary {
  mints: {
    transactions: number;
    launches: number;
    paid_xcp: string;
  };
  market: {
    fills: number;
    assets: number;
    bought_xcp: string;
    sold_xcp: string;
  };
  asset: {
    mints: number;
    buys: number;
    sells: number;
    /** Optional during a rolling deploy while an older edge response expires. */
    minted_xcp?: string;
    bought_xcp: string;
    sold_xcp: string;
    tracked: {
      quantity: string;
      cost_xcp: string;
      realized_pnl_xcp: string;
      complete: boolean;
    };
  };
}

/** One hover-gated request over xcp.fun indexes; no explorer fan-out. */
export async function fetchLaunchpadAddressSummary(
  source: string,
  asset: string,
): Promise<LaunchpadAddressSummary | null> {
  try {
    const res = await launchpadApiFetch(
      `/v2/addresses/${encodeURIComponent(source)}/summary?asset=${encodeURIComponent(asset)}`,
      { signal: AbortSignal.timeout(3_000) },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: LaunchpadAddressSummary };
    return data.result ?? null;
  } catch {
    return null;
  }
}

function toIndexedLaunch(row: ApiLaunchRow): IndexedLaunch {
  return {
    fm: toFairminter(row),
    phase: row.phase,
    conforming: row.conforming === 1,
    xcpDepth: BigInt(Math.trunc(row.pool_xcp_sats) || 0),
    poolXcpReserve: row.pool_xcp_reserve,
    poolTokenReserve: row.pool_token_reserve,
    announceBlock: row.announce_block ?? null,
    originalDeadline: row.original_deadline ?? null,
    minters: row.minters,
    lastMintBlock: row.last_mint_block ?? null,
    launchTime: row.launch_time ?? null,
    launchXcpUsd: row.launch_xcp_usd ?? null,
    // The candle unit divided by the scale the candles route also reports,
    // so this baseline and the chart's closes are the same number.
    priceDayAgoXcp: row.price_24h_ago ? ratio(row.price_24h_ago, PRICE_SCALE) : null,
    displayDescription: row.display_description?.trim() || null,
    burnedQuantity: row.burned_quantity ?? "0",
  };
}

/** USD → other currencies from the API's ECB mirror; the browser's currency
 *  switch is the only caller. Null means dollars for this page view. */
export interface FxRates {
  base: "USD";
  date: string;
  rates: Record<string, number>;
}

export async function fetchFxRates(): Promise<FxRates | null> {
  try {
    const res = await launchpadApiFetch("/v2/fx", { signal: AbortSignal.timeout(6_000) });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: FxRates };
    return data.result && data.result.rates ? data.result : null;
  } catch {
    return null;
  }
}

/** One indexed launch, including its full mirrored creator description. */
export async function fetchIndexedLaunch(asset: string, revalidate = 60): Promise<IndexedLaunch | null> {
  try {
    const res = await launchpadApiFetch(`/v2/launches/${encodeURIComponent(asset)}`, {
      signal: AbortSignal.timeout(3_000),
      cache: "no-store",
      next: { revalidate },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: ApiLaunchRow | null };
    return data.result ? toIndexedLaunch(data.result) : null;
  } catch {
    return null;
  }
}

/** Every phase's top `perPhase` in one response — a universe to price a
 *  holding against, not a list to read. The homepage pages with
 *  {@link fetchLaunchPage} instead; this is what the profile and portfolio
 *  views ask for when they need every launch they might hold. */
export async function fetchIndexedLaunches(
  perPhase: number,
): Promise<IndexedLaunch[] | null> {
  try {
    const res = await launchpadApiFetch(`/v2/launches?per_phase=${perPhase}`, {
      signal: AbortSignal.timeout(3_000),
      next: { revalidate: 60 },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: ApiLaunchRow[] };
    if (!Array.isArray(data.result)) return null;
    return data.result.map(toIndexedLaunch);
  } catch {
    return null;
  }
}

/** One page of one phase, and how many that phase holds in total. */
export interface IndexedPage {
  rows: IndexedLaunch[];
  total: number;
  /**
   * The launch that minted most recently, out of everything still minting.
   *
   * Comes from the worker rather than being picked out of `rows`, because it
   * is a fact about the phase and `rows` is one page of it — the reigning
   * launch is usually NOT on the page being shown. Null on every phase but
   * minting, null before anything has minted, and null from a worker too old
   * to know the field.
   */
  king: IndexedLaunch | null;
}

/**
 * Ordinary offset/limit paging over one phase.
 *
 * Called from the server for a section's first page and from the browser for
 * every page after it, so it takes no Next-specific fetch options — the edge
 * cache in front of the worker is what makes it cheap in both places, and a
 * `next.revalidate` hint would be ignored in a browser anyway.
 *
 * `total` counts the phase, not the page. It travels with the rows because a
 * pager that gets its length from somewhere else is a pager that can disagree
 * with the list it sits under — which is exactly the bug this replaced, where
 * the heading counted the table via /v2/stats and the pager divided a
 * fixed-size prefetch that had already clipped the phase.
 *
 * Null on any failure, like every other reader here: the caller keeps whatever
 * it was already showing rather than blanking a section over one bad request.
 */
export async function fetchLaunchPage(
  phase: LaunchPhase,
  /** Omit for the phase's default ordering. Left out rather than spelled out
   *  so the default has exactly one definition — DEFAULT_SORT in
   *  apps/api/src/queries/launches.ts — instead of a copy on this side that
   *  could quietly disagree with it. */
  sort: string | undefined,
  limit: number,
  offset: number,
  /** When present, exclude launches this address has already minted. The
   *  worker applies it before LIMIT so totals and paging remain truthful. */
  unmintedBy?: string,
  /** The chain tip. Only `sort=pace` reads it — it is the one ordering that
   *  is a rate against the clock rather than a level — and it is left out
   *  otherwise so every other page keeps one cache key per block instead of
   *  a new one. */
  tip?: number,
): Promise<IndexedPage | null> {
  try {
    const qs =
      `phase=${phase}&limit=${limit}&offset=${offset}` +
      (sort ? `&sort=${encodeURIComponent(sort)}` : "") +
      (tip ? `&tip=${Math.trunc(tip)}` : "") +
      (unmintedBy ? `&unminted_by=${encodeURIComponent(unmintedBy)}` : "");
    const res = await launchpadApiFetch(`/v2/launches?${qs}`, {
      signal: AbortSignal.timeout(6_000),
      // See fetchMempoolSnapshot: this is the other polled route, and the
      // section refresh is only a refresh if the browser actually asks.
      cache: "no-store",
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: ApiLaunchRow[];
      total?: number;
      king?: ApiLaunchRow | null;
    };
    if (!Array.isArray(data.result)) return null;
    // A response without `total` is not a page — it is an OLDER WORKER, which
    // ignores `phase` entirely and answers the per_phase query instead: every
    // phase mixed together, twelve rows, no count. Rendering that into a
    // single phase's section would fill all three sections with the same
    // twelve launches. Treating it as a failure sends the caller to its live
    // Counterparty derivation, which is correct if slower, and means the two
    // deploys can land in either order without a window of wrong pages.
    if (typeof data.total !== "number") return null;
    return {
      rows: data.result.map(toIndexedLaunch),
      total: data.total,
      // Absent rather than null on a worker that predates the crown, which is
      // the same thing to every reader of this: no one is reigning.
      king: data.king ? toIndexedLaunch(data.king) : null,
    };
  } catch {
    return null;
  }
}

/** The twelve columns /v2/launches/index returns, raw. Quantities stay
 *  strings: this side owns the arithmetic (see toSearchRow), and a float
 *  computed on the server would be a second implementation of it. */
export interface SearchIndexEntry {
  asset: string;
  asset_longname: string | null;
  source: string;
  phase: string;
  announce_block: number | null;
  start_block: number;
  minters: number;
  earned_quantity: string | null;
  soft_cap: string;
  hard_cap: string;
  burned_quantity?: string;
  pool_xcp_reserve: string | null;
  pool_token_reserve: string | null;
}

/**
 * Every conforming launch, for search.
 *
 * Unpaged on purpose. Search is a membership question — someone typing an
 * exact ticker has said what they want — and answering "no such launch"
 * because it fell outside a window is a worse failure than a short list.
 *
 * Fetched when the search dialog first opens rather than with the page, so a
 * visit that never searches never pays for it.
 */
export async function fetchSearchIndex(): Promise<SearchIndexEntry[] | null> {
  try {
    const res = await launchpadApiFetch(`/v2/launches/index`, {
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: SearchIndexEntry[] };
    return Array.isArray(data.result) ? data.result : null;
  } catch {
    return null;
  }
}

interface ApiCandleRow {
  bucket_start: number;
  open: string;
  high: string;
  low: string;
  close: string;
  volume_xcp: string;
  trades: number;
  last_block: number;
}

/** One OHLCV bucket, prices already divided down to XCP per whole token. */
export interface ChartCandle {
  time: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volumeXcpRaw: string;
  trades: number;
  lastBlock: number;
}

/**
 * The folded price series for a pair.
 *
 * Returns null — not an empty array — on any failure OR when the table has
 * nothing yet, because those are the same situation from the caller's side:
 * the API is a cache with provenance, and the caller still has the live
 * Counterparty derivation to fall back to. An empty array would claim
 * authoritatively that this pair has never traded.
 *
 * The prices come back scaled by the `scale` the API reports rather than a
 * constant copied to this side, so the two can never drift apart.
 */
export async function fetchCandles(
  asset: string,
  resolution: "1h" | "1d",
  limit = 500,
): Promise<ChartCandle[] | null> {
  try {
    const res = await launchpadApiFetch(
      `/v2/candles/${encodeURIComponent(asset)}?resolution=${resolution}&limit=${limit}`,
      { signal: AbortSignal.timeout(3_000), next: { revalidate: 60 } },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: ApiCandleRow[];
      scale?: string;
    };
    if (!data.result || data.result.length === 0) return null;
    const scale = Number(data.scale ?? "100000000");
    if (!Number.isFinite(scale) || scale <= 0) return null;
    return data.result.map((r) => ({
      time: r.bucket_start,
      open: Number(r.open) / scale,
      high: Number(r.high) / scale,
      low: Number(r.low) / scale,
      close: Number(r.close) / scale,
      volumeXcpRaw: r.volume_xcp,
      trades: r.trades,
      lastBlock: r.last_block,
    }));
  } catch {
    return null;
  }
}

export interface LaunchStats {
  /** Optional during API/web rollout. Missing is unavailable, not zero. */
  ecosystem?: {
    height: number;
    trades_daily: { bucket: number; n: number; xcp: string }[];
    burns_daily: { bucket: number; asset: string; divisible: number; n: number; quantity: string }[];
  };
  counts: { scheduled: number; minting: number; graduated: number; refunded: number };
  total: number;
  activity: {
    mints: number;
    minters: number;
    /** XCP satoshi paid into every conforming launch, ever. */
    paid_xcp: number;
    /** XCP satoshi currently committed to launches still minting. */
    active_xcp: number;
    /** Bitcoin satoshi spent on mint transaction fees. */
    fee_sats: number;
    /** Mints whose Bitcoin fee has been indexed. */
    fee_samples?: number;
    /** Median observed Bitcoin fee per mint transaction. */
    median_fee_sats?: number;
  };
  markets?: {
    /** XCP satoshi currently held across graduated pools. */
    pool_xcp: number;
    /** Current combined graduated market cap, in XCP satoshi. */
    market_cap_xcp: number;
    /** XCP satoshi that has changed hands trading XCP-69 assets, ever. */
    trade_xcp?: number;
    /** Same volume split by UTC trade day for historical USD marking. */
    trade_daily?: { time: number; xcp: number }[];
  };
  /** Mints per ~144-block bucket; `bucket` is `block_index / 144`. */
  daily: { bucket: number; n: number; minters: number }[];
  /** Refunded launch closures per ~144-block bucket. */
  refunds_daily: { bucket: number; n: number; xcp: number }[];
  blocks_per_bucket: number;
}

/** How many conforming launches sit in each phase. Null on any failure — the
 *  homepage shows section counts when it has them and simply omits them when
 *  it doesn't, rather than rendering a confident zero. */
export async function fetchLaunchStats(height = 0, includeActivity = false): Promise<LaunchStats | null> {
  try {
    const path = includeActivity ? "/v2/stats?activity=1" : `/v2/stats?height=${height}`;
    const res = await launchpadApiFetch(path, {
      signal: AbortSignal.timeout(3_000),
      next: { revalidate: 60 },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: LaunchStats };
    return data.result ?? null;
  } catch {
    return null;
  }
}

export interface CommunityRow {
  tag: string;
  /** Minting addresses that created a card in the collection. */
  creators: number;
  /** Minting addresses that hold a card there but created none. */
  collectors: number;
  members: number;
  /** The graduated launch this community is most present in, by share of that launch's minters. */
  top: { asset: string; minters: number; share: number } | null;
  /** XCP satoshi its members have committed to mints, raw, as text. */
  paid_xcp?: string;
}

export interface Communities {
  /** Every address that has minted a conforming launch. */
  minters: number;
  /** Of those, how many belong to at least one known collection. */
  represented: number;
  /** Distinct minting addresses that created a card in any collection. Absent from a cached answer older than the field. */
  creators?: number;
  /** Distinct minting addresses that hold cards but created none. */
  collectors?: number;
  /** XCP satoshi committed to every conforming mint, raw, as text. */
  paid_xcp?: string;
  communities: CommunityRow[];
}

/** Which Counterparty communities the minters come from; refreshed a few times a day. */
export async function fetchCommunities(): Promise<Communities | null> {
  try {
    // The page revalidates every minute; a longer data-cache window here
    // would let one failed build-time fetch hide the section for that long.
    const res = await launchpadApiFetch(`/v2/communities`, {
      signal: AbortSignal.timeout(8_000),
      next: { revalidate: 60 },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: Communities };
    return data.result ?? null;
  } catch {
    return null;
  }
}

export interface MinterEarning {
  source: string;
  mints: number;
  launches: number;
  /** Raw XCP satoshi committed. */
  paid: string;
}

interface ApiMinterRow {
  source: string;
  mints: number;
  launches: number;
  paid: string;
}

/** The rewards leaderboard — who has minted, most first. Counted per mint
 *  TRANSACTION, the unit the reward is actually paid in. */
export async function fetchMinterEarnings(
  limit = 25,
  source?: string,
  offset = 0,
): Promise<MinterEarning[]> {
  try {
    const qs = `limit=${limit}${offset > 0 ? `&offset=${offset}` : ""}${source ? `&source=${encodeURIComponent(source)}` : ""}`;
    const res = await launchpadApiFetch(`/v2/minters?${qs}`, {
      signal: AbortSignal.timeout(3_000),
      next: { revalidate: 60 },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { result?: ApiMinterRow[] };
    if (!Array.isArray(data.result)) return [];
    return data.result.map((r) => ({
      source: r.source,
      mints: r.mints,
      launches: r.launches,
      paid: r.paid,
    }));
  } catch {
    return [];
  }
}

export type RewardTransactionMethod = "mpma" | "enhanced_send";
export type RewardTransactionStatus = "broadcast" | "confirmed" | "replaced" | "failed";
export type VisibleRewardTransactionStatus = Extract<
  RewardTransactionStatus,
  "broadcast" | "confirmed"
>;

export interface RewardPayout {
  batchId: string;
  asset: string;
  firstMintNumber: number;
  cutoffMintNumber: number;
  mintCount: number;
  quantity: string;
  txHash: string;
  method: RewardTransactionMethod;
  status: VisibleRewardTransactionStatus;
  confirmedBlock: number | null;
}

export interface RewardAccount {
  source: string;
  earnedMints: number;
  launches: number;
  /** Raw XCP committed by eligible mint transactions. */
  committedXcp: string;
  /** Raw MINTS earned over the programme lifetime; never a wallet balance. */
  lifetimeEarnedQuantity: string;
  /** Raw MINTS attached to confirmed reward transactions. */
  paidQuantity: string;
  /** Raw MINTS attached to broadcast, not-yet-confirmed transactions. */
  sentPendingQuantity: string;
  /** Raw MINTS earned but not yet attached to a transaction. */
  awaitingQuantity: string;
  hasRewardTx: boolean;
  payouts: RewardPayout[];
}

interface ApiRewardPayout {
  batch_id: string;
  asset: string;
  first_mint_number: number;
  cutoff_mint_number: number;
  mint_count: number;
  quantity: string;
  tx_hash: string;
  method: RewardTransactionMethod;
  status: VisibleRewardTransactionStatus;
  confirmed_block: number | null;
}

interface ApiRewardAccount {
  source: string;
  earned_mints: number;
  launches: number;
  committed_xcp: string;
  lifetime_earned_quantity: string;
  paid_quantity: string;
  sent_pending_quantity: string;
  awaiting_quantity: string;
  has_reward_tx: boolean;
  payouts: ApiRewardPayout[];
}

/** One address's programme ledger. Null means it has no eligible mints. */
export async function fetchRewardAccount(source: string): Promise<RewardAccount | null> {
  try {
    const res = await launchpadApiFetch(`/v2/rewards/by/${encodeURIComponent(source)}`, {
      signal: AbortSignal.timeout(3_000),
      next: { revalidate: 60 },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: ApiRewardAccount | null };
    const row = data.result;
    if (!row) return null;
    return {
      source: row.source,
      earnedMints: row.earned_mints,
      launches: row.launches,
      committedXcp: row.committed_xcp,
      lifetimeEarnedQuantity: row.lifetime_earned_quantity,
      paidQuantity: row.paid_quantity,
      sentPendingQuantity: row.sent_pending_quantity,
      awaitingQuantity: row.awaiting_quantity,
      hasRewardTx: row.has_reward_tx,
      payouts: row.payouts.map((p) => ({
        batchId: p.batch_id,
        asset: p.asset,
        firstMintNumber: p.first_mint_number,
        cutoffMintNumber: p.cutoff_mint_number,
        mintCount: p.mint_count,
        quantity: p.quantity,
        txHash: p.tx_hash,
        method: p.method,
        status: p.status,
        confirmedBlock: p.confirmed_block,
      })),
    };
  } catch {
    return null;
  }
}

export interface RewardBatchTransaction {
  txHash: string;
  method: RewardTransactionMethod;
  status: RewardTransactionStatus;
  btcFeeSats: number | null;
  recoverableSats: number | null;
  confirmedBlock: number | null;
}

export interface RewardBatch {
  id: string;
  asset: string;
  firstMintNumber: number;
  cutoffMintNumber: number;
  cutoffBlock: number;
  eligibleMints: number;
  recipientCount: number;
  totalQuantity: string;
  sentRecipientCount: number;
  sentQuantity: string;
  status: "frozen" | "broadcast" | "confirmed" | "failed";
  createdAt: number;
  broadcastAt: number | null;
  confirmedAt: number | null;
  transactions: RewardBatchTransaction[];
}

interface ApiRewardBatch {
  id: string;
  asset: string;
  first_mint_number: number;
  cutoff_mint_number: number;
  cutoff_block: number;
  eligible_mints: number;
  recipient_count: number;
  total_quantity: string;
  sent_recipient_count: number;
  sent_quantity: string;
  status: RewardBatch["status"];
  created_at: number;
  broadcast_at: number | null;
  confirmed_at: number | null;
  transactions: Array<{
    tx_hash: string;
    method: RewardTransactionMethod;
    status: RewardTransactionStatus;
    btc_fee_sats: number | null;
    recoverable_sats: number | null;
    confirmed_block: number | null;
  }>;
}

/** Public distributions; frozen batches without a tx never appear here. */
export async function fetchRewardBatches(): Promise<RewardBatch[]> {
  try {
    const res = await launchpadApiFetch(`/v2/rewards/batches`, {
      signal: AbortSignal.timeout(3_000),
      next: { revalidate: 60 },
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { result?: ApiRewardBatch[] };
    if (!Array.isArray(data.result)) return [];
    return data.result.map((b) => ({
      id: b.id,
      asset: b.asset,
      firstMintNumber: b.first_mint_number,
      cutoffMintNumber: b.cutoff_mint_number,
      cutoffBlock: b.cutoff_block,
      eligibleMints: b.eligible_mints,
      recipientCount: b.recipient_count,
      totalQuantity: b.total_quantity,
      sentRecipientCount: b.sent_recipient_count,
      sentQuantity: b.sent_quantity,
      status: b.status,
      createdAt: b.created_at,
      broadcastAt: b.broadcast_at,
      confirmedAt: b.confirmed_at,
      transactions: b.transactions.map((tx) => ({
        txHash: tx.tx_hash,
        method: tx.method,
        status: tx.status,
        btcFeeSats: tx.btc_fee_sats,
        recoverableSats: tx.recoverable_sats,
        confirmedBlock: tx.confirmed_block,
      })),
    }));
  } catch {
    return [];
  }
}

/* --------------------------------------------------------------------- */
/* The sitewide activity tape                                            */
/* --------------------------------------------------------------------- */

/**
 * /activity's four feeds.
 *
 * Same wire discipline as the rest of this file: apps/api serves D1 column
 * names, and the mapping to the camelCase the components read happens exactly
 * here. Quantities stay `Raw` — strings on the wire, never parsed into a
 * double on the way past — so the page can divide them at full precision.
 *
 * Each returns null on any failure rather than an empty array. A tape that
 * blanks itself on one bad request is worse than one that holds its last good
 * answer, and the caller cannot tell the two apart from `[]`.
 */
export interface ActivityMint {
  txHash: string;
  asset: string;
  source: string;
  block: number;
  earned: Raw;
  paid: Raw;
  divisible: boolean;
  /** The launch's phase — whether this mint became tokens, became a refund,
   *  or is still escrowed with the question open. */
  phase: LaunchPhase;
}

export interface ActivityTrade {
  key: string;
  txHash: string | null;
  asset: string;
  address: string;
  block: number;
  /** Signed from the address's side: tokens in is positive. */
  tokenDelta: Raw;
  xcpDelta: Raw;
  side: "buy" | "sell";
  venue: "pool" | "book";
  divisible: boolean;
  /** The other party of a book fill; null for pool fills. */
  counterpartyAddress: string | null;
}

export interface ActivityBurn {
  key: string;
  txHash: string;
  asset: string;
  source: string;
  destination: string;
  block: number;
  quantity: Raw;
}

/** Counterparty names four; `partial` is derived by apps/api because "open,
 *  but partly taken" is the state a reader most needs and the one the protocol
 *  does not name. There is no `closed` — filled, cancelled and expired are the
 *  three ways an order ends. */
export type OrderState = "open" | "partial" | "filled" | "cancelled" | "expired";

export interface ActivityOrder {
  txHash: string;
  asset: string;
  source: string;
  side: "buy" | "sell";
  state: OrderState;
  block: number;
  /** Null for an order that never expires. */
  expireBlock: number | null;
  /** Original size; the order's price is a statement about these. */
  tokenQuantity: Raw;
  xcpQuantity: Raw;
  /** Still unfilled. A half-filled order has not changed its price. */
  tokenRemaining: Raw;
  xcpRemaining: Raw;
  /** 0–1 of the original already taken. */
  filled: number;
  divisible: boolean;
}

export interface ActivityLaunch {
  txHash: string;
  asset: string;
  source: string;
  /** Null while a launch is still unconfirmed. */
  block: number | null;
  startBlock: number;
  endBlock: number;
  price: Raw;
  quantityByPrice: Raw;
  hardCap: Raw;
  paid: Raw;
  divisible: boolean;
  phase: LaunchPhase;
  mints: number;
  minters: number;
}

async function activity<Row, T>(
  path: string,
  limit: number,
  map: (row: Row) => T,
  params = "",
): Promise<T[] | null> {
  try {
    const res = await launchpadApiFetch(`/v2/activity/${path}?limit=${limit}${params}`, {
      // The poll IS the freshness. Cloudflare rewrites max-age on anything it
      // serves from its own cache to the zone's Browser Cache TTL, so without
      // this the tab would be told to hold a 30-second answer for hours. The
      // edge cache — the thing that actually protects D1 and Counterparty — is
      // untouched by this: the request still stops at the colo.
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: Row[] };
    if (!Array.isArray(data.result)) return null;
    return data.result.map(map);
  } catch {
    return null;
  }
}

interface ApiActivityMint {
  tx_hash: string;
  asset: string;
  source: string;
  block_index: number;
  earn_quantity: string;
  paid_quantity: string;
  divisible: number;
  phase: LaunchPhase;
}

export function fetchActivityMints(limit = 50): Promise<ActivityMint[] | null> {
  return activity<ApiActivityMint, ActivityMint>("mints", limit, (r) => ({
    txHash: r.tx_hash,
    asset: r.asset,
    source: r.source,
    block: r.block_index,
    earned: r.earn_quantity,
    paid: r.paid_quantity,
    divisible: Boolean(r.divisible),
    phase: r.phase,
  }));
}

interface ApiActivityTrade {
  event: string;
  tx_hash: string | null;
  asset: string;
  address: string;
  block_index: number;
  token_delta: string;
  xcp_delta: string;
  kind: string;
  venue: string;
  divisible: number;
  counterparty_address?: string | null;
}

const mapActivityTrade = (r: ApiActivityTrade): ActivityTrade => ({
    // The indexer's own match identity, which is unique per fill and already
    // distinguishes two fills of one transaction. React needs a stable key
    // and the tx hash is not one.
    key: `${r.event}:${r.asset}`,
    txHash: r.tx_hash,
    asset: r.asset,
    address: r.address,
    block: r.block_index,
    tokenDelta: r.token_delta,
    xcpDelta: r.xcp_delta,
    side: r.kind === "sell" ? "sell" : "buy",
    venue: r.venue === "book" ? "book" : "pool",
    divisible: Boolean(r.divisible),
    counterpartyAddress: r.counterparty_address ?? null,
  });

export function fetchActivityTrades(limit = 50): Promise<ActivityTrade[] | null> {
  return fetchActivityTradesPage(limit, 0);
}

export function fetchActivityTradesPage(
  limit = 50,
  offset = 0,
): Promise<ActivityTrade[] | null> {
  return activity<ApiActivityTrade, ActivityTrade>(
    "trades",
    limit,
    mapActivityTrade,
    `&offset=${offset}`,
  );
}

export interface AssetTradePage {
  result: ActivityTrade[];
  total: number;
  nextOffset: number | null;
}

/** One exact page from an asset's complete indexed trade history. */
export async function fetchAssetTradesPage(
  asset: string,
  limit: number,
  offset: number,
): Promise<AssetTradePage | null> {
  try {
    const qs = new URLSearchParams({
      asset,
      limit: String(limit),
      offset: String(offset),
    });
    const res = await launchpadApiFetch(`/v2/activity/trades?${qs.toString()}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: ApiActivityTrade[];
      total?: number;
      next_offset?: number | null;
    };
    if (!Array.isArray(data.result) || !Number.isFinite(data.total)) return null;
    return {
      result: data.result.map(mapActivityTrade),
      total: Number(data.total),
      nextOffset: data.next_offset ?? null,
    };
  } catch {
    return null;
  }
}

interface ApiActivityBurn {
  key: string;
  tx_hash: string;
  asset: string;
  source: string;
  destination: string;
  block_index: number;
  quantity: Raw;
}

export function fetchActivityBurns(limit = 50): Promise<ActivityBurn[] | null> {
  return activity<ApiActivityBurn, ActivityBurn>("burns", limit, (r) => ({
    key: r.key,
    txHash: r.tx_hash,
    asset: r.asset,
    source: r.source,
    destination: r.destination,
    block: r.block_index,
    quantity: r.quantity,
  }));
}

interface ApiActivityOrder {
  tx_hash: string;
  asset: string;
  source: string;
  side: string;
  state: string;
  block_index: number;
  expire_index: number | null;
  token_quantity: Raw;
  xcp_quantity: Raw;
  token_remaining: Raw;
  xcp_remaining: Raw;
  filled: number;
  divisible: number;
}

const ORDER_STATES: OrderState[] = ["open", "partial", "filled", "cancelled", "expired"];

export interface ActivityTotals {
  mints: number;
  trades: number;
  burns: number;
  launches: number;
}

/** Cumulative counts for the activity tab labels. Orders are not here — the
 *  book is Counterparty's, and fetchActivityOrders reports its own total. */
export async function fetchActivityTotals(): Promise<ActivityTotals | null> {
  try {
    const res = await launchpadApiFetch(`/v2/activity/totals`, {
      cache: "no-store",
      signal: AbortSignal.timeout(6_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { result?: ActivityTotals | null };
    return data.result ?? null;
  } catch {
    return null;
  }
}

/**
 * The order book, with the size of the whole book beside the page of it.
 *
 * Written out rather than run through `activity` above: this is the one feed
 * whose envelope carries a number the page needs (the tab label wants the
 * book's size, not this page's length), and threading an envelope through a
 * helper that four callers share, for one of them, costs more than the
 * duplication saves.
 *
 * `liveOnly` narrows to orders still resting on the book, server-side —
 * the newest page of a pair's order history is mostly finished orders, so
 * filtering here would answer "the live book" with whatever survived a page.
 */
export async function fetchActivityOrders(
  limit = 50,
  liveOnly = false,
): Promise<{ rows: ActivityOrder[]; total: number } | null> {
  try {
    const res = await launchpadApiFetch(
      `/v2/activity/orders?limit=${limit}${liveOnly ? "&live=1" : ""}`,
      { cache: "no-store", signal: AbortSignal.timeout(12_000) },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: ApiActivityOrder[];
      total?: number;
    };
    if (!Array.isArray(data.result)) return null;
    const rows = data.result.map((r) => ({
      txHash: r.tx_hash,
      asset: r.asset,
      source: r.source,
      side: r.side === "sell" ? ("sell" as const) : ("buy" as const),
      // Validated rather than cast: an unknown state from a newer API must
      // fall back to something renderable, not index a style table with
      // undefined.
      state: ORDER_STATES.find((s) => s === r.state) ?? "open",
      block: r.block_index,
      expireBlock: typeof r.expire_index === "number" ? r.expire_index : null,
      tokenQuantity: r.token_quantity,
      xcpQuantity: r.xcp_quantity,
      tokenRemaining: r.token_remaining,
      xcpRemaining: r.xcp_remaining,
      filled:
        typeof r.filled === "number" && r.filled >= 0 ? Math.min(1, r.filled) : 0,
      divisible: Boolean(r.divisible),
    }));
    return { rows, total: typeof data.total === "number" ? data.total : rows.length };
  } catch {
    return null;
  }
}

/** How a pool's liquidity moved. Counterparty names three events; swaps are
 *  not among them — a swap is a trade and lives on the trades tape. */
export type PoolEventKind = "created" | "deposit" | "withdraw";

export interface ActivityPoolEvent {
  key: string;
  txHash: string;
  kind: PoolEventKind;
  block: number;
  source: string;
  /** The XCP-69 side — the asset the row is about. */
  asset: string;
  assetDivisible: boolean;
  assetQuantity: Raw;
  /** The other half of the pair. "XCP" for every pool a graduation opens, but
   *  two launch tokens can also be pooled against each other. */
  counterAsset: string;
  counterDivisible: boolean;
  counterQuantity: Raw;
  /** LP minted (created, deposit) or destroyed (withdraw). */
  lpQuantity: Raw | null;
  /** The pool the protocol opened at graduation, whose LP went straight to the
   *  unspendable address — so its liquidity can never be withdrawn. */
  graduation: boolean;
}

interface ApiActivityPoolEvent {
  tx_hash: string;
  event_index: number;
  kind: string;
  block_index: number;
  source: string;
  asset: string;
  asset_divisible: number;
  asset_quantity: Raw;
  counter_asset: string;
  counter_divisible: number;
  counter_quantity: Raw;
  lp_quantity: Raw | null;
  graduation: boolean;
}

const POOL_KINDS: PoolEventKind[] = ["created", "deposit", "withdraw"];

/** Pool creations, deposits and withdrawals across every XCP-69 market, with
 *  the size of the whole history beside the page of it. */
export async function fetchActivityPools(
  limit = 50,
): Promise<{ rows: ActivityPoolEvent[]; total: number } | null> {
  try {
    const res = await launchpadApiFetch(`/v2/activity/pools?limit=${limit}`, {
      cache: "no-store",
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: ApiActivityPoolEvent[];
      total?: number;
    };
    if (!Array.isArray(data.result)) return null;
    const rows = data.result.map((r) => ({
      // event_index is Counterparty's total order over the chain, so it is
      // unique per row even when one transaction produces several.
      key: `${r.tx_hash}:${r.event_index}`,
      txHash: r.tx_hash,
      kind: POOL_KINDS.find((k) => k === r.kind) ?? "deposit",
      block: r.block_index,
      source: r.source,
      asset: r.asset,
      assetDivisible: Boolean(r.asset_divisible),
      assetQuantity: r.asset_quantity,
      counterAsset: r.counter_asset,
      counterDivisible: Boolean(r.counter_divisible),
      counterQuantity: r.counter_quantity,
      lpQuantity: r.lp_quantity,
      graduation: Boolean(r.graduation),
    }));
    return { rows, total: typeof data.total === "number" ? data.total : rows.length };
  } catch {
    return null;
  }
}

interface ApiActivityLaunch {
  tx_hash: string;
  asset: string;
  source: string;
  announce_block: number | null;
  start_block: number;
  end_block: number;
  price: string;
  quantity_by_price: string;
  hard_cap: string;
  divisible: number;
  phase: LaunchPhase;
  mints: number;
  minters: number;
  paid_quantity: string | null;
}

export function fetchActivityLaunches(limit = 50): Promise<ActivityLaunch[] | null> {
  return activity<ApiActivityLaunch, ActivityLaunch>("launches", limit, (r) => ({
    txHash: r.tx_hash,
    asset: r.asset,
    source: r.source,
    block: r.announce_block,
    startBlock: r.start_block,
    endBlock: r.end_block,
    price: r.price,
    quantityByPrice: r.quantity_by_price,
    hardCap: r.hard_cap,
    // Null until a launch has taken anything; see the project rule about
    // fairminter quantity fields being null before the first mint.
    paid: r.paid_quantity ?? "0",
    divisible: Boolean(r.divisible),
    phase: r.phase,
    mints: r.mints,
    minters: r.minters,
  }));
}

/**
 * XCP this address has paid into launches that are still minting.
 *
 * That XCP is escrowed until the launch graduates or refunds, so it has left
 * the address's balance without leaving its owner. Paged to exhaustion; a
 * failure throws, because a caller gating on this must not read "unknown" as
 * "none".
 */
export async function fetchMintingXcpPaid(address: string): Promise<bigint> {
  let total = 0n;
  let offset: number | null = 0;
  while (offset !== null) {
    const res = await launchpadApiFetch(
      `/v2/mints/by/${encodeURIComponent(address)}?limit=1000&offset=${offset}`,
      { next: { revalidate: 15 } },
    );
    if (!res.ok) throw new Error(`Mints by address unavailable (${res.status})`);
    const data = (await res.json()) as {
      result?: { phase?: string; paid_quantity?: string | null }[];
      next_offset?: number | null;
    };
    for (const mint of data.result ?? []) {
      if (mint.phase === "minting" && mint.paid_quantity) total += BigInt(mint.paid_quantity);
    }
    offset = data.next_offset ?? null;
  }
  return total;
}

export interface IndexedMarketPrices {
  btc: number | null;
  xcp: number | null;
  btcUsd30dAgo: number | null;
  xcpUsd30dAgo: number | null;
  xcpUsdDayAgo: number | null;
}

/**
 * Consolidated BTC/USD + dispenser-adjusted XCP/USD mark from `launchpad-api`
 * (`GET /v2/prices`, 60s edge-cached). Replaces the 3-way fan-out (500 KB
 * explorer ticker + XCP dispensers + mempool dispenses) on both SSR renders
 * and browser tabs. Returns null on any error so callers can fall back cleanly.
 */
export async function fetchIndexedMarketPrices(): Promise<IndexedMarketPrices | null> {
  try {
    const res = await launchpadApiFetch("/v2/prices", {
      signal: AbortSignal.timeout(4_000),
      next: { revalidate: 60 },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      result?: {
        btc?: unknown;
        xcp?: unknown;
        btc_usd_30d_ago?: unknown;
        xcp_usd_30d_ago?: unknown;
        xcp_usd_day_ago?: unknown;
      };
    };
    if (!data.result || typeof data.result !== "object") return null;
    const num = (v: unknown) =>
      typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
    const btc = num(data.result.btc);
    const xcp = num(data.result.xcp);
    if (btc === null && xcp === null) return null;
    return {
      btc,
      xcp,
      btcUsd30dAgo: num(data.result.btc_usd_30d_ago),
      xcpUsd30dAgo: num(data.result.xcp_usd_30d_ago),
      xcpUsdDayAgo: num(data.result.xcp_usd_day_ago),
    };
  } catch {
    return null;
  }
}
