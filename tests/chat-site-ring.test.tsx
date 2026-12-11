// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LocaleProvider } from "@/lib/i18n/client";
import {
  ChatSiteRing,
  COMMUNITY_SITES,
  findCommunitySite,
  sortCommunitySites,
  TokenSidebarCards,
} from "@/components/chat-site-ring";

const mockUseSiteRingOrder = vi.fn<() => ReadonlyMap<string, number> | null>(() => null);

vi.mock("@/hooks/use-site-ring", () => ({
  useSiteRingOrder: () => mockUseSiteRingOrder(),
}));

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
  mockUseSiteRingOrder.mockReset();
  mockUseSiteRingOrder.mockReturnValue(null);
});

async function mount(node: React.ReactNode) {
  await act(async () => {
    root.render(
      <LocaleProvider locale="en" messages={{}}>
        {node}
      </LocaleProvider>,
    );
  });
}

describe("ChatSiteRing", () => {
  it("shows top 4 unified cards by default and expands to all 8 in live market-cap order", async () => {
    mockUseSiteRingOrder.mockReturnValue(
      new Map([
        ["MEMENOME", 0],
        ["XCPETS", 1],
        ["HONDACIVIC", 2],
        ["FAKEDIVIDEND", 3],
      ]),
    );

    await mount(<ChatSiteRing />);

    const initialAssets = [...container.querySelectorAll("[data-site-ring-asset]")].map((el) =>
      el.getAttribute("data-site-ring-asset"),
    );
    expect(initialAssets).toEqual(["OPRETURN", "MEMENOME", "XCPETS", "HONDACIVIC"]);

    const toggle = container.querySelector<HTMLButtonElement>("button");
    expect(toggle?.textContent).toBe("Show all 8 sites");
    expect(toggle?.getAttribute("aria-expanded")).toBe("false");

    await act(() => {
      toggle?.click();
    });

    const expandedAssets = [...container.querySelectorAll("[data-site-ring-asset]")].map((el) =>
      el.getAttribute("data-site-ring-asset"),
    );
    expect(expandedAssets).toHaveLength(COMMUNITY_SITES.length + 1);
    expect(expandedAssets.slice(0, 5)).toEqual([
      "OPRETURN",
      "MEMENOME",
      "XCPETS",
      "HONDACIVIC",
      "FAKEDIVIDEND",
    ]);
    expect(toggle?.textContent).toBe("Show fewer");
    expect(toggle?.getAttribute("aria-expanded")).toBe("true");
  });

  it("preserves default order when live market-cap ranks are not yet loaded", () => {
    expect(sortCommunitySites(COMMUNITY_SITES, null).map((s) => s.asset)).toEqual(
      COMMUNITY_SITES.map((s) => s.asset),
    );
  });
});

describe("TokenSidebarCards", () => {
  it("shows opreturn.art + the token's own site (2 cards, no toggle) when the token has a site", async () => {
    await mount(<TokenSidebarCards asset="memenome" />);

    const assets = [...container.querySelectorAll("[data-site-ring-asset]")].map((el) =>
      el.getAttribute("data-site-ring-asset"),
    );
    expect(assets).toEqual(["OPRETURN", "MEMENOME"]);
    expect(container.querySelector("button")).toBeNull();
  });

  it("shows only opreturn.art (1 card, no toggle) when the token has no community site", async () => {
    expect(findCommunitySite("CAPTAINDAN")).toBeNull();
    await mount(<TokenSidebarCards asset="CAPTAINDAN" />);

    const assets = [...container.querySelectorAll("[data-site-ring-asset]")].map((el) =>
      el.getAttribute("data-site-ring-asset"),
    );
    expect(assets).toEqual(["OPRETURN"]);
    expect(container.querySelector("button")).toBeNull();
  });
});
