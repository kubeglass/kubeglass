// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

// Global test setup - browser API stubs for jsdom + custom matchers.

import "@testing-library/jest-dom/vitest";

import { configure } from "@testing-library/react";
import { expect } from "vitest";
import * as matchers from "vitest-axe/matchers";

expect.extend(matchers);

// findBy and waitFor give up after 1 s by default, which a busy machine (the
// full check runs Go tests and builds beside vitest) can overrun. A wait that
// is met returns as soon as it is, so passing tests take no longer.
configure({ asyncUtilTimeout: 5000 });

// matchMedia - jsdom doesn't implement it
Object.defineProperty(window, "matchMedia", {
  writable: true,
  value: (query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: () => {},      // deprecated - kept for legacy callers
    removeListener: () => {},   // deprecated - kept for legacy callers
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }),
});

// ResizeObserver - xterm FitAddon and virtualized tables need this
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
globalThis.ResizeObserver = ResizeObserverStub;

// IntersectionObserver
class IntersectionObserverStub {
  readonly root = null;
  readonly rootMargin = "0px";
  readonly thresholds: readonly number[] = [0];
  observe() {}
  unobserve() {}
  disconnect() {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}
globalThis.IntersectionObserver = IntersectionObserverStub as unknown as typeof IntersectionObserver;

// Scroll methods - not in jsdom
Element.prototype.scrollTo = () => {};
Element.prototype.scrollIntoView = () => {};

// URL blob stubs
if (typeof URL.createObjectURL === 'undefined') {
  URL.createObjectURL = () => 'blob:stub';
}
if (typeof URL.revokeObjectURL === 'undefined') {
  URL.revokeObjectURL = () => {};
}

// AudioContext - terminal bell / notification sounds
if (typeof globalThis.AudioContext === 'undefined') {
  const noopNode = { connect: () => noopNode, disconnect: () => {}, frequency: { value: 0 }, gain: { value: 0, exponentialRampToValueAtTime: () => {} }, start: () => {}, stop: () => {}, onended: null };
  globalThis.AudioContext = class AudioContextStub {
    currentTime = 0;
    createOscillator() { return { ...noopNode } as unknown as OscillatorNode; }
    createGain() { return { ...noopNode } as unknown as GainNode; }
    get destination() { return {} as AudioDestinationNode; }
    close() { return Promise.resolve(); }
  } as unknown as typeof AudioContext;
}

// :focus-visible as a browser decides it for real input. jsdom 31 matches it
// on every focus, which its maintainers closed as browser behavior
// (jsdom/jsdom#4443): a browser does the same when a script moves the focus,
// and in jsdom every event comes from a script. A browser leaves it off after
// a click or a tap on a button, and Tooltip and DataList read it to tell the
// keyboard's focus from the pointer's. So this follows the WICG focus-visible
// polyfill: a key without Ctrl, Alt or Meta makes the focus visible, a mouse,
// pointer or touch press makes it not, and a field that takes typing shows it
// either way. As in Selectors 4, focus a script moves on from an element that
// showed it shows it too (Ctrl+Shift+Up from the shell to its toolbar). As in
// Chromium, an element's focus shows or not from when it got the focus. Each
// test starts as a page does, with the focus visible.
const TYPED_INPUTS = new Set(["text", "search", "url", "tel", "email", "password", "number", "date", "month", "week", "time", "datetime", "datetime-local"]);
let keyboardFocus = true;
let focusShownOn: Element | null = null;
let focusedNow: Element | null = null;
document.addEventListener("keydown", (e) => {
  if (!e.ctrlKey && !e.altKey && !e.metaKey) keyboardFocus = true;
}, true);
for (const type of ["mousedown", "pointerdown", "touchstart"]) {
  document.addEventListener(type, () => {
    keyboardFocus = false;
    focusShownOn = null;
  }, true);
}
/** Whether el takes typing, so its focus shows however it came. */
function takesTyping(el: Element): boolean {
  if (el instanceof HTMLInputElement) return TYPED_INPUTS.has(el.type) && !el.readOnly;
  if (el instanceof HTMLTextAreaElement) return !el.readOnly;
  return el instanceof HTMLElement && el.closest('[contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]') !== null;
}
document.addEventListener("focusin", (e) => {
  const el = e.target instanceof Element ? e.target : null;
  const fromShown = focusedNow !== null && focusShownOn === focusedNow;
  focusedNow = el;
  focusShownOn = el && (keyboardFocus || takesTyping(el) || fromShown) ? el : null;
}, true);
document.addEventListener("focusout", (e) => {
  if (e.relatedTarget === null && focusedNow === e.target) focusedNow = null;
}, true);
const elementMatches = Element.prototype.matches;
Element.prototype.matches = function (this: Element, selectors: string) {
  if (selectors !== ":focus-visible") return elementMatches.call(this, selectors);
  return elementMatches.call(this, ":focus") && focusShownOn === this;
} as typeof Element.prototype.matches;

// Reset localStorage between tests
import { beforeEach } from 'vitest';

beforeEach(() => {
  localStorage.clear();
  keyboardFocus = true;
  focusShownOn = null;
  focusedNow = null;
});
