import { readFileSync } from "node:fs";
import { transformSync } from "esbuild";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nextAnnouncement } from "#api/telegram/digest";
import { withLock } from "#api/scheduler/lock";
import { closeWebSocket } from "#api/durable/websocket";
import { apiReplayDb } from "./helpers/api-replay-db";

vi.mock("cloudflare:workers", () => ({
  DurableObject: class {
    constructor(public ctx: unknown, public env: unknown) {}
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function compileAnnouncer() {
  const source = readFileSync(
    new URL("../apps/api/src/durable/announcer.ts", import.meta.url),
    "utf8",
  )
    .replace(/^import .*;\r?$/gm, "")
    .replace('export type { Queued } from "#api/telegram/digest";', "")
    .replace("export class Announcer", "class Announcer");
  const compiled = transformSync(source, { loader: "ts", target: "es2022" }).code;
  const send = vi.fn(async () => ({ ok: true, retryAfter: null }));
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
    enqueue(items: unknown[]): Promise<{ depth: number; newlyAccepted: string[]; known: string[] }>;
    drain(): Promise<number>;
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
    async delete(key: string | string[]) {
      if (Array.isArray(key)) {
        let n = 0;
        for (const k of key) if (kv.delete(k)) n++;
        return n;
      }
      return kv.delete(key);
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
  return { announcer, kv, send, getAlarm: () => alarmAt };
}

function compileSitePresence() {
  const source = readFileSync(
    new URL("../apps/api/src/durable/site-presence.ts", import.meta.url),
    "utf8",
  )
    .replace(/^import .*;\r?$/gm, "")
    .replace("export class SitePresence", "class SitePresence");
  const compiled = transformSync(source, { loader: "ts", target: "es2022" }).code;
  return new Function("DurableObject", "closeWebSocket", `${compiled};return SitePresence;`)(
    class {
      constructor(public ctx: unknown, public env: unknown) {}
    },
    closeWebSocket,
  ) as new (ctx: unknown, env: unknown) => {
    fetch(request: Request): Promise<Response>;
    webSocketMessage(ws: unknown, message: string): Promise<void>;
    webSocketClose(ws: unknown, code: number, reason: string): Promise<void>;
  };
}

describe("Announcer overflow and drain semantics", () => {
  const item = (key: string) => ({
    key,
    a: { text: `msg ${key}`, photo: null, asset: null },
    mintOf: null,
    earned: "0",
    paid: "0",
  });

  it("does not mark front-trimmed overflow items as accepted or known", async () => {
    const { announcer, kv } = compileAnnouncer();
    const batch = Array.from({ length: 505 }, (_, i) => item(`k${i}`));
    const result = await announcer.enqueue(batch);

    expect(result.depth).toBe(500);
    expect(result.newlyAccepted).toHaveLength(500);
    expect(result.known).toHaveLength(500);
    for (let i = 0; i < 5; i++) {
      expect(kv.has(`accepted:k${i}`)).toBe(false);
      expect(result.known).not.toContain(`k${i}`);
    }
    for (let i = 5; i < 505; i++) {
      expect(kv.has(`accepted:k${i}`)).toBe(true);
    }
  });

  it("clears accepted markers for unsent drained items while preserving sent markers", async () => {
    const { announcer, kv } = compileAnnouncer();
    await announcer.enqueue([item("sent-1"), item("unsent-2"), item("unsent-3")]);
    await announcer.alarm(); // sends sent-1

    expect(await announcer.drain()).toBe(2);
    expect(kv.has("accepted:sent-1")).toBe(true);
    expect(kv.has("accepted:unsent-2")).toBe(false);
    expect(kv.has("accepted:unsent-3")).toBe(false);

    // Re-enqueueing unsent items succeeds; sent-1 remains deduplicated.
    const retry = await announcer.enqueue([item("sent-1"), item("unsent-2")]);
    expect(retry.newlyAccepted).toEqual(["unsent-2"]);
    expect(retry.known).toEqual(["sent-1", "unsent-2"]);
    expect(retry.depth).toBe(1);
  });
});

describe("withLock lease ownership", () => {
  it("keeps the lease for as long as the work runs", async () => {
    const database = apiReplayDb();
    vi.useFakeTimers({ now: 1_700_000_000_000 });
    try {
      let finish!: () => void;
      const slow = withLock(database.db, 110, () => new Promise<void>((resolve) => { finish = resolve; }));
      await vi.advanceTimersByTimeAsync(600_000);
      expect(await withLock(database.db, 110, async () => undefined)).toBe(false);
      finish();
      expect(await slow).toBe(true);
      expect(await withLock(database.db, 110, async () => undefined)).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      database.raw.close();
    }
  });

  it("does not allow an overrunning tick to release a successor's lease", async () => {
    const database = apiReplayDb();
    try {
      let now = 1_700_000_000_000;
      vi.spyOn(Date, "now").mockImplementation(() => now);

      let finishA!: () => void;
      let finishB!: () => void;
      const tickA = withLock(
        database.db,
        110,
        () => new Promise<void>((resolve) => { finishA = resolve; }),
      );
      await vi.waitFor(() => expect(finishA).toBeDefined());

      // Advance past Tick A's 110s lease so Tick B legitimately takes over.
      now += 120_000;
      const tickB = withLock(
        database.db,
        110,
        () => new Promise<void>((resolve) => { finishB = resolve; }),
      );
      await vi.waitFor(() => expect(finishB).toBeDefined());

      // Tick A finally finishes and runs its finally block.
      finishA();
      expect(await tickA).toBe(true);

      // Tick C must still be blocked because Tick B still owns the lease.
      const tickCRan = await withLock(database.db, 110, async () => undefined);
      expect(tickCRan).toBe(false);

      finishB();
      expect(await tickB).toBe(true);

      // Once Tick B finishes, a new tick can claim the lock.
      const tickDRan = await withLock(database.db, 110, async () => undefined);
      expect(tickDRan).toBe(true);
    } finally {
      database.raw.close();
    }
  });
});

describe("SitePresence broadcast coalescing", () => {
  it("coalesces rapid joins over a 5-second trailing window instead of broadcasting O(N^2)", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_800_000_000_000);
    const SitePresenceClass = compileSitePresence();
    const sockets: Array<{
      readyState: number;
      sent: string[];
      attachment: unknown;
      send(body: string): void;
      close(): void;
      serializeAttachment(v: unknown): void;
      deserializeAttachment(): unknown;
    }> = [];
    const makeSocket = () => {
      const s = {
        readyState: 1,
        sent: [] as string[],
        attachment: null as unknown,
        send(body: string) {
          this.sent.push(body);
        },
        close() {
          this.readyState = 3;
        },
        serializeAttachment(v: unknown) {
          this.attachment = v;
        },
        deserializeAttachment() {
          return this.attachment;
        },
      };
      return s;
    };

    const ctx = {
      getWebSockets: () => sockets,
      acceptWebSocket: (ws: (typeof sockets)[number]) => {
        sockets.push(ws);
      },
    };
    const room = new SitePresenceClass(ctx, {});

    vi.stubGlobal(
      "WebSocketPair",
      class {
        0 = {};
        1 = makeSocket();
      },
    );
    vi.stubGlobal(
      "Response",
      class {
        status: number;
        constructor(_body: unknown, init: { status: number }) {
          this.status = init.status;
        }
      },
    );

    // 10 visitors connect within 100ms.
    for (let i = 0; i < 10; i++) {
      await room.fetch(
        new Request("https://api.xcp.fun/ws/presence", { headers: { Upgrade: "websocket" } }),
      );
      await room.webSocketMessage(sockets[i]!, JSON.stringify({ type: "hello", id: `v-${i}` }));
    }

    // First socket got its initial count (1) on connect; subsequent 9 joins
    // were coalesced into one trailing timer rather than 9 immediate broadcasts.
    expect(sockets[0]!.sent).toEqual(['{"type":"count","count":1}']);

    // Trailing flush after 5s delivers final count=10 once to everyone.
    vi.advanceTimersByTime(5_000);
    expect(sockets[0]!.sent).toEqual([
      '{"type":"count","count":1}',
      '{"type":"count","count":10}',
    ]);
    expect(sockets[9]!.sent.at(-1)).toBe('{"type":"count","count":10}');
  });
});

describe("LaunchRoom routing by validated fairminter txHash", () => {
  it("rejects unindexed unknown fairminters and keys rooms by lowercase txHash", async () => {
    const database = apiReplayDb();
    try {
      const validTx = "a".repeat(64);
      const relaunchTx = "b".repeat(64);
      const bogusTx = "c".repeat(64);
      const insertLaunch = database.raw.prepare(
        `INSERT INTO launches (
           tx_hash, tx_index, asset, source, divisible, start_block, end_block,
           price, quantity_by_price, hard_cap, soft_cap, max_mint_per_tx,
           premint_quantity, burn_payment, lock_quantity, lock_description,
           conforming, status, phase, current_deadline_block, seen_at_block, updated_at
         ) VALUES (?, ?, 'TESTCOIN', '1Creator', 1, 100, 1100, '1', '1', '100', '69', '10', '0', 0, 1, 1, ?, 'open', 'minting', 1100, 100, 1)`,
      );
      insertLaunch.run(validTx, 1, 0);
      insertLaunch.run(relaunchTx, 2, 1);

      vi.stubGlobal("caches", {
        default: {
          match: async () => undefined,
          put: async () => undefined,
        },
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async () => new Response(null, { status: 404 })),
      );

      const roomIds: string[] = [];
      const env = {
        DB: database.db,
        LAUNCH_ROOM: {
          idFromName(name: string) {
            roomIds.push(name);
            return name;
          },
          get() {
            return {
              fetch: async () => new Response("ok", { status: 200 }),
            };
          },
        },
      };

      const { default: worker } = await import("#api/index");

      // Unknown tx_hash is rejected with 404 before touching LAUNCH_ROOM.
      const rejected = await worker.fetch(
        new Request(`https://api.xcp.fun/ws/launches/TESTCOIN?fm=${bogusTx}`, {
          headers: { Upgrade: "websocket" },
        }),
        env as never,
        {} as never,
      );
      expect(rejected.status).toBe(404);
      expect(roomIds).toEqual([]);

      // Both incarnations of a relaunched ticker get distinct rooms keyed by txHash.
      const first = await worker.fetch(
        new Request(`https://api.xcp.fun/ws/launches/TESTCOIN?fm=${validTx.toUpperCase()}`, {
          headers: { Upgrade: "websocket" },
        }),
        env as never,
        {} as never,
      );
      expect(first.status).toBe(200);
      const second = await worker.fetch(
        new Request(`https://api.xcp.fun/ws/launches/TESTCOIN?fm=${relaunchTx}`, {
          headers: { Upgrade: "websocket" },
        }),
        env as never,
        {} as never,
      );
      expect(second.status).toBe(200);
      expect(roomIds).toEqual([validTx, relaunchTx]);
    } finally {
      database.raw.close();
    }
  });
});
