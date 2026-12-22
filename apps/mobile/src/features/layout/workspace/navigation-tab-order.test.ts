import { describe, expect, it } from "vite-plus/test";
import {
  MOBILE_RAIL_PRIMARY_CAPACITY,
  availableNavigationTabOrder,
  moveNavigationTab,
  navigationCustomizationAvailable,
  overflowNavigationTabs,
  resolveNavigationTabOrder,
  selectedNavigationTab,
  toggleNavigationTabVisibility,
  visibleNavigationTabs,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("defaults to 3 primary slots + overflow with Home configured", () => {
    const options = { homeConfigured: true };
    expect(resolveNavigationTabOrder(undefined, options)).toEqual([
      "home",
      "threads",
      "inbox",
      "pullRequests",
      "usage",
      "issues",
    ]);
    expect(visibleNavigationTabs(undefined, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "home",
      "threads",
      "inbox",
    ]);
    expect(overflowNavigationTabs(undefined, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "pullRequests",
      "usage",
      "issues",
    ]);
    expect(navigationCustomizationAvailable(availableNavigationTabOrder(options).length)).toBe(
      true,
    );
  });

  it("omits Home cleanly when no Home thread is configured", () => {
    const options = { homeConfigured: false };
    expect(resolveNavigationTabOrder(undefined, options)).toEqual([
      "threads",
      "inbox",
      "pullRequests",
      "usage",
      "issues",
    ]);
    expect(visibleNavigationTabs(undefined, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "threads",
      "inbox",
      "pullRequests",
    ]);
    expect(overflowNavigationTabs(undefined, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "usage",
      "issues",
    ]);
    expect(navigationCustomizationAvailable(availableNavigationTabOrder(options).length)).toBe(
      true,
    );
  });

  it("migrates older saved preferences without scrambling explicit order", () => {
    const legacy = ["threads", "pullRequests", "inbox", "issues"];
    expect(resolveNavigationTabOrder(legacy, { homeConfigured: true })).toEqual([
      "threads",
      "pullRequests",
      "inbox",
      "issues",
      "home",
      "usage",
    ]);
    expect(resolveNavigationTabOrder(legacy, { homeConfigured: false })).toEqual([
      "threads",
      "pullRequests",
      "inbox",
      "issues",
      "usage",
    ]);
  });

  it("moves displaced tabs automatically into More overflow when reordering", () => {
    const options = { homeConfigured: true };
    let order = moveNavigationTab(undefined, "pullRequests", 0, options);
    order = moveNavigationTab(order, "usage", 1, options);
    expect(visibleNavigationTabs(order, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "pullRequests",
      "usage",
      "home",
    ]);
    expect(overflowNavigationTabs(order, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "threads",
      "inbox",
      "issues",
    ]);
  });

  it("toggles visibility, excludes hidden tabs from rail and More, and keeps at least one tab enabled", () => {
    const options = { homeConfigured: true };
    const hiddenInbox = toggleNavigationTabVisibility([], "inbox", options);
    expect(hiddenInbox).toEqual(["inbox"]);
    expect(
      visibleNavigationTabs(undefined, hiddenInbox, MOBILE_RAIL_PRIMARY_CAPACITY, options),
    ).toEqual(["home", "threads", "pullRequests"]);
    expect(
      overflowNavigationTabs(undefined, hiddenInbox, MOBILE_RAIL_PRIMARY_CAPACITY, options),
    ).toEqual(["usage", "issues"]);

    // Attempting to hide the last remaining enabled destination is rejected.
    const almostAllHidden = ["home", "inbox", "pullRequests", "usage", "issues"] as const;
    expect(toggleNavigationTabVisibility(almostAllHidden, "threads", options)).toEqual(
      almostAllHidden,
    );
    // Showing a hidden tab still works.
    expect(toggleNavigationTabVisibility(almostAllHidden, "inbox", options)).toEqual([
      "home",
      "pullRequests",
      "usage",
      "issues",
    ]);
  });

  it("highlights Home when visible and falls back to Threads when Home is in More", () => {
    const options = { homeConfigured: true };
    expect(
      selectedNavigationTab(undefined, "home", false, [], MOBILE_RAIL_PRIMARY_CAPACITY, options),
    ).toBe("home");
    expect(
      selectedNavigationTab(
        ["threads", "inbox", "pullRequests", "home", "usage", "issues"],
        "home",
        false,
        [],
        MOBILE_RAIL_PRIMARY_CAPACITY,
        options,
      ),
    ).toBe("threads");
    expect(
      selectedNavigationTab(
        undefined,
        "pullRequests",
        false,
        [],
        MOBILE_RAIL_PRIMARY_CAPACITY,
        options,
      ),
    ).toBe("settings");
    expect(
      selectedNavigationTab(undefined, "home", true, [], MOBILE_RAIL_PRIMARY_CAPACITY, options),
    ).toBe("settings");
  });
});
