const DAY_NUMBERS = [
  "from",
  "until",
  "mixedBuilds",
  "cpuSeconds",
  "gpuSeconds",
  "foregroundSeconds",
  "backgroundSeconds",
  "backgroundAudioSeconds",
  "cellularDownMB",
  "cellularUpMB",
  "wifiDownMB",
  "wifiUpMB",
  "luminance",
  "peakMemoryMB",
  "suspendedMemoryMB",
  "diskWritesMB",
];
const PROBLEM_NUMBERS = [
  "from",
  "until",
  "mixedBuilds",
  "hangs",
  "longestHangSeconds",
  "cpuExceptions",
  "diskWriteExceptions",
  "slowLaunches",
];
const EXITS = [
  "normal",
  "memoryLimit",
  "memoryPressure",
  "cpuLimit",
  "watchdog",
  "backgroundTime",
  "lockedFile",
  "abnormal",
  "badAccess",
  "illegalInstruction",
];

type Values = Readonly<Record<string, unknown>>;
const asValues = (value: unknown): Values =>
  typeof value === "object" && value !== null ? (value as Values) : {};

function numbers(values: unknown, names: ReadonlyArray<string>): Record<string, number> {
  const source = asValues(values);
  return Object.fromEntries(
    names.flatMap((name) => {
      const value = source[name];
      return typeof value === "number" && Number.isFinite(value) ? [[name, value]] : [];
    }),
  );
}

/** iOS writes a namespace and a code, and then prose that can hold a path. */
function terminationReason(reason: unknown): { readonly reason?: string } {
  const match =
    typeof reason === "string"
      ? /^Namespace ([A-Z_]{1,32}), Code (0x[0-9a-f]{1,16}|\d{1,12})\b/i.exec(reason)
      : null;
  return match ? { reason: `${match[1]} ${match[2]}` } : {};
}

const buildOf = (value: unknown): { readonly build?: string } =>
  typeof value === "string" && /^[0-9.]{1,20}$/.test(value) ? { build: value } : {};

/** What of a MetricKit report leaves the phone: the numbers and words listed here, or nothing. */
export function phoneReport(report: unknown) {
  const values = asValues(report);
  const build = buildOf(values.build);
  if (values.kind === "day") {
    return {
      event: "day" as const,
      ...build,
      ...numbers(values, DAY_NUMBERS),
      ...(values.exitsOnScreen ? { exitsOnScreen: numbers(values.exitsOnScreen, EXITS) } : {}),
      ...(values.exitsInBackground
        ? { exitsInBackground: numbers(values.exitsInBackground, EXITS) }
        : {}),
    };
  }
  if (values.kind !== "problems") return null;
  const crashes = Array.isArray(values.crashes) ? values.crashes.slice(0, 20) : [];
  return {
    event: "problems" as const,
    ...build,
    ...numbers(values, PROBLEM_NUMBERS),
    crashes: crashes.map((crash) => ({
      ...buildOf(asValues(crash).build),
      ...numbers(crash, ["exceptionType", "signal"]),
      ...terminationReason(asValues(crash).reason),
    })),
  };
}
