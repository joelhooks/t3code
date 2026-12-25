import { countConnection, type ConnectionCause } from "../state/receivedCounts.ts";

interface Noticed {
  readonly _tag: string;
  readonly reason?: string;
  readonly network?: string;
}

function causeOf({ _tag, reason, network }: Noticed): ConnectionCause | null {
  switch (_tag) {
    case "Wakeup":
      if (reason === "network-changed") return "network";
      return reason?.startsWith("application-active") ? "return" : null;
    case "NetworkChanged":
      return network === "offline" ? "network" : null;
    case "RequestUnanswered":
      return "silent";
    case "DisconnectRequested":
    case "RetryRequested":
      return "other";
    default:
      return null;
  }
}

/** Follows one server's connection, to count each new one by what made it necessary. */
export function makeConnectionCause(environmentId: string) {
  // A connection that ends while nothing is being checked was closed from outside.
  let cause: ConnectionCause = "start";
  const because = (next: ConnectionCause) => {
    if (cause === "closed" || (cause !== "start" && next === "return")) cause = next;
  };
  return {
    because,
    noticed(signal: Noticed) {
      const next = causeOf(signal);
      if (next !== null) because(next);
    },
    /** The live connection answered, so what was noticed did not end it. */
    answered() {
      cause = "closed";
    },
    connected() {
      countConnection(environmentId, cause);
      cause = "closed";
    },
  };
}
