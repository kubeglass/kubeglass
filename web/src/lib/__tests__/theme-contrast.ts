// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/*
 * The theme's colors as tests measure them: the custom properties of
 * tokens.css and base.css, in the light and dark themes, with the OS's
 * higher contrast (base.css) and Settings › Higher contrast, alone and
 * together, the WCAG 2 contrast of two colors, and a render's badges
 * measured with them.
 */
import baseCss from "@/base.css?raw";
import componentsCss from "@/components.css?raw";
import indexCss from "@/index.css?raw";
import tokensCss from "@/tokens.css?raw";

export type Vars = Record<string, string>;
export type Rgba = [number, number, number, number];

const withoutComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");
const tokens = withoutComments(tokensCss);
const base = withoutComments(baseCss);

/** The custom properties of the first rule with selector at or after from. */
function rule(css: string, selector: string, from = 0): Vars {
  const at = css.indexOf(`${selector} {`, from);
  if (at < 0) throw new Error(`no rule ${selector}`);
  const open = css.indexOf("{", at);
  const body = css.slice(open + 1, css.indexOf("}", open));
  return Object.fromEntries([...body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)].map((m) => [m[1]!, m[2]!.trim()]));
}

export const light = rule(tokens, ":root");
const dark = rule(tokens, ".dark");
const aaa = rule(tokens, '[data-contrast="aaa"]');
const aaaDark = rule(tokens, '.dark[data-contrast="aaa"]');
const more = base.indexOf("@media (prefers-contrast: more)");
const moreLight = rule(base, ":root", more);
const moreDark = rule(base, ".dark", more);

/*
 * The rules in the order the cascade applies them: all are in @layer base,
 * so a later rule beats an earlier one of the same specificity. base.css
 * comes after tokens.css, so the OS's higher contrast (:root, .dark) beats
 * [data-contrast="aaa"] (both 0,1,0); .dark[data-contrast="aaa"] (0,2,0)
 * beats them all.
 */
export const THEMES: Record<string, Vars[]> = {
  light: [light],
  dark: [light, dark],
  "light, OS higher contrast": [light, moreLight],
  "dark, OS higher contrast": [light, dark, moreLight, moreDark],
  "light, Higher contrast": [light, aaa],
  "dark, Higher contrast": [light, dark, aaa, aaaDark],
  "light, both": [light, aaa, moreLight],
  "dark, both": [light, dark, aaa, moreLight, moreDark, aaaDark],
};

/** A theme's custom properties, its rules merged in cascade order. */
export const themeVars = (layers: Vars[]): Vars => Object.assign({}, ...layers) as Vars;

/** A custom property's color, following var() references, with its alpha times alpha. */
export function color(vars: Vars, name: string, alpha = 1): Rgba {
  let value = vars[name];
  for (let i = 0; value?.startsWith("var(") && i < 10; i++) value = vars[value.slice(4, -1).trim()];
  if (!value) throw new Error(`no ${name}`);
  const hex = /^#([0-9a-f]{6})$/i.exec(value);
  if (hex) return [0, 2, 4].map((i) => parseInt(hex[1]!.slice(i, i + 2), 16)).concat(alpha) as Rgba;
  const rgba = /^rgba\(([^)]+)\)$/.exec(value);
  if (!rgba) throw new Error(`${name} is ${value}`);
  const [r, g, b, a] = rgba[1]!.split(",").map(Number) as Rgba;
  return [r, g, b, a * alpha];
}

/** top drawn over under. */
export const over = (top: Rgba, under: Rgba): Rgba => [0, 1, 2].map((i) => top[i]! * top[3] + under[i]! * (1 - top[3])).concat(1) as Rgba;

/** WCAG 2 contrast of two opaque colors. */
export function contrast(a: Rgba, b: Rgba): number {
  const luminance = (c: Rgba) => {
    const [r, g, bl] = c.slice(0, 3).map((v) => {
      const s = v / 255;
      return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
    }) as [number, number, number];
    return 0.2126 * r + 0.7152 * g + 0.0722 * bl;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Tailwind's color utilities (index.css @theme): "chart-4-muted" is --chart-4-muted. */
const UTILITY_TOKENS: Record<string, string> = Object.fromEntries(
  [...withoutComments(indexCss).matchAll(/--color-([\w-]+):\s*var\((--[\w-]+)\)/g)].map((m) => [m[1]!, m[2]!]),
);

/** components.css classes that set a background by themselves, such as kg-card. */
const CLASS_BACKGROUNDS: Record<string, string> = Object.fromEntries(
  [...withoutComments(componentsCss).matchAll(/([^{}]+)\{([^{}]*)\}/g)].flatMap((m) => {
    const token = /background-color:\s*var\((--[\w-]+)\)/.exec(m[2]!)?.[1];
    if (!token) return [];
    return m[1]!.split(",").map((sel) => /^\s*\.([\w-]+)\s*$/.exec(sel)?.[1]).filter((c): c is string => !!c).map((c) => [c, token]);
  }),
);

/** The color a class such as bg-chart-4-muted, bg-surface-inset/50 or text-content-secondary paints with, if any. */
function paintOf(element: Element, prefix: "bg" | "text"): { token: string; alpha: number } | undefined {
  for (const cls of element.classList) {
    const own = prefix === "bg" ? CLASS_BACKGROUNDS[cls] : undefined;
    if (own) return { token: own, alpha: 1 };
    if (!cls.startsWith(`${prefix}-`)) continue;
    const [name, percent] = cls.slice(prefix.length + 1).split("/");
    const token = UTILITY_TOKENS[name!];
    if (token) return { token, alpha: percent ? Number(percent) / 100 : 1 };
  }
  return undefined;
}

/**
 * Every element under root that paints both its background and its text (a
 * badge), measured in every theme on what is under it: the backgrounds of
 * its ancestors in the render, over the page (--surface-secondary). The ones
 * under min, as "theme: text (text token on background token): ratio".
 */
export function lowContrastBadges(root: Element, { min = 4.5 } = {}): string[] {
  const low: string[] = [];
  const name = (p: { token: string; alpha: number }) => (p.alpha < 1 ? `${p.token}/${p.alpha * 100}` : p.token);
  for (const el of root.querySelectorAll("*")) {
    if (el instanceof SVGElement) continue;
    const bg = paintOf(el, "bg");
    const fg = paintOf(el, "text");
    if (!bg || !fg) continue;
    const below: Array<{ token: string; alpha: number }> = [];
    for (let up = el.parentElement; up; up = up.parentElement) {
      const paint = paintOf(up, "bg");
      if (paint) below.unshift(paint);
    }
    for (const [theme, layers] of Object.entries(THEMES)) {
      const vars = themeVars(layers);
      const under = [...below, bg].reduce((acc, p) => over(color(vars, p.token, p.alpha), acc), color(vars, "--surface-secondary"));
      const ratio = contrast(over(color(vars, fg.token, fg.alpha), under), under);
      if (ratio < min) low.push(`${theme}: ${el.textContent?.trim()} (${name(fg)} on ${[...below, bg].map(name).join(" > ")}): ${ratio.toFixed(2)}`);
    }
  }
  return low;
}
