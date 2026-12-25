import { describe, expect, it } from "vite-plus/test";
import {
  MOBILE_RAIL_PRIMARY_CAPACITY,
  availableNavigationTabOrder,
  isUnhideableNavigationTab,
  moveNavigationTab,
  navigationCustomizationAvailable,
  overflowNavigationTabs,
  resolveHiddenNavigationTabs,
  resolveNavigationTabOrder,
  resolveSelectedNavigationTab,
  selectedNavigationTab,
  tabBarNames,
  toggleNavigationTabVisibility,
  visibleNavigationTabs,
} from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("speaks the urgent count without rebuilding the bar when it changes", () => {
    const tabs = ["home", "inbox", "settings"] as const;
    const names = { home: "Home", inbox: "Inbox", settings: "Settings" };
    const three = tabBarNames(tabs, names, "3 urgent");
    expect(three.labels).toEqual({ ...names, inbox: "Inbox, 3 urgent" });
    expect(tabBarNames(tabs, names, null).labels).toEqual(names);
    expect(tabBarNames(tabs, names, "4 urgent").key).toBe(three.key);
    expect(tabBarNames(tabs, names, null).key).toBe(three.key);
    expect(tabBarNames(tabs, { ...names, home: "Rat" }, "3 urgent").key).not.toBe(three.key);
  });

  it("defaults to 3 primary slots + overflow with Home and Inbox configured", () => {
    const options = { homeConfigured: true, inboxAvailable: true };
    expect(resolveNavigationTabOrder(undefined, options)).toEqual([
      "home",
      "inbox",
      "threads",
      "pullRequests",
      "usage",
      "issues",
    ]);
    expect(visibleNavigationTabs(undefined, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "home",
      "inbox",
      "threads",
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
    const options = { homeConfigured: false, inboxAvailable: true };
    expect(resolveNavigationTabOrder(undefined, options)).toEqual([
      "inbox",
      "threads",
      "pullRequests",
      "usage",
      "issues",
    ]);
    expect(visibleNavigationTabs(undefined, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "inbox",
      "threads",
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

  it("omits Inbox cleanly when no environment offers a decision inbox", () => {
    const withHome = { homeConfigured: true, inboxAvailable: false };
    expect(resolveNavigationTabOrder(undefined, withHome)).toEqual([
      "home",
      "threads",
      "pullRequests",
      "usage",
      "issues",
    ]);
    expect(visibleNavigationTabs(undefined, [], MOBILE_RAIL_PRIMARY_CAPACITY, withHome)).toEqual([
      "home",
      "threads",
      "pullRequests",
    ]);
    expect(overflowNavigationTabs(undefined, [], MOBILE_RAIL_PRIMARY_CAPACITY, withHome)).toEqual([
      "usage",
      "issues",
    ]);

    const withoutHome = { homeConfigured: false, inboxAvailable: false };
    expect(resolveNavigationTabOrder(undefined, withoutHome)).toEqual([
      "threads",
      "pullRequests",
      "usage",
      "issues",
    ]);
    expect(visibleNavigationTabs(undefined, [], MOBILE_RAIL_PRIMARY_CAPACITY, withoutHome)).toEqual(
      ["threads", "pullRequests", "usage"],
    );
    expect(
      overflowNavigationTabs(undefined, [], MOBILE_RAIL_PRIMARY_CAPACITY, withoutHome),
    ).toEqual(["issues"]);
    expect(navigationCustomizationAvailable(availableNavigationTabOrder(withoutHome).length)).toBe(
      true,
    );
  });

  it("falls back from Inbox to Threads when Inbox becomes unavailable", () => {
    expect(
      resolveSelectedNavigationTab(undefined, [], "inbox", {
        homeConfigured: true,
        inboxAvailable: false,
      }),
    ).toBe("threads");
    expect(
      resolveSelectedNavigationTab(undefined, [], "inbox", {
        homeConfigured: false,
        inboxAvailable: false,
      }),
    ).toBe("threads");
    expect(
      resolveSelectedNavigationTab(undefined, [], "inbox", {
        homeConfigured: true,
        inboxAvailable: true,
      }),
    ).toBe("inbox");
  });

  it("migrates older saved preferences while keeping Home and Inbox inside primary slots 0..2", () => {
    const legacy = ["threads", "pullRequests", "inbox", "issues"];
    expect(
      resolveNavigationTabOrder(legacy, { homeConfigured: true, inboxAvailable: true }),
    ).toEqual(["threads", "inbox", "home", "pullRequests", "issues", "usage"]);
    expect(
      resolveNavigationTabOrder(legacy, { homeConfigured: false, inboxAvailable: true }),
    ).toEqual(["threads", "pullRequests", "inbox", "issues", "usage"]);
    expect(
      resolveNavigationTabOrder(legacy, { homeConfigured: true, inboxAvailable: false }),
    ).toEqual(["threads", "pullRequests", "home", "issues", "usage"]);
  });

  it("keeps Home and Inbox inside primary slots 0..2 even when reordering pushes other tabs into overflow", () => {
    const options = { homeConfigured: true, inboxAvailable: true };
    let order = moveNavigationTab(undefined, "pullRequests", 0, options);
    order = moveNavigationTab(order, "usage", 1, options);
    expect(visibleNavigationTabs(order, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "pullRequests",
      "home",
      "inbox",
    ]);
    expect(overflowNavigationTabs(order, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "usage",
      "threads",
      "issues",
    ]);
    // Attempting to place Home and Inbox past slot 3 keeps both inside slots 0..2.
    const adversarial = ["pullRequests", "usage", "issues", "threads", "home", "inbox"];
    expect(visibleNavigationTabs(adversarial, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "pullRequests",
      "home",
      "inbox",
    ]);
    expect(overflowNavigationTabs(adversarial, [], MOBILE_RAIL_PRIMARY_CAPACITY, options)).toEqual([
      "usage",
      "issues",
      "threads",
    ]);
  });

  it("keeps Home and Inbox unhideable while toggling visibility on other tabs", () => {
    const options = { homeConfigured: true, inboxAvailable: true };
    expect(isUnhideableNavigationTab("home")).toBe(true);
    expect(isUnhideableNavigationTab("inbox")).toBe(true);
    expect(isUnhideableNavigationTab("threads")).toBe(false);

    // Home and Inbox cannot be toggled hidden or retained in saved hiddenNavigationTabs.
    expect(toggleNavigationTabVisibility([], "home", options)).toEqual([]);
    expect(toggleNavigationTabVisibility([], "inbox", options)).toEqual([]);
    expect(resolveHiddenNavigationTabs(["home", "inbox", "usage"], options)).toEqual(["usage"]);

    const hiddenThreads = toggleNavigationTabVisibility([], "threads", options);
    expect(hiddenThreads).toEqual(["threads"]);
    expect(
      visibleNavigationTabs(undefined, hiddenThreads, MOBILE_RAIL_PRIMARY_CAPACITY, options),
    ).toEqual(["home", "inbox", "pullRequests"]);
    expect(
      overflowNavigationTabs(undefined, hiddenThreads, MOBILE_RAIL_PRIMARY_CAPACITY, options),
    ).toEqual(["usage", "issues"]);

    // Attempting to hide the last remaining enabled destination when neither Home nor Inbox is active is rejected.
    const noPinned = { homeConfigured: false, inboxAvailable: false };
    const almostAllHidden = ["pullRequests", "usage", "issues"] as const;
    expect(toggleNavigationTabVisibility(almostAllHidden, "threads", noPinned)).toEqual(
      almostAllHidden,
    );
    // Showing a hidden tab still works.
    expect(toggleNavigationTabVisibility(almostAllHidden, "usage", noPinned)).toEqual([
      "pullRequests",
      "issues",
    ]);
  });

  it("highlights Home when visible and Settings when an overflow tab is selected", () => {
    const options = { homeConfigured: true, inboxAvailable: true };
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
    ).toBe("home");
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
