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

// Reset localStorage between tests
import { beforeEach } from 'vitest';

beforeEach(() => {
  localStorage.clear();
});
