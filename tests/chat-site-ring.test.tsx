// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChatSiteRing, COMMUNITY_SITES, sortCommunitySites } from "@/components/chat-site-ring";
import { LocaleProvider } from "@/lib/i18n/client";

const mockState = vi.hoisted(() => ({
  ranks: null as ReadonlyMap<string, number> | null,
}));
vi.mock("@/hooks/use-site-ring", () => ({ useSiteRingOrder: () => mockState.ranks }));

let root: Root;
let container: HTMLDivElement;
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => {
  mockState.ranks = null;
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(() => root.unmount());
  container.remove();
});

describe("ChatSiteRing", () => {
  it("orders community sites dynamically by live market-cap rank", () => {
    const ranks = new Map([
      ["XCPETS", 0],
      ["MEMENOME", 1],
      ["HONDACIVIC", 2],
    ]);
    const ordered = sortCommunitySites(COMMUNITY_SITES, ranks);
    expect(ordered.slice(0, 3).map((s) => s.asset)).toEqual(["XCPETS", "MEMENOME", "HONDACIVIC"]);
  });

  it("renders opreturn.art on top and all community sites in live market-cap order", async () => {
    mockState.ranks = new Map([
      ["SEISMONSTER", 0],
      ["XCPETS", 1],
      ["HONDACIVIC", 2],
    ]);
    await act(async () => {
      root.render(
        <LocaleProvider locale="en" messages={{}}>
          <ChatSiteRing />
        </LocaleProvider>,
      );
    });
    const opreturn = container.querySelector('a[href="https://opreturn.art/"]');
    expect(opreturn).toBeTruthy();
    const assets = [...container.querySelectorAll<HTMLAnchorElement>("[data-site-ring-asset]")].map(
      (el) => el.dataset.siteRingAsset,
    );
    expect(assets.slice(0, 3)).toEqual(["SEISMONSTER", "XCPETS", "HONDACIVIC"]);
    expect(assets).toHaveLength(COMMUNITY_SITES.length);
  });
});
