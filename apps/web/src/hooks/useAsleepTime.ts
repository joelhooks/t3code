import { formatUpcomingTimestamp } from "../timestampFormat";
import { useDeadlinePassed } from "./useDeadline";
import { useClientSettings } from "./useSettings";
import { useMessages } from "gt-react";

/** When a sleeping agent wakes, as this person reads times; null when awake or once that passed. */
export function useAsleepTime(asleepUntil: string | null | undefined): string | null {
  const m = useMessages();
  const timestampFormat = useClientSettings((settings) => settings.timestampFormat);
  const passed = useDeadlinePassed(asleepUntil == null ? null : Date.parse(asleepUntil));
  return asleepUntil == null || passed
    ? null
    : formatUpcomingTimestamp(asleepUntil, timestampFormat, undefined, undefined, m);
}
