// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MarketPulse } from "@/app/[lang]/_components/market-pulse";

vi.mock("next/navigation", () => ({
  useRouter: () => ({ prefetch: vi.fn(), push: vi.fn() }),
}));

vi.mock("next/link", () => ({
  default: ({ href, prefetch: _prefetch, children, ...props }: { href: string; prefetch?: boolean; children?: React.ReactNode }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

globalThis.IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;
const requestedUrls: string[] = [];

beforeEach(() => {
  requestedUrls.length = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = input instanceof Request ? input.url : String(input);
      requestedUrls.push(url);
      return Response.json({
        result: [
          { timestamp: Date.UTC(2025, 0, 1), price: 10 },
          { timestamp: Date.UTC(2026, 0, 1), price: 12 },
        ],
      });
    }),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const buttonByText = (text: string) =>
  [...document.querySelectorAll("button")].find(
    (node) => node.textContent?.trim().toLowerCase() === text.toLowerCase(),
  );

describe("MarketPulse price modal", () => {
  it("keeps the selected date range when switching between BTC and XCP", async () => {
    await act(async () => {
      root.render(
        <MarketPulse
          btcUsd={100_000}
          xcpUsd={12.34}
          btcChange30d={5.2}
          xcpChange30d={10.4}
        />,
      );
    });

    const openBtc = container.querySelector<HTMLButtonElement>('button[aria-label="Open Bitcoin price"]');
    expect(openBtc).not.toBeNull();
    await act(async () => {
      openBtc!.click();
    });
    expect(requestedUrls).toEqual(["/api/btc-history?days=30"]);

    const oneYear = buttonByText("1Y");
    expect(oneYear).toBeDefined();
    await act(async () => {
      oneYear!.click();
    });
    expect(oneYear!.getAttribute("aria-pressed")).toBe("true");
    expect(requestedUrls.at(-1)).toBe("/api/btc-history?days=365");

    const xcpToggle = buttonByText("xcp");
    expect(xcpToggle).toBeDefined();
    await act(async () => {
      xcpToggle!.click();
    });
    expect(buttonByText("1Y")?.getAttribute("aria-pressed")).toBe("true");
    expect(requestedUrls.at(-1)).toBe("/api/xcp-history?days=365");

    const btcToggle = buttonByText("btc");
    expect(btcToggle).toBeDefined();
    await act(async () => {
      btcToggle!.click();
    });
    expect(buttonByText("1Y")?.getAttribute("aria-pressed")).toBe("true");
    expect(requestedUrls.at(-1)).toBe("/api/btc-history?days=365");
  });

  it("resets the date range to 30D when reopened from the ticker button", async () => {
    await act(async () => {
      root.render(
        <MarketPulse
          btcUsd={100_000}
          xcpUsd={12.34}
          btcChange30d={5.2}
          xcpChange30d={10.4}
        />,
      );
    });

    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Open XCP price"]')!.click();
    });
    await act(async () => {
      buttonByText("1Y")!.click();
    });
    expect(requestedUrls.at(-1)).toBe("/api/xcp-history?days=365");

    await act(async () => {
      document.querySelector<HTMLButtonElement>('button[aria-label="Close"]')!.click();
    });
    await act(async () => {
      container.querySelector<HTMLButtonElement>('button[aria-label="Open Bitcoin price"]')!.click();
    });

    expect(buttonByText("30D")?.getAttribute("aria-pressed")).toBe("true");
    expect(requestedUrls.at(-1)).toBe("/api/btc-history?days=30");
  });
});
