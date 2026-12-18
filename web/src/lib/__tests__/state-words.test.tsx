// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";

import { I18nProvider, t } from "@/i18n";

import { englishStateWords } from "../state-words";

/** Renders in the language, so t() and englishStateWords read it. */
async function inLanguage(locale: string) {
  function Probe() {
    return <span>{t("podProblem.short.CrashLoop")}</span>;
  }
  render(<I18nProvider locale={locale}><Probe /></I18nProvider>);
  if (locale === "de") await waitFor(() => expect(screen.getByText("Absturzschleife")).toBeInTheDocument());
}

afterEach(async () => {
  await inLanguage("en");
});

// The rows show a state in the user's language, and the server's search knows
// the English words: "Absturzschleife" found nothing in German.
describe("englishStateWords", () => {
  it("puts the English words for a state typed in the UI's language", async () => {
    await inLanguage("de");
    expect(englishStateWords("Absturzschleife")).toBe("crash-looping");
    expect(englishStateWords("absturz")).toBe("crash-looping");
    // A name before it stays.
    expect(englishStateWords("web Absturzschleife")).toBe("web crash-looping");
    expect(englishStateWords("Init-Container schlägt fehl")).toBe("init container failing");
    expect(englishStateWords("auf null skaliert")).toBe("scaled to zero");
    // Words that start several states' words with other English ones: none.
    expect(englishStateWords("kann")).toBeUndefined();
    expect(englishStateWords("web")).toBeUndefined();
    expect(englishStateWords("ab")).toBeUndefined();
  });

  it("has nothing to add in English, whose words the server knows", async () => {
    await inLanguage("en");
    expect(englishStateWords("crash-looping")).toBeUndefined();
  });
});
