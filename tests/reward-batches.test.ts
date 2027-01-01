import { describe, expect, it } from "vitest";
import { nextBatch, paymentsByAddress } from "../scripts/lib/reward-batches.mjs";

const mints = ["a", "b", "c", "d"].map((tx_hash) => ({ tx_hash }));

describe("the next reward batch", () => {
  it("starts after the mints already paid", () => {
    expect(nextBatch(mints, [])).toEqual({ first: 1, mints });
    expect(nextBatch(mints, ["b", "a"])).toEqual({ first: 3, mints: [{ tx_hash: "c" }, { tx_hash: "d" }] });
  });

  it("stops when there is nothing new, or the paid mints are not the first ones", () => {
    expect(() => nextBatch(mints, ["a", "b", "c", "d"])).toThrow("already paid");
    expect(() => nextBatch(mints, ["a", "c"])).toThrow("not the first 2");
    expect(() => nextBatch(mints, ["a", "gone"])).toThrow("not the first 2");
  });

  it("counts only this batch's transactions for somebody paid before", () => {
    const sends = [
      { destination: "x", quantity: "100", txid: "old" },
      { destination: "x", quantity: "300", txid: "new" },
    ];
    expect(paymentsByAddress(sends, ["old"]).get("x")).toEqual({ quantity: 300n, txids: new Set(["new"]) });
    expect(paymentsByAddress(sends, []).get("x")?.txids.size).toBe(2);
  });
});
