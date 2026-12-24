import type { AwakesArmInput, AwakesWatchRecord } from "@t3tools/contracts/awakes";

const UNITS = [
  ["day", 86_400],
  ["hour", 3_600],
  ["minute", 60],
] as const;

const counted = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;

/** At most two units, which is enough to notice a wrong one. Days count from two on. */
const inWords = (ms: number): string => {
  const seconds = ms / 1_000;
  const units = seconds < 2 * 86_400 ? UNITS.slice(1) : UNITS;
  const first = units.findIndex(([, size]) => seconds >= size);
  if (first === -1) return counted(seconds, "second");
  const [name, size] = units[first]!;
  const [nextName, nextSize] = units[first + 1] ?? (["second", 1] as const);
  const rest = Math.floor((seconds % size) / nextSize);
  const whole = counted(Math.floor(seconds / size), name);
  return rest === 0 ? whole : `${whole} ${counted(rest, nextName)}`;
};

const checks = (input: AwakesArmInput, { intervalMs }: AwakesWatchRecord): string => {
  if (input.action === "machine") {
    const sensors = Object.entries(input.definition.sensors).map(
      ([name, { intervalSeconds }]) => `${name} every ${inWords(intervalSeconds * 1_000)}`,
    );
    return `Checks ${sensors.join(", ") || "nothing"}.`;
  }
  const isPlain = input.action === "repeat" && input.condition === undefined;
  return `${isPlain ? "Repeats" : "Checks"} every ${inWords(intervalMs)}.`;
};

/** What a new watch's times come to, so that an agent notices one it gave in the wrong unit. */
export const armedTimes = (input: AwakesArmInput, watch: AwakesWatchRecord): string => {
  const ends =
    watch.expiresAt == null
      ? "No deadline."
      : `Ends in ${inWords(Date.parse(watch.expiresAt) - Date.parse(watch.createdAt))}.`;
  return `${checks(input, watch)} ${ends}`;
};
