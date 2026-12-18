// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { render, renderHook, screen } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("../locales/en.json", () => ({
  default: {
    greet: "Hello {{name}}",
    pods_one: "{{count}} pod",
    pods_other: "{{count}} pods",
    only: { en: "English only" },
    rich: "Read <link>the docs</link> or ask {{who}}.",
    forward: "Forwarding localhost:{{localPort}} to {{name}}:{{port}}",
    rev: "Roll back to revision {{revision}} of {{total}}",
    rolledBack: "Rolled back {{name}} to revision {{rev}}",
  },
}));

import { detectLocale, I18nProvider, t, Trans, useT } from "..";

const wrap = ({ children }: { children: ReactNode }) => <I18nProvider locale="en">{children}</I18nProvider>;

describe("i18n", () => {
  it("interpolates and formats numbers for the locale", () => {
    const { result } = renderHook(() => useT(), { wrapper: wrap });
    expect(result.current.t("greet", { name: "Ada" })).toBe("Hello Ada");
    expect(result.current.t("pods", { count: 1 })).toBe("1 pod");
    expect(result.current.t("pods", { count: 1200 })).toBe("1,200 pods");
  });

  it("leaves ports, revisions and other identifiers without digit grouping", () => {
    expect(t("forward", { localPort: 18080, name: "web", port: 8443 })).toBe("Forwarding localhost:18080 to web:8443");
    expect(t("rev", { revision: 1024, total: 2048 })).toBe("Roll back to revision 1024 of 2,048");
    expect(t("rolledBack", { name: "web", rev: 1024 })).toBe("Rolled back web to revision 1024");
    // An identifier under another name is passed as a string.
    expect(t("greet", { name: String(18080) })).toBe("Hello 18080");
  });

  it("resolves English without a provider and returns unknown keys as-is", () => {
    expect(t("only.en")).toBe("English only");
    expect(t("missing.key")).toBe("missing.key");
  });

  it("falls back to English while another locale loads", () => {
    const { result } = renderHook(() => useT(), {
      wrapper: ({ children }) => <I18nProvider locale="xx">{children}</I18nProvider>,
    });
    expect(result.current.t("only.en")).toBe("English only");
    expect(result.current.locale).toBe("en");
  });

  it("renders tags and element values with Trans", () => {
    render(
      <Trans
        k="rich"
        tags={{ link: (c) => <a href="/docs">{c}</a> }}
        values={{ who: <strong>an admin</strong> }}
      />,
    );
    expect(screen.getByRole("link").textContent).toBe("the docs");
    expect(screen.getByText("an admin").tagName).toBe("STRONG");
  });

  it("detects a supported browser language", () => {
    expect(detectLocale(["fr-CA", "en"])).toBe("fr");
    expect(detectLocale(["xx", "pt-BR"])).toBe("pt");
    expect(detectLocale(["xx"])).toBe("en");
  });
});
