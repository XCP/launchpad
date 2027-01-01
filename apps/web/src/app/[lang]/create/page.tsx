"use client";

import { ComposeError } from "@/components/compose-error";

import { parseBoundedSetting } from "@/lib/amount-draft";

import { LazyLink } from "@/components/lazy-link";
import { useEffect, useState } from "react";
import useSWR from "swr";
import { AmountInput } from "@/components/amount-input";
import { ConnectButton } from "@/components/connect-button";
import { CTA } from "@/components/ui/button";
import { GearPopover } from "@/components/ui/popover";
import { trackTx } from "@/lib/analytics";
import { fileIsAnimatedWebp } from "@/lib/animated-webp";
import { fetchBtcUsd, fetchXcpUsd } from "@/lib/api/price";
import { fetchBlockHeight } from "@/lib/api/counterparty";
import { fetchIndexedLaunch } from "@/lib/api/launchpad-api";
import { COUNTERPARTY_API_BASE } from "@/lib/constants";
import { fromSats } from "@/lib/format";
import { useFiat } from "@/lib/currency";
import { useT } from "@/lib/i18n/client";
import { useNumbers } from "@/lib/i18n/numbers";
import { rich } from "@/lib/i18n/rich";
import { msg, type T } from "@/lib/i18n/t";
import { inscribeLaunch, type InscribeStep, resumeInscribeLaunch } from "@/lib/inscribe-launch";
import { launchCostSats } from "@/lib/launch-cost";
import { metadataJsonUrl } from "@/lib/metadata";
import { usePendingReveal } from "@/lib/pending-reveal";
import {
  fetchFeeRate,
  registerPending,
} from "@xcp/wallet-sdk";
import { SATS } from "@/lib/numeric";
import { isValidTelegram, isValidX } from "@/lib/social";
import { useCompose } from "@/lib/wallet/useCompose";
import { useWallet } from "@/lib/wallet/wallet-context";
import {
  generateLpAssetName,
  XCP69,
  XCP69_EXACT,
  XCP69_RAISE_SATS,
  xcp69Params,
} from "@/lib/xcp69";

const ASSET_NAME_REGEX = /^[B-Z][A-Z]{3,11}$/;

/** Longest name the regex above allows: one leading letter plus 11. */
const MAX_ASSET_NAME_LENGTH = 12;

/**
 * "View launch page", held back until that page will actually render.
 *
 * Broadcasting is not the same as being visible. For a few seconds after the
 * wallet returns a txid, Counterparty's own mempool feed hasn't picked the
 * transaction up yet — and the launch page, finding neither a confirmed
 * fairminter nor a pending one, correctly 404s. Offering the link in that
 * window sent people to a dead page seconds after the most important thing
 * they'd done on the site, and the only way out was a manual refresh they
 * had no reason to expect would work.
 *
 * So the button waits for the answer instead of guessing at a delay: it asks
 * the same two questions the launch page asks, every couple of seconds, and
 * only becomes a link once one of them says yes. Polling stops the moment it
 * does.
 */
function ViewLaunchLink({ asset }: { asset: string }) {
  const t = useT();
  const { data: visible } = useSWR(
    ["launch-visible", asset],
    async () => {
      // Apply the page's identity/conformance evidence requirements before
      // exposing a link. Incomplete rows still need live discovery.
      const indexed = await fetchIndexedLaunch(asset);
      if (indexed?.fm.asset === asset && indexed.fm.tx_hash &&
          (indexed.fm.status !== "pending" || indexed.announceBlock !== null) &&
          xcp69Params({ ...indexed.fm, block_index: indexed.announceBlock ?? indexed.fm.block_index })) return true;
      // Confirmed first: a launch that made it into a block on the very next
      // one shouldn't be reported as still pending.
      const confirmed = await fetch(
        `${COUNTERPARTY_API_BASE}/assets/${asset}/fairminters`,
      )
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      if (Array.isArray(confirmed?.result) && confirmed.result.length > 0) return true;

      const pending = await fetch(
        `${COUNTERPARTY_API_BASE}/mempool/events/NEW_FAIRMINTER?limit=500`,
      )
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null);
      return (
        Array.isArray(pending?.result) &&
        pending.result.some(
          (e: { params?: { asset?: string } }) => e.params?.asset === asset,
        )
      );
    },
    {
      refreshInterval: (latest) => (latest ? 0 : 2_500),
      revalidateOnFocus: false,
    },
  );

  if (!visible) {
    return (
      <span className="mt-6 inline-flex items-center gap-2 rounded-md bg-gray-100 dark:bg-gray-800 px-5 py-2.5 font-medium text-gray-400 dark:text-gray-500">
        {/* A spinner, so the wait reads as work rather than as a dead
            button someone should give up on. */}
        <span className="size-3.5 animate-spin rounded-full border-2 border-gray-300 dark:border-gray-700 border-t-gray-500" />
        {t("Waiting for the network…")}
      </span>
    );
  }

  return (
    <a
      href={`/${asset}`}
      className="mt-6 inline-block rounded-md bg-gray-900 dark:bg-gray-100 px-5 py-2.5 font-medium text-white dark:text-gray-900 hover:bg-gray-700 dark:hover:bg-gray-300"
    >
      {t("View launch page")}
    </a>
  );
}

/**
 * Inscribed images live in the reveal witness, chunked into 520-byte
 * pushes alongside the fairminter's own CBOR metadata in the same
 * script — both count against Bitcoin's 400,000-weight standardness
 * ceiling (MAX_STANDARD_TX_WEIGHT; a mempool policy default, not
 * consensus, but the one that determines whether the reveal tx actually
 * relays). Worked backward from the exact weight formula
 * (apps/web/src/lib/inscriber/transactions.ts's estimateRevealWeight):
 * 400 KB of body already overshoots the ceiling by ~12,700 weight units
 * in the worst realistic case (long asset name, long hosted JSON URL,
 * a longer mime type like image/svg+xml) — a launch in that gap would
 * broadcast a transaction most public mempools simply refuse to relay.
 * 385 KB keeps every real launch under the ceiling with room to spare.
 */
const INSCRIBE_MAX_BYTES = 385 * 1024;

/** The hosted (non-inscribed) ceiling, for the label under the file picker.
 *  A copy of MAX_IMAGE_MB in app/api/launches/route.ts, which is a server
 *  module this cannot import — so if that limit moves, move this too. It is
 *  only ever a label: the route is what enforces it, and the route rejects
 *  anything over regardless of what this says. */
const HOSTED_MAX_MB = 4;

/** A named-asset registration is a fixed protocol fee, paid in the same
 *  compose transaction — not a separate step. */
const REGISTRATION_FEE_XCP = 0.5;

type NameCheck =
  | "idle"
  | "checking"
  | "available"
  | "taken"
  | "owned"
  | "ineligible"
  | "invalid";

/**
 * Pre-announcement lead: minting opens this many blocks after compose time.
 * The standard requires only that the launch confirms strictly before
 * start_block — a launch that confirms late opens instantly and fails
 * conformance — so 36 blocks (~6 hours) is the shortest PRESET: comfortable
 * headroom at the ordinary next-block rate, and the default anyone gets
 * without thinking about it.
 *
 * Custom goes tighter (see CUSTOM_FLOOR_BLOCKS) and pays for it. Custom also
 * goes further out, for staggering a batch of launches across weeks — a
 * block, not a date, because the target is consensus state rather than a
 * wall-clock time this page can't actually promise.
 */
const PREANNOUNCE_FLOOR_BLOCKS = 36;
const PREANNOUNCE_PRESETS = [
  { id: "short", blocks: 36, label: msg("6 hours") },
  { id: "day", blocks: 144, label: msg("1 day") },
  { id: "week", blocks: 1008, label: msg("7 days") },
] as const;
type PreannounceOption = (typeof PREANNOUNCE_PRESETS)[number]["id"] | "custom";

/**
 * Custom goes tighter than the presets do: ~1 hour, not ~6.
 *
 * The constraint is real but it is a FEE problem, not a time problem. The
 * launch has to confirm before its own start_block — a launch that confirms
 * after it opens the mint instantly and fails the standard — and at six
 * blocks of headroom the ordinary next-block rate no longer has room to be
 * wrong. Rather than forbid the tight end, the tight end pays for the
 * certainty it needs.
 */
const CUSTOM_FLOOR_BLOCKS = 6;

/** ~2 hours. At or under this lead the launch pays double the next-block
 *  rate: three to six blocks of slack cannot absorb a fee estimate that
 *  came in low, and the cost of being wrong is the launch itself. */
const TIGHT_LEAD_BLOCKS = 12;
const TIGHT_LEAD_FEE_MULTIPLIER = 2;

/** ~10 min/block, the same average the rest of the app assumes. Rough on
 *  purpose — the UI beside this always says "estimate," never "at". */
function estimateFromBlocks(blocksFromNow: number, t: T): string {
  if (blocksFromNow <= 0) return t("not far enough in the future");
  const minutes = blocksFromNow * 10;
  if (minutes < 90) return t("{n} minutes", { n: minutes });
  const hours = minutes / 60;
  if (hours < 48) return t("{n} hours", { n: Math.round(hours) });
  return t("{n} days", { n: Math.round(hours / 24) });
}

const INSCRIBE_STEP_LABELS: Record<InscribeStep, string> = {
  preparing: msg("Preparing inscription…"),
  "sign-bundle": msg("Confirm in wallet…"),
  "sign-commit": msg("Confirm commit in wallet…"),
  "broadcast-commit": msg("Broadcasting commit…"),
  "sign-reveal": msg("Confirm reveal in wallet…"),
  "broadcast-reveal": msg("Broadcasting reveal…"),
  done: msg("Done"),
};

const inputClass =
  "mt-1 block w-full rounded-xl border border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/60 p-3 text-sm outline-none transition-colors focus:border-purple-500 focus:bg-white dark:focus:bg-gray-900";

export default function CreatePage() {
  const num = useNumbers();
  const t = useT();
  const usd = useFiat();
  const { address, status: walletStatus, signPsbt, signCommitAndReveal, broadcastTransaction, session, wallet: selectedWallet } = useWallet();
  const compose = useCompose();
  const isTaproot = address?.startsWith("bc1p") ?? false;
  const { data: canInscribe = false } = useSWR(
    walletStatus === "connected" && isTaproot ? ["inscription-support", selectedWallet, address] : null,
    async () => (await session.getWallet()?.features())?.marketplaceBundles?.includes("commit-and-reveal") ?? false,
  );
  const [inscribe, setInscribe] = useState(false);
  const [inscribeStep, setInscribeStep] = useState<InscribeStep | null>(null);
  const [inscribeTxid, setInscribeTxid] = useState<string | null>(null);
  // An inscription launch whose commit went out and whose reveal did not
  // (lib/pending-reveal), for the connected address.
  const pendingReveal = usePendingReveal(address);
  const [resuming, setResuming] = useState(false);
  // A kept launch that resuming found could never confirm, and dropped.
  const [abandoned, setAbandoned] = useState<{ address: string; asset: string } | null>(null);

  const [name, setName] = useState("");
  const [nameCheck, setNameCheck] = useState<NameCheck>("idle");
  const [image, setImage] = useState<File | null>(null);
  const [animatedWebp, setAnimatedWebp] = useState(false);
  const [description, setDescription] = useState("");
  const [xProfile, setXProfile] = useState("");
  const [telegram, setTelegram] = useState("");
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [scheduledStart, setScheduledStart] = useState<number | null>(null);
  const [scheduledLabel, setScheduledLabel] = useState<string | null>(null);

  // Advanced, tucked behind the gear — the default (shortest preset) never
  // needs a second thought; Custom exists for staggering a batch of launches
  // across a specific future date rather than picking from three buckets.
  const [preannounceOption, setPreannounceOption] = useState<PreannounceOption>("short");
  const [customBlockInput, setCustomBlockInput] = useState("");

  const [ineligibleReason, setIneligibleReason] = useState<string | null>(null);

  // What this launch will actually cost, before the wallet ever asks —
  // the same "receipt above the button" grammar the swap and dispense
  // forms already use. Next-block rate, not the median: this is a single
  // small transaction that has to confirm before the fixed pre-announcement
  // window elapses, so the estimate shown here is exactly what gets paid.
  const { data: feeRate } = useSWR("btc-feerate-priority", fetchFeeRate, {
    refreshInterval: 60_000,
  });
  // Sized from THIS launch's description, which is the only part of the
  // payload that varies — the standard fixes everything else. Before a name
  // is typed it quotes the longest allowed one, so the figure can only fall
  // as you type, never jump up at the moment you commit.
  const launchDescription = metadataJsonUrl(name || "X".repeat(MAX_ASSET_NAME_LENGTH));
  const { data: btcUsd } = useSWR("btc-usd", fetchBtcUsd, { refreshInterval: 60_000 });
  const { data: xcpUsd } = useSWR("xcp-usd", fetchXcpUsd, { refreshInterval: 60_000 });
  const { data: blockHeight } = useSWR(
    "block-height",
    fetchBlockHeight,
    { refreshInterval: 30_000 },
  );
  // Default to the standard fee — true for almost everyone — rather than a
  // blank dash until a name's been typed and checked; the one case it isn't
  // owed (you already registered this exact name) is the only one that
  // clears it.
  const registrationFeeXcp = nameCheck === "owned" ? 0 : REGISTRATION_FEE_XCP;

  const customBlockNum = parseBoundedSetting(customBlockInput, 0x7fffffff, 1, 0).value ?? 0;
  const minCustomBlock =
    blockHeight !== undefined ? blockHeight + CUSTOM_FLOOR_BLOCKS : undefined;
  const scheduleValid =
    preannounceOption !== "custom" ||
    (minCustomBlock !== undefined && customBlockNum >= minCustomBlock);

  // A registered name you OWN is launchable if it meets the consensus
  // preconditions: zero supply, unlocked, divisible.
  const checkName = async (value: string) => {
    if (!ASSET_NAME_REGEX.test(value)) {
      setNameCheck(value ? "invalid" : "idle");
      return;
    }
    setNameCheck("checking");
    setIneligibleReason(null);
    try {
      const res = await fetch(`${COUNTERPARTY_API_BASE}/assets/${value}`);
      // A throttled/unavailable protocol read is not proof a name is free.
      if (!res.ok && res.status !== 404) {
        await res.body?.cancel();
        throw new Error(`Asset lookup failed: HTTP ${res.status}`);
      }
      const data = res.ok ? await res.json() : { result: null };
      if (data.error || !Object.hasOwn(data, "result")) throw new Error("Invalid asset lookup response");
      const a = data.result;
      if (!a) {
        setNameCheck("available");
      } else if (address && a.owner === address) {
        if (a.locked) {
          setNameCheck("ineligible");
          setIneligibleReason(t("its issuance is locked, which can never be undone"));
        } else if ((a.supply ?? 0) > 0) {
          setNameCheck("ineligible");
          setIneligibleReason(
            t("it has circulating supply — every unit must be destroyed first"),
          );
        } else if (a.divisible === false) {
          setNameCheck("ineligible");
          setIneligibleReason(t("it is indivisible; XCP-69 assets are divisible"));
        } else {
          setNameCheck("owned");
        }
      } else {
        setNameCheck("taken");
      }
    } catch {
      setNameCheck("idle");
    }
  };

  const handleNameChange = (value: string) => {
    const upper = value.toUpperCase().replace(/[^A-Z]/g, "");
    setName(upper);
    setNameCheck("idle");
  };

  const imageTooBigToInscribe = inscribe && image !== null && image.size > INSCRIBE_MAX_BYTES;
  const canSubmit =
    (nameCheck === "available" || nameCheck === "owned") &&
    image !== null &&
    !imageTooBigToInscribe &&
    (!inscribe || canInscribe) &&
    isValidX(xProfile) &&
    isValidTelegram(telegram) &&
    scheduleValid &&
    walletStatus === "connected" &&
    // One kept envelope per address: finish that launch before another inscription.
    !(inscribe && pendingReveal) &&
    !submitting &&
    compose.status !== "composing" &&
    compose.status !== "signing" &&
    compose.status !== "broadcasting";

  const handleLaunch = async () => {
    if (!canSubmit || !image) return;
    setSubmitting(true);
    setUploadError(null);
    try {
      if (inscribe && !(await session.getWallet()?.features())?.marketplaceBundles?.includes("commit-and-reveal")) {
        throw new Error(t("Use a wallet that supports image inscriptions, or launch with a hosted image."));
      }
      // 1. Host image + metadata JSON (write-once) so the on-chain
      //    description URL resolves from the first block.
      const form = new FormData();
      form.set("asset", name);
      form.set("description", description);
      form.set("x", xProfile);
      form.set("telegram", telegram);
      form.set("image", image);
      const uploadRes = await fetch("/api/launches", { method: "POST", body: form });
      const upload = await uploadRes.json();
      if (!uploadRes.ok) throw new Error(upload.error ?? t("Upload failed"));

      // 2. Schedule: minting opens after the pre-announcement lead (a preset
      //    from now, or an exact future block for Custom), and the window is
      //    exactly the standard's 1,000 blocks from that start.
      const heightRes = await fetch(`${COUNTERPARTY_API_BASE}/`);
      const height = (await heightRes.json()).result.counterparty_height as number;
      const preset = PREANNOUNCE_PRESETS.find((p) => p.id === preannounceOption);
      const startBlock =
        preannounceOption === "custom"
          ? customBlockNum
          : height + (preset?.blocks ?? PREANNOUNCE_FLOOR_BLOCKS);
      setScheduledStart(startBlock);
      setScheduledLabel(preset ? t(preset.label) : estimateFromBlocks(startBlock - height, t));

      // Next-block rate: this is a single small transaction, always worth
      // paying to confirm promptly rather than risk it lingering.
      //
      // Doubled at the tight end. With only a few blocks between broadcast
      // and start_block there is no room to re-fee: a launch that confirms
      // after its own start opens the mint instantly and fails the standard.
      // The multiplier buys the confirmation the schedule depends on, and it
      // only applies to a lead the creator chose knowing the price.
      const baseFeeRate = await fetchFeeRate();
      const submitFeeRate =
        startBlock - height <= TIGHT_LEAD_BLOCKS
          ? baseFeeRate * TIGHT_LEAD_FEE_MULTIPLIER
          : baseFeeRate;

      if (inscribe && isTaproot && address) {
        const { revealTxid } = await inscribeLaunch({
          asset: name,
          lpAsset: generateLpAssetName(),
          startBlock,
          softCapDeadlineBlock: startBlock + XCP69.DEADLINE_BLOCKS,
          imageData: new Uint8Array(await image.arrayBuffer()),
          mimeType: image.type,
          feeRate: submitFeeRate,
          description: upload.json_url,
          address,
          signPsbt,
          signCommitAndReveal,
          broadcast: broadcastTransaction,
          onStep: setInscribeStep,
        });
        // Second pass, now that the reveal exists: the inscription id is
        // <reveal txid>i0, and the JSON written in step 1 could not have
        // known it. The fairminter is in the mempool by now, so the
        // route takes this only with the key the first write returned.
        // Best-effort: the launch is already broadcast and irreversible, and an owner edit derives the same
        // record from the chain later, so a failure here is not worth
        // showing an error over a launch that succeeded.
        try {
          form.set("write_key", upload.write_key);
          form.set("inscription_txid", revealTxid);
          await fetch("/api/launches", { method: "POST", body: form });
        } catch {
          // See above: the pointer is recoverable, the launch is done.
        }
        setInscribeTxid(revealTxid);
        return;
      }

      // 3b. Standard compose → sign → broadcast through the wallet.
      // The exact constants, not the doubles: HARD_CAP is 10^16, above the
      // range where a number identifies a single integer. It happens to print
      // its true digits today, but a launch's terms are not a thing to leave
      // resting on that.
      compose.composeFairminter({
        asset: name,
        price: XCP69_EXACT.PRICE,
        quantity_by_price: XCP69_EXACT.QUANTITY_BY_PRICE,
        hard_cap: XCP69_EXACT.HARD_CAP,
        soft_cap: XCP69_EXACT.SOFT_CAP,
        start_block: startBlock,
        soft_cap_deadline_block: startBlock + XCP69.DEADLINE_BLOCKS,
        max_mint_per_tx: XCP69_EXACT.MAX_MINT_PER_TX,
        max_mint_per_address: XCP69_EXACT.MAX_MINT_PER_ADDRESS,
        pool_quantity: XCP69_EXACT.POOL_QUANTITY,
        lp_asset: generateLpAssetName(),
        description: upload.json_url,
        fee_rate: submitFeeRate,
      });
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : t("Something went wrong"));
      setInscribeStep(null);
    } finally {
      setSubmitting(false);
    }
  };

  const finishLaunch = async () => {
    const record = pendingReveal;
    if (!record || submitting || walletStatus !== "connected" || (!record.revealRawTx && !canInscribe)) return;
    setSubmitting(true);
    setResuming(true);
    setUploadError(null);
    try {
      const result = await resumeInscribeLaunch({
        record,
        signPsbt,
        broadcast: broadcastTransaction,
        onStep: setInscribeStep,
      });
      if (result.outcome === "abandoned") {
        setAbandoned({ address: record.address, asset: record.asset });
        setInscribeStep(null);
        return;
      }
      const { revealTxid } = result;
      setName(record.asset);
      setScheduledStart(record.startBlock);
      setScheduledLabel(blockHeight === undefined ? null : estimateFromBlocks(record.startBlock - blockHeight, t));
      setInscribeTxid(revealTxid);
    } catch (e) {
      setUploadError(e instanceof Error ? e.message : t("Something went wrong"));
      setInscribeStep(null);
    } finally {
      setSubmitting(false);
      setResuming(false);
    }
  };

  const launchTxid = compose.status === "confirmed" ? compose.txid : inscribeTxid;

  // Covers both routes to a launch — the standard compose and the inscribed
  // one — because launchTxid is whichever of them produced a broadcast. Must
  // sit above the early return below: hooks cannot run conditionally.
  useEffect(() => {
    if (!launchTxid) return;
    // Into the dock, the same as a mint or a swap. It was the one action on
    // the site that broadcast a transaction and then said nothing more about
    // it — and it is the slowest of them to matter, since a launch has to
    // confirm before its start block or it fails the standard outright. The
    // action most worth watching was the only one you couldn't.
    registerPending({
      txid: launchTxid,
      kind: "launch",
      label: t("Launch {name}", { name }),
      address: address ?? undefined,
    });
    // What the launch actually cost: the name registration. Zero when the
    // creator already owned the name, which reports as a conversion with no
    // revenue rather than an invented one.
    trackTx(
      launchTxid,
      "launch created",
      xcpUsd && registrationFeeXcp > 0 ? registrationFeeXcp * xcpUsd : null,
    );
  }, [launchTxid, registrationFeeXcp, xcpUsd, name, address, t]);

  if (launchTxid) {
    return (
      <div className="mx-auto max-w-lg space-y-4 text-center">
        <div className="holo-border rounded-xl p-8">
          <h1 className="text-2xl font-bold">{t("{name} is scheduled.", { name })}</h1>
          <p className="mt-2 text-sm text-gray-600 dark:text-gray-400">
            {rich(
              t,
              "Broadcast as {tx}. Minting opens at block {block} ({when}) — until then the launch is announced on-chain and nobody, you included, can mint. Then it runs for 1,000 blocks (7 days): it sells out, or everyone is refunded.",
              {
                tx: (
                  <a
                    href={`https://xcp.io/tx/${launchTxid}`}
                    className="font-mono text-purple-600 dark:text-purple-400 underline"
                    target="_blank"
                    rel="noreferrer"
                  >
                    {launchTxid.slice(0, 12)}…
                  </a>
                ),
                block: (
                  <span className="font-mono font-medium text-gray-900 dark:text-gray-100">
                    {scheduledStart === null ? "" : num.commas(scheduledStart)}
                  </span>
                ),
                when: scheduledLabel ?? "",
              },
            )}
          </p>
          <ViewLaunchLink asset={name} />
        </div>
      </div>
    );
  }

  const buttonLabel =
    inscribeStep && inscribeStep !== "done" && !resuming
      ? t(INSCRIBE_STEP_LABELS[inscribeStep])
      : compose.status === "composing"
        ? t("Composing…")
        : compose.status === "signing"
          ? t("Confirm in wallet…")
          : compose.status === "broadcasting"
            ? t("Broadcasting…")
            : t("Launch {name}", { name: name || t("token") });

  return (
    <div className="mx-auto max-w-4xl">
      {/* Two columns from `md`, not `lg`. The sidebar is the launch preview —
          the thing that shows what you're about to publish — and it was
          dropping to a full-width block below 1024px on windows that had
          plenty of room for it. At 768px the rail takes 17rem and still
          leaves the form ~27rem, which is wider than the form needs; it
          widens to 20rem once there's genuinely space. */}
      <div className="md:grid md:grid-cols-[minmax(0,1fr)_17rem] md:gap-5 lg:grid-cols-[minmax(0,1fr)_20rem] lg:gap-6">
        {/* items-stretch (the grid default) is deliberate here: the right
            cell must be as tall as the form for the sticky preview to have
            room to travel and settle at the viewport's vertical center as
            you scroll — with items-start it has nowhere to go. */}
        <div className="rounded-3xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-6 sm:p-7">
          <h1 className="text-2xl font-bold">{t("Launch a token")}</h1>
          <p className="mt-1 text-sm text-gray-600 dark:text-gray-400">
            {t("Name, image, description. Everything else is the standard.")}
          </p>

          {/* Not during a launch in progress: its own commit is kept the same
              way while the wallet asks for the reveal. */}
          {pendingReveal && walletStatus === "connected" && (!submitting || resuming) && (
            <div className="mt-5 rounded-2xl border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-4 text-sm text-amber-900 dark:text-amber-200">
              <p>
                {t(
                  "The inscription commit for {asset} is broadcast, but its reveal is not. The launch exists only once the reveal is on-chain, and until then the commit's BTC waits in an output only that reveal can spend.",
                  { asset: pendingReveal.asset },
                )}
              </p>
              {!pendingReveal.revealRawTx && !canInscribe && (
                <p className="mt-2">{t("Connect a wallet that supports this inscription reveal to finish the launch.")}</p>
              )}
              <CTA className="mt-3" size="md" onClick={finishLaunch} disabled={submitting || (!pendingReveal.revealRawTx && !canInscribe)}>
                {resuming && inscribeStep && inscribeStep !== "done"
                  ? t(INSCRIBE_STEP_LABELS[inscribeStep])
                  : t("Finish launching {asset}", { asset: pendingReveal.asset })}
              </CTA>
            </div>
          )}

          {abandoned && abandoned.address === address && !pendingReveal && (
            <div className="mt-5 rounded-2xl border border-gray-200 dark:border-gray-800 bg-gray-50 dark:bg-gray-800/40 p-4 text-sm text-gray-700 dark:text-gray-300">
              <p>
                {t(
                  "The inscription commit for {asset} never made it on-chain, and a coin it spends has since been spent by another confirmed transaction, so it never will. None of its BTC is waiting on a reveal, and you can start a new launch.",
                  { asset: abandoned.asset },
                )}
              </p>
            </div>
          )}

          {/* Name — on Counterparty the asset name is the ticker; one identity */}
          <div className="mt-6">
            <label htmlFor="asset-name" className="text-sm font-medium text-gray-700 dark:text-gray-300">
              {t("Name")} <span className="text-red-500">*</span>
            </label>
            <input
              id="asset-name"
              type="text"
              value={name}
              onChange={(e) => handleNameChange(e.target.value)}
              onBlur={() => checkName(name)}
              placeholder="PEPECOIN"
              maxLength={12}
              className={`${inputClass} font-mono uppercase`}
            />
            <p className="mt-1 text-xs text-gray-500 dark:text-gray-400">
              {nameCheck === "invalid" &&
                t("4-12 letters A-Z, cannot start with A (named assets only).")}
              {nameCheck === "checking" && t("Checking availability…")}
              {nameCheck === "available" && (
                <span className="text-green-600 dark:text-green-400">
                  {rich(t, "{name} is available (0.5 XCP registration fee applies — {link}).", {
                    name,
                    link: (
                      <LazyLink href="/dispense" className="underline">
                        {t("need XCP?")}
                      </LazyLink>
                    ),
                  })}
                </span>
              )}
              {nameCheck === "owned" && (
                <span className="text-green-700 dark:text-green-400">
                  {t(
                    "{name} is yours — this launch reuses your registered name (no registration fee). If the launch fails, the name locks at zero supply forever.",
                    { name },
                  )}
                </span>
              )}
              {nameCheck === "ineligible" && (
                <span className="text-red-600 dark:text-red-400">
                  {t("You own {name}, but {reason}.", { name, reason: ineligibleReason ?? "" })}
                </span>
              )}
              {nameCheck === "taken" && (
                <span className="text-red-600 dark:text-red-400">
                  {t("{name} is already registered.", { name })}
                  {walletStatus !== "connected" &&
                    ` ${t("If it's yours, connect that wallet to launch with it.")}`}
                </span>
              )}
              {nameCheck === "idle" &&
                t("The on-chain asset name — universally unique, can never change.")}
            </p>
          </div>

          {/* Image */}
          <div className="mt-5">
            <label htmlFor="token-image" className="text-sm font-medium text-gray-700 dark:text-gray-300">
              {t("Image")} <span className="text-red-500">*</span>
            </label>
            <div className="relative mt-1 flex min-h-32 items-center justify-center rounded-xl border-2 border-dashed border-gray-300 dark:border-gray-700 bg-gray-50 dark:bg-gray-800/60 p-4 hover:border-purple-400 dark:hover:border-purple-500">
              <input
                id="token-image"
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                onChange={async (e) => {
                  const file = e.target.files?.[0] ?? null;
                  setImage(file);
                  setAnimatedWebp(file ? await fileIsAnimatedWebp(file) : false);
                }}
                className="absolute inset-0 cursor-pointer opacity-0"
                aria-label={t("Upload token image")}
              />
              {image ? (
                <div className="flex items-center gap-3 text-sm">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={URL.createObjectURL(image)}
                    alt=""
                    className="size-16 rounded-full object-cover"
                  />
                  <div>
                    <div className="font-medium">{image.name}</div>
                    <div className="text-xs text-gray-500 dark:text-gray-400">
                      {t("{kb} KB · click to replace", { kb: (image.size / 1024).toFixed(0) })}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="text-center text-sm text-gray-500 dark:text-gray-400">
                  <div className="font-medium text-gray-700 dark:text-gray-300">
                    {t("Select an image or drag and drop it here")}
                  </div>
                  <div className="mt-1 text-xs">
                    {t("PNG, JPEG, WEBP or GIF · {limit} · square (1:1) recommended", {
                      limit: inscribe ? t("max 385 KB (inscribing)") : t("max {n} MB", { n: HOSTED_MAX_MB }),
                    })}
                  </div>
                </div>
              )}
            </div>
            {animatedWebp && (
              <p className="mt-2 rounded-md border border-amber-200 dark:border-amber-800 bg-amber-50 dark:bg-amber-950/40 p-2 text-xs text-amber-800 dark:text-amber-300">
                {t(
                  "This WEBP is animated. It will move on the site, but the announce channel can only post a still frame of it — Telegram has no way to play an animated WEBP. Upload the same art as a GIF and it moves there too.",
                )}
              </p>
            )}
            {isTaproot && (
              <label className="mt-3 flex items-start gap-2 text-sm text-gray-700 dark:text-gray-300">
                <input
                  type="checkbox"
                  checked={inscribe}
                  disabled={!canInscribe && !inscribe}
                  onChange={(e) => setInscribe(e.target.checked)}
                  className="mt-0.5"
                />
                <span>
                  <span className="font-medium">{t("Inscribe the image on-chain.")}</span>{" "}
                  <span className="text-xs text-gray-500 dark:text-gray-400">
                    {t(
                      "The image itself becomes the permanent on-chain description (commit + reveal, two signatures, higher fees scale with image size; the inscription is burned so it belongs to the asset forever). Max 385 KB. Taproot wallets only.",
                    )}
                  </span>
                  {!canInscribe && (
                    <span className="mt-1 block text-xs text-amber-700 dark:text-amber-300">
                      {t("Use a wallet that supports image inscriptions, or launch with a hosted image.")}
                    </span>
                  )}
                  {imageTooBigToInscribe && (
                    <span className="mt-1 block text-xs text-red-600 dark:text-red-400">
                      {t(
                        "This image is {kb} KB — inscribing caps at 385 KB. Use a smaller file or uncheck to host it instead.",
                        { kb: (image!.size / 1024).toFixed(0) },
                      )}
                    </span>
                  )}
                </span>
              </label>
            )}
          </div>

          {/* Description */}
          <div className="mt-5">
            <label htmlFor="token-description" className="text-sm font-medium text-gray-700 dark:text-gray-300">
              {t("Description")}
            </label>
            <textarea
              id="token-description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              rows={3}
              maxLength={2000}
              placeholder={t("What is this?")}
              className={inputClass}
            />
          </div>

          {/* Socials — we collect two URLs; there's nothing here worth
              hiding behind a disclosure. */}
          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            <SocialInput
              id="x-profile"
              label={t("X profile")}
              placeholder="https://x.com/yourtoken"
              value={xProfile}
              onChange={setXProfile}
              validate={isValidX}
            />
            <SocialInput
              id="telegram"
              label={t("Telegram")}
              placeholder="https://t.me/yourtoken"
              value={telegram}
              onChange={setTelegram}
              validate={isValidTelegram}
            />
          </div>

          {/* The due line — what pressing the button actually costs,
              stated before it's asked for, same grammar as swap/dispense. */}
          <div className="mt-5 border-t border-gray-100 dark:border-gray-800 pt-4">
            <dl className="space-y-1.5 text-xs text-gray-500 dark:text-gray-400">
              <div className="flex justify-between">
                <dt>Counterparty</dt>
                <dd className="font-medium tabular-nums text-gray-700 dark:text-gray-300">
                  {registrationFeeXcp > 0
                    ? `${registrationFeeXcp} XCP${
                        xcpUsd ? ` (${usd(registrationFeeXcp * xcpUsd)})` : ""
                      }`
                    : nameCheck === "owned"
                      ? t("none — you already own this name")
                      : "—"}
                </dd>
              </div>
              {feeRate !== undefined && (
                <div className="flex justify-between">
                  <dt>{t("Bitcoin tx fee")}</dt>
                  <dd className="tabular-nums text-gray-700 dark:text-gray-300">
                    {num.commas(launchCostSats(feeRate, launchDescription))}{" "}
                    sats
                    {btcUsd !== null && btcUsd !== undefined && (
                      <span className="text-gray-400 dark:text-gray-500">
                        {" "}
                        (
                        {usd(
                          (launchCostSats(feeRate, launchDescription) / SATS) *
                            btcUsd,
                        )}
                        )
                      </span>
                    )}
                  </dd>
                </div>
              )}
            </dl>
          </div>

          {uploadError && (
            <div role="alert" className="mt-4 rounded-md border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/40 p-3 text-sm text-red-700 dark:text-red-400">
              {uploadError}
            </div>
          )}
          {compose.status === "error" && (
            <p className="mt-4 rounded-md border border-red-200 dark:border-red-800 bg-red-50 dark:bg-red-950/40 p-3 text-sm text-red-700 dark:text-red-400">
              <ComposeError {...compose} />
            </p>
          )}

          <div className="mt-5">
            {walletStatus !== "connected" ? (
              <ConnectButton className="w-full" />
            ) : (
              <CTA onClick={handleLaunch} disabled={!canSubmit}>
                {buttonLabel}
              </CTA>
            )}
          </div>
        </div>

        {/* Live preview — the token as it'll actually look, plus the
            terms worth seeing before you sign rather than the full fixed
            list every launch already shares. */}
        <div className="mt-6 md:mt-0">
          <PreviewCard
            name={name}
            image={image}
            description={description}
            nameCheck={nameCheck}
            preannounceOption={preannounceOption}
            onPreannounceOptionChange={setPreannounceOption}
            customBlockInput={customBlockInput}
            onCustomBlockChange={setCustomBlockInput}
            blockHeight={blockHeight}
          />
        </div>
      </div>
    </div>
  );
}

function PreviewCard({
  name,
  image,
  description,
  nameCheck,
  preannounceOption,
  onPreannounceOptionChange,
  customBlockInput,
  onCustomBlockChange,
  blockHeight,
}: {
  name: string;
  image: File | null;
  description: string;
  nameCheck: NameCheck;
  preannounceOption: PreannounceOption;
  onPreannounceOptionChange: (o: PreannounceOption) => void;
  customBlockInput: string;
  onCustomBlockChange: (v: string) => void;
  blockHeight: number | undefined;
}) {
  const num = useNumbers();
  const t = useT();
  const customBlockNum = parseBoundedSetting(customBlockInput, 0x7fffffff, 1, 0).value ?? 0;
  const priceXcp = XCP69.PRICE / SATS;
  const lot = XCP69.QUANTITY_BY_PRICE / SATS;
  const targetXcp = fromSats(XCP69_RAISE_SATS);
  const supplyTokens = fromSats(XCP69.HARD_CAP);
  const statusLabel: Record<NameCheck, string> = {
    idle: msg("on-chain asset name"),
    checking: msg("checking…"),
    available: msg("available"),
    owned: msg("yours — reused, no fee"),
    taken: msg("already registered"),
    ineligible: msg("not launchable"),
    invalid: msg("4-12 letters, A-Z"),
  };
  const presetLabel = PREANNOUNCE_PRESETS.find((p) => p.id === preannounceOption)?.label;
  const statusTone: Record<NameCheck, string> = {
    idle: "text-gray-400 dark:text-gray-500",
    checking: "text-gray-400 dark:text-gray-500",
    available: "text-green-600 dark:text-green-400",
    owned: "text-green-700 dark:text-green-400",
    taken: "text-red-600 dark:text-red-400",
    ineligible: "text-red-600 dark:text-red-400",
    invalid: "text-gray-400 dark:text-gray-500",
  };

  return (
    <div className="md:sticky md:top-1/2 md:-translate-y-1/2 rounded-3xl border border-gray-200 dark:border-gray-800 bg-white dark:bg-gray-900 p-5">
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-center gap-3">
          {image ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img
              src={URL.createObjectURL(image)}
              alt=""
              className="size-14 shrink-0 rounded-2xl bg-gray-200 dark:bg-gray-700 object-cover"
            />
          ) : (
            <div className="flex size-14 shrink-0 items-center justify-center rounded-2xl bg-gray-200 dark:bg-gray-700 text-lg font-bold text-gray-400 dark:text-gray-500">
              {name.slice(0, 1) || "?"}
            </div>
          )}
          <div className="min-w-0">
            <div className="truncate text-lg font-bold leading-tight">
              {name || "YOURTOKEN"}
            </div>
            <div className={`text-xs font-medium ${statusTone[nameCheck]}`}>
              {t(statusLabel[nameCheck])}
            </div>
          </div>
        </div>
        {/* Advanced, and detached from any one fact below — this is a
            setting for the launch, not an attribute of it. */}
        <ScheduleGear
          option={preannounceOption}
          onOptionChange={onPreannounceOptionChange}
          customBlock={customBlockInput}
          onCustomBlockChange={onCustomBlockChange}
          blockHeight={blockHeight}
        />
      </div>

      {description && (
        <p className="mt-3 line-clamp-3 text-sm text-gray-600 dark:text-gray-400">{description}</p>
      )}

      {/* Touchstone facts only — what it costs, what the goal is, whether
          it's safe, and when it starts. Supply, the mint window's exact
          length, and the minimum-community floor are all true but not
          decision-relevant the way these four are; they live in the docs. */}
      <dl className="mt-4 space-y-2 border-t border-gray-200 dark:border-gray-800 pt-4 text-xs">
        <Row k={t("Supply")} v={num.commas(supplyTokens)} />
        <Row k={t("Price")} v={`${priceXcp} XCP / ${num.commas(lot)}`} />
        <Row k={t("Target")} v={t("{xcp} XCP or refund", { xcp: num.commas(targetXcp) })} />
        <Row k={t("Liquidity")} v={t("locked forever, LP burned")} />
        <Row
          k={t("Minting opens")}
          v={
            preannounceOption === "custom"
              ? customBlockInput
                ? t("block {n}", { n: num.commas(customBlockNum) })
                : t("custom block")
              : presetLabel
                ? t(presetLabel)
                : ""
          }
        />
      </dl>
    </div>
  );
}

/** The gear beside "Minting opens" — presets cover it for everyone else;
 *  Custom exists for staggering a batch of launches across specific future
 *  blocks (e.g. one per day for a couple months). */
function ScheduleGear({
  option,
  onOptionChange,
  customBlock,
  onCustomBlockChange,
  blockHeight,
}: {
  option: PreannounceOption;
  onOptionChange: (o: PreannounceOption) => void;
  customBlock: string;
  onCustomBlockChange: (v: string) => void;
  blockHeight: number | undefined;
}) {
  const num = useNumbers();
  const t = useT();
  const customNum = parseBoundedSetting(customBlock, 0x7fffffff, 1, 0).value ?? 0;
  const minBlock =
    blockHeight !== undefined ? blockHeight + CUSTOM_FLOOR_BLOCKS : undefined;
  const tooSoon =
    option === "custom" &&
    customBlock !== "" &&
    minBlock !== undefined &&
    customNum < minBlock;
  // Priced before it's chosen, not discovered on the receipt.
  const tightLead =
    option === "custom" &&
    !tooSoon &&
    customBlock !== "" &&
    blockHeight !== undefined &&
    customNum - blockHeight <= TIGHT_LEAD_BLOCKS;

  return (
    <GearPopover active={option !== "short"} label={t("Launch timing")} small>
      <div className="text-xs font-medium text-gray-500 dark:text-gray-400">{t("Minting opens")}</div>
      <div className="mt-2 flex items-center gap-1.5">
        {PREANNOUNCE_PRESETS.map((p) => (
          <button
            key={p.id}
            type="button"
            onClick={() => onOptionChange(p.id)}
            className={`flex-1 rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors ${
              option === p.id
                ? "border-purple-600 bg-purple-50 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300"
                : "border-gray-200 dark:border-gray-800 text-gray-600 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-700"
            }`}
          >
            {t(p.label)}
          </button>
        ))}
        <button
          type="button"
          onClick={() => onOptionChange("custom")}
          className={`flex-1 rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors ${
            option === "custom"
              ? "border-purple-600 bg-purple-50 dark:bg-purple-950/40 text-purple-700 dark:text-purple-300"
              : "border-gray-200 dark:border-gray-800 text-gray-600 dark:text-gray-400 hover:border-gray-300 dark:hover:border-gray-700"
          }`}
        >
          {t("Custom")}
        </button>
      </div>
      {option === "custom" && (
        <div className="mt-3">
          <div
            className={`flex items-center gap-1 rounded-lg border px-2 py-1 transition-colors focus-within:border-purple-400 dark:focus-within:border-purple-500 ${
              tooSoon ? "border-red-400 dark:border-red-500 bg-red-50 dark:bg-red-950/40" : "border-gray-200 dark:border-gray-800"
            }`}
          >
            <AmountInput
              value={customBlock}
              decimals={0}
              min={1}
              max={0x7fffffff}
              onChange={onCustomBlockChange}
              placeholder={minBlock ? String(minBlock) : t("block height")}
              ariaLabel={t("Target start block")}
              className="w-full bg-transparent text-xs font-medium outline-none"
            />
            <span className="text-xs text-gray-400 dark:text-gray-500">{t("block")}</span>
          </div>
          {customBlock === "" ? (
            <p className="mt-1.5 text-[11px] leading-relaxed text-gray-400 dark:text-gray-500">
              {t(
                "Any future block, {floor} — tighter than the presets go. Under 2 hours pays double the network fee.",
                { floor: minBlock ? t("{n} or later", { n: num.commas(minBlock) }) : t("at least 1 hour out") },
              )}
            </p>
          ) : tooSoon ? (
            <p className="mt-1.5 text-[11px] font-medium text-red-600 dark:text-red-400">
              {t(
                "Too soon — needs to be block {n} or later (1 hour out). The launch has to confirm before it opens.",
                { n: minBlock ? num.commas(minBlock) : "…" },
              )}
            </p>
          ) : (
            <>
              <p className="mt-1.5 text-[11px] leading-relaxed text-gray-400 dark:text-gray-500">
                {t("≈ {eta} from now — an estimate, not a guarantee; block time isn't exact.", {
                  eta: estimateFromBlocks(customNum - (blockHeight ?? customNum), t),
                })}
              </p>
              {tightLead && (
                <p className="mt-1.5 text-[11px] font-medium leading-relaxed text-amber-700 dark:text-amber-400">
                  {t(
                    "Double network fee at this lead — there aren't enough blocks to re-fee if the estimate comes in low, and a launch that confirms after it opens fails the standard.",
                  )}
                </p>
              )}
            </>
          )}
        </div>
      )}
    </GearPopover>
  );
}

function SocialInput({
  id,
  label,
  placeholder,
  value,
  onChange,
  validate,
}: {
  id: string;
  label: string;
  placeholder: string;
  value: string;
  onChange: (v: string) => void;
  validate: (v: string) => boolean;
}) {
  const t = useT();
  const [touched, setTouched] = useState(false);
  const valid = validate(value);
  const showError = touched && !valid;
  return (
    <div>
      <label htmlFor={id} className="text-sm font-medium text-gray-700 dark:text-gray-300">
        {label}
      </label>
      <input
        id={id}
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onBlur={() => setTouched(true)}
        placeholder={placeholder}
        className={`${inputClass} ${showError ? "border-red-400 dark:border-red-500" : ""}`}
      />
      {showError && (
        <p className="mt-1 text-xs text-red-600 dark:text-red-400">
          {t("Paste the profile URL or enter the handle.")}
        </p>
      )}
    </div>
  );
}

function Row({ k, v }: { k: string; v: string }) {
  return (
    <div className="flex justify-between gap-4">
      <dt className="text-gray-500 dark:text-gray-400">{k}</dt>
      <dd className="text-right font-medium tabular-nums text-gray-900 dark:text-gray-100">{v}</dd>
    </div>
  );
}
