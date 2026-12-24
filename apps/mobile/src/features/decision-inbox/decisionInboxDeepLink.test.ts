import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it, vi } from "vite-plus/test";

import { takeInboxDeepLink } from "./decisionInboxDeepLink";

describe("takeInboxDeepLink", () => {
  it("stages /inbox/:environmentId/:itemId and strips transient params from Home", () => {
    const onTarget = vi.fn();
    const next = takeInboxDeepLink(
      {
        routes: [
          {
            name: "Home",
            params: { environmentId: "env-1", itemId: "dec-42" },
          },
        ],
      },
      onTarget,
    );

    expect(onTarget).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-1"),
      itemId: "dec-42",
    });
    expect(next).toEqual({
      routes: [{ name: "Home" }],
    });
  });

  it("stages /inbox/:environmentId without an itemId", () => {
    const onTarget = vi.fn();
    const next = takeInboxDeepLink(
      {
        routes: [
          {
            name: "Home",
            params: { environmentId: "env-2" },
          },
        ],
      },
      onTarget,
    );

    expect(onTarget).toHaveBeenCalledExactlyOnceWith({
      environmentId: EnvironmentId.make("env-2"),
      itemId: null,
    });
    expect(next).toEqual({
      routes: [{ name: "Home" }],
    });
  });

  it("leaves plain Home and non-Home states untouched", () => {
    const onTarget = vi.fn();
    const plainHome = { routes: [{ name: "Home" }] };
    expect(takeInboxDeepLink(plainHome, onTarget)).toBe(plainHome);
    const thread = {
      routes: [{ name: "Thread", params: { environmentId: "env-1", threadId: "t-1" } }],
    };
    expect(takeInboxDeepLink(thread, onTarget)).toBe(thread);
    expect(onTarget).not.toHaveBeenCalled();
  });
});
