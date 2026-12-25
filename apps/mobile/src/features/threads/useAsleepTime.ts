import { useDeadlinePassed } from "../../lib/clock";
import { useMessageTimeFormatter } from "./useMessageTimeFormatter";

/** When a sleeping agent wakes, as this phone shows times; null when awake or once that passed. */
export function useAsleepTime(asleepUntil: string | null | undefined): string | null {
  const formatMessageTime = useMessageTimeFormatter();
  const passed = useDeadlinePassed(asleepUntil == null ? null : Date.parse(asleepUntil));
  return asleepUntil == null || passed ? null : formatMessageTime(asleepUntil);
}
