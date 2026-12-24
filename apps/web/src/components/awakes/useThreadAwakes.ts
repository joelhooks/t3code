import { createAwakesEnvironmentCommands } from "@t3tools/client-runtime/cartridges";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { AwakesWatchRecord } from "@t3tools/contracts/awakes";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { connectionAtomRuntime } from "~/connection/runtime";
import { useEnvironmentConnected } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { classifyAwakesFailure, type AwakesFailure, type RunAwakesAction } from "./awakes.logic";

const AWAKES_REFRESH_MS = 15_000;

const awakesCommands = createAwakesEnvironmentCommands(connectionAtomRuntime);

/** One thread per mount: key the caller by thread, so a switch starts empty. */
export function useThreadAwakes({ environmentId, threadId }: ScopedThreadRef) {
  const isConnected = useEnvironmentConnected(environmentId);
  const list = useAtomCommand(awakesCommands.list, { reportFailure: false, reportDefect: false });
  const cancel = useAtomCommand(awakesCommands.cancel, { reportFailure: false });
  const complete = useAtomCommand(awakesCommands.complete, { reportFailure: false });
  const run = useAtomCommand(awakesCommands.run, { reportFailure: false });
  const [watches, setWatches] = useState<ReadonlyArray<AwakesWatchRecord>>([]);
  // Only the newest read counts: one from before a cancel would show the watch active again.
  const latestRead = useRef<symbol | null>(null);

  const refresh = async (): Promise<"ok" | AwakesFailure> => {
    const read = Symbol("awakes-read");
    latestRead.current = read;
    const result = await list({ environmentId, input: { threadId, includeCompleted: true } });
    if (result._tag === "Success") {
      if (latestRead.current === read) setWatches(result.value.watches);
      return "ok";
    }
    return isAtomCommandInterrupted(result)
      ? "failed"
      : classifyAwakesFailure(squashAtomCommandFailure(result));
  };
  const poll = useEffectEvent(refresh);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- polls the server's watches for this thread on mount, reconnect, window focus and an interval
  useEffect(() => {
    if (!isConnected) return;
    let stopped = false;
    const read = () => {
      if (stopped) return;
      void poll().then((outcome) => {
        if (outcome === "unsupported") stopped = true;
      });
    };
    read();
    window.addEventListener("focus", read);
    const timer = window.setInterval(() => {
      if (document.visibilityState === "visible") read();
    }, AWAKES_REFRESH_MS);
    return () => {
      stopped = true;
      latestRead.current = null;
      window.removeEventListener("focus", read);
      window.clearInterval(timer);
    };
  }, [isConnected]);

  const commands = {
    cancel: (watchId: string) => cancel({ environmentId, input: { watchId } }),
    drop: (watchId: string) => cancel({ environmentId, input: { watchId, wakeOnly: true } }),
    complete: (watchId: string) => complete({ environmentId, input: { watchId } }),
    run: (watchId: string) => run({ environmentId, input: { watchId } }),
  };
  const act: RunAwakesAction = async (action, watchId) => {
    const result = await commands[action](watchId);
    await refresh();
    if (result._tag === "Success") return null;
    if (isAtomCommandInterrupted(result)) return { kind: "failed", error: null };
    const error = squashAtomCommandFailure(result);
    return { kind: classifyAwakesFailure(error), error };
  };

  return { watches, act };
}
