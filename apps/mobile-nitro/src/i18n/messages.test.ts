import {
  buildPendingUserInputAnswers,
  pendingUserInputSubmitAction,
  type PendingUserInputDraftAnswer,
} from "@t3tools/client-runtime/state/pending-user-input";
import {
  buildThreadFeed,
  workEntryRowLabel,
  workEntrySpokenLabel,
} from "@t3tools/client-runtime/work-log/thread-feed";
import { ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import { msg, part, plural, select } from "gt-i18n";
import { afterEach, describe, expect, it } from "@effect/vitest";

import "../platform/intlPolyfills.ts";
import { applyLanguage, currentFormattingLocale, m, SUPPORTED_LOCALES } from "./messages.ts";

describe("mobile-nitro i18n (GT v12)", () => {
  afterEach(async () => {
    await applyLanguage("en", []);
  });

  it("distinguishes skipping a question from submitting an answer in the mobile catalog", async () => {
    await applyLanguage("de", []);
    const question = { id: "color", options: [{ label: "Blue" }], required: false };
    const button = (color: PendingUserInputDraftAnswer, dismissible = false) => {
      const action = pendingUserInputSubmitAction(
        buildPendingUserInputAnswers([question], { color }),
        { dismissible },
      );
      return { label: m(action.label), tone: action.tone, disabled: action.disabled };
    };
    expect(button({})).toEqual({ label: "Überspringen", tone: "secondary", disabled: false });
    expect(button({}, true)).toEqual({
      label: "Antwort senden",
      tone: "secondary",
      disabled: true,
    });
    expect(m(msg("Dismiss without answering"))).toBe("Ohne Antwort schließen");
    expect(button({ selectedOptionValues: ["Blue"] })).toEqual({
      label: "Antwort senden",
      tone: "primary",
      disabled: false,
    });
    expect(button({ attachmentsBlocked: true }).disabled).toBe(true);
  });

  it("renders plain strings, variables, plurals, and selects in English by default", () => {
    expect(m(msg("Cancel"))).toBe("Cancel");
    expect(m(msg`Stop ${{ position: 2 }}`)).toBe("Stop 2");
    expect(
      m(
        msg`${plural({ count: 1 }, { one: part`${{ count: 1 }} item`, other: part`${{ count: 1 }} items` })}`,
      ),
    ).toBe("1 item");
    expect(
      m(
        msg`${plural({ count: 3 }, { one: part`${{ count: 3 }} item`, other: part`${{ count: 3 }} items` })}`,
      ),
    ).toBe("3 items");
    expect(
      m(
        msg`Open ${select({ term: "mr" as "mr" | "cr" | "pr" }, { mr: "merge request", cr: "change request", other: "pull request" })}`,
      ),
    ).toBe("Open merge request");
  });

  it("switches to a non-English catalog and resolves both plain and templated messages", async () => {
    await applyLanguage("system", ["de-AT"]);
    expect(currentFormattingLocale()).toBe("de-AT");
    expect(m(msg("Cancel"))).toBe("Abbrechen");
    await applyLanguage("system", ["de-CH"]);
    expect(currentFormattingLocale()).toBe("de-CH");
    expect(m(msg("Cancel"))).toBe("Abbrechen");
    expect(m(msg`#${{ number: 42 }} changes`)).not.toBe("#42 changes");
    await applyLanguage("en", []);
    expect(m(msg("Cancel"))).toBe("Cancel");
  });

  it.each(SUPPORTED_LOCALES)(
    "shows, speaks and copies the whole notice of a provider switch once its row is open, in %s",
    async (locale) => {
      await applyLanguage(locale, []);
      const threadId = ThreadId.make("thread");
      const id = TurnItemId.make("notice");
      const at = DateTime.makeUnsafe("2026-08-29T00:00:00.000Z");
      const names = [
        "Protokolle des Containers acme-web seit Mitternacht lesen",
        "Auslieferung von acme-web nach eu-west-2 beobachten",
        "Nächtliche Sicherung der Kundendatenbank von acme-web prüfen, danach aufräumen",
      ];
      const item = {
        id,
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        status: "completed" as const,
        title: null,
        startedAt: at,
        completedAt: at,
        updatedAt: at,
        type: "system_notice" as const,
        message: "The server's English",
        stoppedWork: { from: "Codex", to: "Claude", names },
      };
      const [activity] = buildThreadFeed(
        [{ position: 0, visibility: "local", sourceThreadId: threadId, sourceItemId: id, item }],
        { resolve: m, locale },
      ).flatMap((entry) => (entry.type === "activity-group" ? entry.activities : []));
      const open = workEntryRowLabel(activity!.workEntry, true, m);
      const text = m(
        msg`Stopped: ${{ names: names.join(", ") }}. This thread moved from ${{ from: "Codex" }} to ${{ to: "Claude" }}.`,
      );
      expect(open).toBe(text);
      expect(workEntrySpokenLabel(activity!.workEntry, true, m)).toBe(text);
      expect(open.length).toBeGreaterThan(210);
      expect(activity!.getCopyText()).toBe(text);
      expect(workEntryRowLabel(activity!.workEntry, false, m).length).toBeLessThanOrEqual(203);
    },
  );

  it("shows a settings page with no environment connected in Polish", async () => {
    await applyLanguage("pl", []);
    expect(m(msg("Connect an environment to change its settings."))).not.toBe(
      "Connect an environment to change its settings.",
    );
  });

  it.each(["de", "fr", "ja", "ko", "pl", "pt-BR", "ru", "sv", "zh"])(
    "shows an empty license search in %s",
    async (language) => {
      await applyLanguage(language, []);
      expect(m(msg("No licenses match that search."))).not.toBe("No licenses match that search.");
    },
  );

  it("keeps cached plural answers apart for rules that differ", () => {
    const ask = (rules: Intl.PluralRules) => [1, 2].map((count) => rules.select(count));
    expect(ask(new Intl.PluralRules("en"))).toEqual(["one", "other"]);
    expect(ask(new Intl.PluralRules("en", { type: "ordinal" }))).toEqual(["one", "two"]);
    expect(ask(new Intl.PluralRules("ru"))).toEqual(["one", "few"]);
    expect(new Intl.PluralRules("en", { minimumFractionDigits: 1 }).select(1)).toBe("other");
  });
});
