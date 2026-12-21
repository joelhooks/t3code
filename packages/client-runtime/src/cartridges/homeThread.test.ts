import { EnvironmentId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import {
  homeThreadIds,
  matchesAnchoredThread,
  resolveEffectiveHomeThreadId,
} from "./homeThread.ts";

describe("Home thread", () => {
  it("inherits only when the user has not explicitly removed the dock", () => {
    expect(resolveEffectiveHomeThreadId(undefined, undefined)).toBeNull();
    expect(resolveEffectiveHomeThreadId(undefined, "  default ")).toBe("default");
    expect(resolveEffectiveHomeThreadId(" ", "default")).toBe("default");
    expect(resolveEffectiveHomeThreadId(" chosen ", "default")).toBe("chosen");
    expect(resolveEffectiveHomeThreadId(null, "default")).toBeNull();
    expect(homeThreadIds(null)).toBeNull();
  });

  it("matches bare ids across environments and scopes user choices to one environment", () => {
    const thread = { id: "task:1", environmentId: EnvironmentId.make("local") };
    const other = { ...thread, environmentId: EnvironmentId.make("remote") };
    const scoped = new Set(["local:task:1"]);
    expect(matchesAnchoredThread(thread, scoped)).toBe(true);
    expect(matchesAnchoredThread(other, scoped)).toBe(false);
    expect(matchesAnchoredThread(other, new Set([thread.id]))).toBe(true);
  });
});
