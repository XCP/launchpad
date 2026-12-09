import { COUNTERPARTY_API_BASE } from "@/lib/constants";

const MAX_PATH_LEN = 1_024;
const MAX_QUERY_LEN = 32_768;
const TX_HASH = /^[a-fA-F0-9]{64}$/;
/**
 * Allowed Counterparty `/v2/<namespace>` roots for the same-origin emergency
 * SDK fallback. Unlike `api.xcp.fun/node/v2` (which excludes compose), this
 * route MUST admit `/addresses/<addr>/compose/*` and `/utxos/<utxo>/compose/*`
 * for wallet fallback flows, while still blocking admin/debug endpoints and
 * GET broadcasts (`/v2/bitcoin/transactions?signedhex=...`).
 */
const ALLOWED_NAMESPACES = new Set([
  "addresses",
  "assets",
  "blocks",
  "fairminters",
  "mempool",
  "orders",
  "pools",
  "transactions",
  "utxos",
]);

/** Emergency GET fallback when a direct wallet read fails behind CORS.
 * Live node requests remain primary for quotes, composition and preflight.
 * Broadcasting stays on the SDK's existing direct provider transports. */
function protocolPath(path: string[]): string | null {
  if (
    path[0] !== "v2" ||
    path.some(
      (part) =>
        !part ||
        part === "." ||
        part === ".." ||
        /[\\/%\u0000-\u0020\u007f]/.test(part),
    )
  ) {
    return null;
  }
  const rest = path.slice(1);
  if (rest.length === 0) return "/";
  const [ns, seg1, seg2] = rest;
  if (ns === "bitcoin") {
    // Allow only single-tx read `/v2/bitcoin/transactions/<64-hex-txid>`,
    // never broadcast `/v2/bitcoin/transactions?signedhex=...`.
    if (rest.length !== 3 || seg1 !== "transactions" || !TX_HASH.test(seg2!)) {
      return null;
    }
  } else if (!ALLOWED_NAMESPACES.has(ns!)) {
    return null;
  }
  const encoded = `/${rest.map(encodeURIComponent).join("/")}`;
  return encoded.length <= MAX_PATH_LEN ? encoded : null;
}

type Context = { params: Promise<{ path: string[] }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin && origin !== url.origin) {
    return Response.json(
      { error: "Cross-origin request refused" },
      { status: 403, headers: { "cache-control": "no-store" } },
    );
  }
  const path = protocolPath((await context.params).path);
  if (path === null) return Response.json({ error: "Not found" }, { status: 404 });
  if (url.search.length > MAX_QUERY_LEN) {
    return Response.json(
      { error: "Query too long" },
      { status: 400, headers: { "cache-control": "no-store" } },
    );
  }
  let response: Response;
  try {
    response = await fetch(`${COUNTERPARTY_API_BASE}${path}${url.search}`, {
      signal: AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]),
      redirect: "manual",
      cache: "no-store",
      headers: { accept: "application/json" },
    });
  } catch {
    return Response.json({ error: "Protocol service unavailable" }, {
      status: 502, headers: { "cache-control": "no-store" },
    });
  }
  if (response.status >= 300 && response.status < 400) {
    await response.body?.cancel().catch(() => undefined);
    return Response.json({ error: "Unexpected node redirect" }, {
      status: 502, headers: { "cache-control": "no-store" },
    });
  }
  const retryAfter = response.headers.get("retry-after");
  const encoding = response.headers.get("content-encoding");
  return new Response(response.body, {
    status: response.status,
    headers: {
      "content-type": response.headers.get("content-type") ?? "application/json",
      "cache-control": "no-store",
      ...(retryAfter ? { "retry-after": retryAfter } : {}),
      ...(encoding ? { "content-encoding": encoding } : {}),
    },
  });
}

export async function POST(request: Request): Promise<Response> {
  await request.body?.cancel().catch(() => undefined);
  return Response.json({ error: "Method not allowed" }, {
    status: 405, headers: { allow: "GET", "cache-control": "no-store" },
  });
}
