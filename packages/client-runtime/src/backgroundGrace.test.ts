import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import { createBackgroundGrace } from "./backgroundGrace.ts";

function setup() {
  const work = new Set<string>();
  const end = vi.fn();
  const save = vi.fn(async () => {});
  const grace = createBackgroundGrace({ isBusy: () => work.size > 0, save, end });
  const begin = (reason: string) => {
    work.add(reason);
    grace.workChanged();
  };
  const finish = (reason: string) => {
    work.delete(reason);
    grace.workChanged();
  };
  return { grace, end, save, begin, finish };
}

describe("how long the app keeps running after it leaves the screen", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("lets go after thirty seconds with nothing in flight, once everything is saved", async () => {
    const { grace, end, save } = setup();
    let saved = () => {};
    save.mockImplementation(() => new Promise<void>((resolve) => (saved = resolve)));
    grace.entered();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(end).not.toHaveBeenCalled();
    saved();
    await vi.advanceTimersByTimeAsync(0);
    expect(end).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("keeps running for work, and lets go as soon as the last of it is done", async () => {
    const { grace, end, begin, finish } = setup();
    begin("dictation");
    grace.entered();
    await vi.advanceTimersByTimeAsync(10_000);
    begin("message");
    finish("dictation");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(end).not.toHaveBeenCalled();
    finish("message");
    await vi.advanceTimersByTimeAsync(500);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("waits for work that follows from work, such as the send after a dictation", async () => {
    const { grace, end, save, begin, finish } = setup();
    begin("dictation");
    grace.entered();
    await vi.advanceTimersByTimeAsync(31_000);
    finish("dictation");
    await vi.advanceTimersByTimeAsync(100);
    begin("message");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(end).not.toHaveBeenCalled();

    // Work that starts while the app is saving also counts.
    save.mockImplementationOnce(async () => begin("upload"));
    finish("message");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(end).not.toHaveBeenCalled();
    finish("upload");
    await vi.advanceTimersByTimeAsync(500);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("does not let go early when work ends within the thirty seconds", async () => {
    const { grace, end, begin, finish } = setup();
    begin("message");
    grace.entered();
    await vi.advanceTimersByTimeAsync(1_000);
    finish("message");
    await vi.advanceTimersByTimeAsync(28_999);
    expect(end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("does nothing once the person is back, also when it was already saving", async () => {
    const { grace, end, save } = setup();
    grace.entered();
    await vi.advanceTimersByTimeAsync(29_000);
    grace.returned();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(save).not.toHaveBeenCalled();

    let saved = () => {};
    save.mockImplementationOnce(() => new Promise<void>((resolve) => (saved = resolve)));
    grace.entered();
    await vi.advanceTimersByTimeAsync(30_000);
    grace.returned();
    grace.entered();
    saved();
    await vi.advanceTimersByTimeAsync(29_999);
    expect(end).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(end).toHaveBeenCalledTimes(1);
  });

  it("lets go when saving fails", async () => {
    const { grace, end, save } = setup();
    save.mockRejectedValue(new Error("disk full"));
    grace.entered();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(end).toHaveBeenCalledTimes(1);
  });
});
