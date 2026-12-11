// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PressurePanel } from "@/app/[lang]/[asset]/_components/pressure-panel";
import { LocaleProvider } from "@/lib/i18n/client";
import type { PairActivity, WindowVolume } from "@/lib/api/counterparty";

const emptyWindow = (): WindowVolume => ({
  trades: 0,
  buys: 0,
  sells: 0,
  volumeXcpRaw: "0",
  buyVolXcpRaw: "0",
  sellVolXcpRaw: "0",
  buyers: 0,
  sellers: 0,
});

const activeWindow = (trades: number): WindowVolume => ({
  trades,
  buys: Math.ceil(trades * 0.6),
  sells: Math.floor(trades * 0.4),
  volumeXcpRaw: "500000000",
  buyVolXcpRaw: "300000000",
  sellVolXcpRaw: "200000000",
  buyers: 5,
  sellers: 3,
});

let root: Root;
let container: HTMLDivElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
});

async function mount(activity: PairActivity) {
  await act(async () => {
    root.render(
      <LocaleProvider locale="en" messages={{}}>
        <PressurePanel activity={activity} xcpUsd={2.5} />
      </LocaleProvider>,
    );
  });
}

describe("PressurePanel", () => {
  it("auto-selects 30d when 24h is empty and keeps tabs accessible on an empty window", async () => {
    await mount({
      "24h": emptyWindow(),
      "30d": activeWindow(10),
      all: activeWindow(25),
    });

    // Opens directly on 30d with 10 trades instead of trapping on "No trades in this window."
    expect(container.textContent).toContain("10 trades");
    expect(container.textContent).toContain("6 buys");
    expect(container.textContent).not.toContain("No trades in this window.");

    // Switching back to 24h shows the empty state while keeping the window switcher mounted.
    const tab24h = [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')].find((b) => b.textContent === "24h")!;
    await act(() => {
      tab24h.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
      tab24h.click();
    });
    expect(container.textContent).toContain("No trades in this window.");
    expect(container.querySelectorAll('[role="tab"]').length).toBe(3);
  });

  it("falls back to All when both 24h and 30d have zero trades", async () => {
    await mount({
      "24h": emptyWindow(),
      "30d": emptyWindow(),
      all: activeWindow(7),
    });
    expect(container.textContent).toContain("7 trades");
    expect(container.textContent).toContain("5 buys");
  });

  it("returns null when a token has zero all-time trades", async () => {
    await mount({
      "24h": emptyWindow(),
      "30d": emptyWindow(),
      all: emptyWindow(),
    });
    expect(container.textContent).toBe("");
  });
});
