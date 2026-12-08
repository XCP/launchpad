import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { launchesRoute } from "#api/read/launches";
import { MIRRORS, refreshMirrors } from "#api/indexer/mirrors";
import { nextAnnouncement } from "#api/telegram/digest";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function stubCache() {
  vi.stubGlobal("caches", {
    default: {
      match: async () => undefined,
      put: async () => undefined,
    },
  });
}

function recordingDb() {
  const bound: { sql: string; args: unknown[] }[] = [];
  const makeStmt = (sql: string) => ({
    sql,
    args: [] as unknown[],
    bind(...args: unknown[]) {
      const next = makeStmt(sql);
      next.args = args;
      return next;
    },
    async all() {
      bound.push({ sql, args: this.args });
      return { results: [] };
    },
    async first() {
      bound.push({ sql, args: this.args });
      return null;
    },
    async run() {
      bound.push({ sql, args: this.args });
      return { meta: { rows_written: 0 } };
    },
  });
  return {
    bound,
    db: {
      prepare: (sql: string) => makeStmt(sql),
      async batch(stmts: ReturnType<typeof makeStmt>[]) {
        for (const s of stmts) bound.push({ sql: s.sql, args: s.args });
        return stmts.map(() => ({ results: [] }));
      },
    } as unknown as D1Database,
  };
}

describe("API pagination lower-bound guards", () => {
  it.each([
    ["/v2/launches?per_phase=-1"],
    ["/v2/minters?limit=-1&offset=-50"],
    ["/v2/events/by/1Address1111111111111111111111111?limit=-1&offset=-10"],
    ["/v2/mints/by/1Address1111111111111111111111111?limit=-1&offset=-10"],
    ["/v2/candles/PEPE?limit=-1"],
  ])("never passes negative LIMIT or OFFSET to D1 for %s", async (path) => {
    stubCache();
    const { db, bound } = recordingDb();
    const res = await launchesRoute.fetch(
      new Request(`https://api.xcp.fun${path}`),
      { DB: db } as never,
      { waitUntil: () => undefined } as never,
    );
    expect(res.status).toBe(200);
    expect(bound.length).toBeGreaterThan(0);
    for (const call of bound) {
      for (const arg of call.args) {
        if (typeof arg === "number") {
          expect(arg).toBeGreaterThanOrEqual(0);
          expect(Number.isInteger(arg)).toBe(true);
        }
      }
      const limitMatch = call.sql.match(/LIMIT\s+\?(\d+)/i);
      if (limitMatch) {
        const limitArg = call.args[Number(limitMatch[1]) - 1];
        expect(typeof limitArg).toBe("number");
        expect(limitArg as number).toBeGreaterThanOrEqual(1);
      }
    }
  });
});

describe("Announcer concurrent enqueue safety", () => {
  const source = readFileSync(
    new URL("../apps/api/src/durable/announcer.ts", import.meta.url),
    "utf8",
  )
    .replace(/^import .*;\r?$/gm, "")
    .replace("export type { Queued } from \"#api/telegram/digest\";", "")
    .replace("export class Announcer", "class Announcer");
  const compiled = transformSync(source, { loader: "ts", target: "es2022" }).code;

  it("preserves items enqueued while send() is in flight", async () => {
    let releaseSend!: () => void;
    const send = vi.fn(
      () =>
        new Promise<{ ok: boolean; retryAfter: number | null }>((resolve) => {
          releaseSend = () => resolve({ ok: true, retryAfter: null });
        }),
    );
    const stampArtVersion = vi.fn(async (_bucket: unknown, a: unknown) => a);
    const AnnouncerClass = new Function(
      "DurableObject",
      "nextAnnouncement",
      "stampArtVersion",
      "send",
      `${compiled};return Announcer;`,
    )(
      class {
        constructor(public ctx: unknown, public env: unknown) {}
      },
      nextAnnouncement,
      stampArtVersion,
      send,
    ) as new (ctx: unknown, env: unknown) => {
      enqueue(items: unknown[]): Promise<{ depth: number }>;
      alarm(): Promise<void>;
      depth(): Promise<number>;
    };

    const kv = new Map<string, unknown>();
    let alarmAt: number | null = null;
    const storage = {
      async get(key: string | string[]) {
        if (Array.isArray(key)) {
          const out = new Map<string, unknown>();
          for (const k of key) if (kv.has(k)) out.set(k, structuredClone(kv.get(k)));
          return out;
        }
        return structuredClone(kv.get(key));
      },
      async put(key: string | Record<string, unknown>, value?: unknown) {
        if (typeof key === "string") kv.set(key, structuredClone(value));
        else for (const [k, v] of Object.entries(key)) kv.set(k, structuredClone(v));
      },
      async getAlarm() {
        return alarmAt;
      },
      async setAlarm(at: number) {
        alarmAt = at;
      },
      async deleteAlarm() {
        alarmAt = null;
      },
      async transaction<T>(fn: (txn: typeof storage) => Promise<T>): Promise<T> {
        return fn(storage);
      },
    };

    const announcer = new AnnouncerClass(
      { storage },
      { TELEGRAM_BOT_TOKEN: "tok", TELEGRAM_CHAT_ID: "-1", METADATA: {} },
    );

    const item = (key: string) => ({
      key,
      a: { text: `msg ${key}`, photo: null, asset: null },
      mintOf: null,
      earned: "0",
      paid: "0",
    });

    await announcer.enqueue([item("k1"), item("k2")]);
    const inFlight = announcer.alarm();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));

    // Concurrent enqueue arrives while Telegram send() is awaiting network I/O.
    await announcer.enqueue([item("k3")]);

    releaseSend();
    await inFlight;

    const remaining = (await storage.get("queue")) as { key: string }[];
    expect(remaining.map((r) => r.key)).toEqual(["k2", "k3"]);
  });
});

describe("Mirror SVG rejection", () => {
  it("refuses image/svg+xml from mirrored hosts and cancels its body", async () => {
    const target = MIRRORS[0];
    if (!target) return;
    const cancel = vi.fn(async () => undefined);
    const put = vi.fn();
    const bucket = {
      head: vi.fn(async () => null),
      put,
    } as unknown as R2Bucket;

    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url === target.metadata) {
          return Response.json({
            images: [{ type: "standard", data: "https://example.com/evil.svg" }],
          });
        }
        return {
          ok: true,
          headers: new Headers({ "content-type": "image/svg+xml; charset=utf-8" }),
          body: { cancel },
        } as unknown as Response;
      }),
    );

    const result = await refreshMirrors(bucket, target.untilBlock - 1);
    expect(result.failed).toBe(1);
    expect(result.updated).toBe(0);
    expect(put).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
  });
});
