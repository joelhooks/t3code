import { describe, expect, it } from "vite-plus/test";
import { effectiveHiddenNavigationTabs, visibleNavigationTabs } from "./navigation-tab-order";

describe("navigation tab order", () => {
  it("defaults to Threads, Inbox, and the active shared slot before Settings", () => {
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs([], "threads", "pullRequests"),
      ),
    ).toEqual(["threads", "inbox", "pullRequests"]);
    expect(
      visibleNavigationTabs(undefined, effectiveHiddenNavigationTabs([], "threads", "issues")),
    ).toEqual(["threads", "inbox", "issues"]);
  });

  it("keeps the other shared entry available when its remembered holder is hidden", () => {
    const hidden = effectiveHiddenNavigationTabs(
      ["inbox", "pullRequests"],
      "threads",
      "pullRequests",
    );
    expect(visibleNavigationTabs(undefined, hidden)).toEqual(["threads", "issues"]);
    const activeHidden = effectiveHiddenNavigationTabs(["issues"], "issues", "issues");
    expect(visibleNavigationTabs(undefined, activeHidden)).toEqual([
      "threads",
      "inbox",
      "pullRequests",
    ]);
    expect(
      visibleNavigationTabs(
        undefined,
        effectiveHiddenNavigationTabs(["issues", "pullRequests"], "threads", "issues"),
      ),
    ).toEqual(["threads", "inbox"]);
  });
});
