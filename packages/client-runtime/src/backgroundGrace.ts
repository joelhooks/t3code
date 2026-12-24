// oxlint-disable effecttsgo/global-timers -- Runs in the phone's app lifecycle, outside an Effect runtime.

/**
 * iOS closes the connection when it freezes the app after this, so most returns need a new one. That
 * still seems to cost less than waiting: over 27 measured and 891 estimated absences of one phone, 5
 * seconds beat 10, 15 and 30, with a reconnect counted as anything from 5 to 20 seconds of radio.
 */
const IDLE_MS = 5_000;
/** Work often starts more work, such as a dictation that sends its message. */
const SETTLE_MS = 500;

/**
 * Decides when an app that left the screen may be suspended. The platform keeps it running from
 * `entered` until `end`, or until its own limit.
 */
export function createBackgroundGrace(options: {
  readonly isBusy: () => boolean;
  /** Writes out what is only in memory. Runs before `end`, because nothing is sure to run after. */
  readonly save: () => Promise<unknown>;
  readonly end: () => void;
}) {
  // A new object for each time away, so a save that outlasts one cannot end the next.
  let away: { idle: boolean } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const letGo = async (visit: NonNullable<typeof away>) => {
    if (away !== visit || options.isBusy()) return;
    await options.save().catch(() => {});
    if (away !== visit || options.isBusy()) return;
    away = null;
    options.end();
  };

  const waitThenLetGo = (visit: NonNullable<typeof away>, delay: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      visit.idle = true;
      void letGo(visit);
    }, delay);
  };

  return {
    entered() {
      if (away) return;
      away = { idle: false };
      waitThenLetGo(away, IDLE_MS);
    },
    returned() {
      away = null;
      clearTimeout(timer);
    },
    /** Call when work may have started or ended. */
    workChanged() {
      if (away?.idle && !options.isBusy()) waitThenLetGo(away, SETTLE_MS);
    },
  };
}
