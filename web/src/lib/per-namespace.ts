// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * One list in each of several namespaces, as one request. A user limited
 * to some namespaces has every list asked for in each of them: with 50,
 * the Overview sent about 1,000 requests a minute and ran into KubeGlass's
 * own rate limit, and the namespaces refused dropped out of its count.
 * getInNamespace asks for one namespace's list; the ones asked for at the
 * same moment, of the same list, go together in one GET
 * /api/v1/per-namespace, which the server answers per namespace as the
 * user, each as its own request would have been.
 */
import { apiClient, ApiError, isDemoMode } from "@/lib/api";

/** Where the namespace goes in the path the server repeats. */
const PLACEHOLDER = "{namespace}";
/** What pathFor is called with to find where the namespace goes: no namespace has underscores. */
const MARK = "__kg_namespace__";
/**
 * The most namespaces one request names. The server takes 100, but at
 * 8 at a time and a fifth of a second each on a far-away cluster, 100
 * ran past the request's deadline; 25 keep a request well within it.
 */
const MAX_NAMESPACES = 25;
/** How long a request waits for others of its list asked for at the same moment. */
const GATHER_MS = 5;
/**
 * How long, in all, a namespace the rate limit held back waits to be asked
 * for again, each time after the wait the answer names (each namespace
 * counts as a request), and the longest of those waits. Asked three times,
 * a second apart, a bucket another tab kept busy dropped namespaces from
 * the Overview within 2 s; past 30 s the list is late anyway.
 */
const RATE_LIMITED_WAIT_MS = 30_000;
const MAX_RATE_WAIT_MS = 10_000;

interface PerNamespaceAnswer {
  namespace: string;
  status: number;
  body: unknown;
  retryAfter?: string;
}

interface Waiting {
  namespace: string;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  /** How long the rate limit has held it back, in all. */
  waited: number;
  /** Whether a request's deadline came before it started, which then goes with the others again once. */
  late?: boolean;
  /** Ends the wait for this one; once every one a request asks for has ended, the request is stopped. */
  signal?: AbortSignal;
}

/** What the requests of one list on one cluster share. */
interface List {
  key: string;
  template: string;
  pathFor: (namespace: string) => string;
  cluster?: string;
}

interface Gathering extends List {
  waiting: Waiting[];
}

const gathering = new Map<string, Gathering>();

/** Puts w with the other requests of its list asked for now, which go together in a moment. */
function gather(list: List, w: Waiting) {
  let g = gathering.get(list.key);
  if (!g) {
    const started: Gathering = { ...list, waiting: [] };
    gathering.set(list.key, started);
    setTimeout(() => {
      gathering.delete(list.key);
      void send(started);
    }, GATHER_MS);
    g = started;
  }
  g.waiting.push(w);
}

/** Asks for one namespace's list on its own, as before there was a per-namespace route. */
const alone = (g: Gathering, w: Waiting) => void apiClient.get(g.pathFor(w.namespace), { cluster: g.cluster, signal: w.signal }).then(w.resolve, w.reject);

/** What stops a request for waiting once every one of them has ended its wait: never, while one can't. */
function stopWhenUnwanted(waiting: readonly Waiting[]): AbortSignal | undefined {
  const signals = waiting.flatMap((w) => (w.signal ? [w.signal] : []));
  if (signals.length < waiting.length) return undefined;
  const controller = new AbortController();
  const check = () => {
    if (signals.every((s) => s.aborted)) controller.abort();
  };
  for (const s of signals) s.addEventListener("abort", check, { once: true });
  check();
  return controller.signal;
}

/** The error code of a namespace's answer. */
const errorOf = (answer: PerNamespaceAnswer) => (answer.body as { error?: unknown } | null)?.error;
/** The request's deadline came while the namespace's list still ran (504): a slow namespace. */
const stillRunning = (answer: PerNamespaceAnswer) => answer.status === 504 && errorOf(answer) === "timeout";
/** The request's deadline came before the namespace's turn (503 request_timeout). */
const neverStarted = (answer: PerNamespaceAnswer) => answer.status === 503 && errorOf(answer) === "request_timeout";

function settle(g: Gathering, w: Waiting, answer: PerNamespaceAnswer | undefined) {
  if (!answer) {
    w.reject(new Error(`no answer for ${w.namespace}`));
  } else if (answer.status >= 200 && answer.status < 300) {
    w.resolve(answer.body);
  } else if (neverStarted(answer) && !w.late) {
    // Others before it were slow: with the others it didn't get to, all
    // of them on their own were as many requests as the route replaced.
    gather(g, { ...w, late: true });
  } else if (answer.status === 413 || stillRunning(answer) || neverStarted(answer)) {
    // Too large to send with the others, or slow itself: on its own.
    alone(g, w);
  } else {
    const seconds = Number(answer.retryAfter);
    const retryAfterMs = answer.retryAfter && Number.isFinite(seconds) ? seconds * 1000 : undefined;
    const wait = Math.min(retryAfterMs ?? 1000, MAX_RATE_WAIT_MS);
    if (answer.status === 429 && w.waited + wait <= RATE_LIMITED_WAIT_MS) {
      // The rate limit held it back: again, with the others it held back, once it lets them.
      setTimeout(() => gather(g, { ...w, waited: w.waited + wait }), wait);
      return;
    }
    w.reject(new ApiError(answer.status, "", answer.body, { retryAfterMs }));
  }
}

async function send(g: Gathering) {
  const namespaces = [...new Set(g.waiting.map((w) => w.namespace))];
  for (let at = 0; at < namespaces.length; at += MAX_NAMESPACES) await sendPart(g, namespaces.slice(at, at + MAX_NAMESPACES));
}

/**
 * Sends the requests of g for namespaces as one; a proxy that finds it too
 * long (414) gets it in halves, and the rate limit's refusal of the whole
 * request (each namespace counts against it) is waited out and sent again.
 */
async function sendPart(g: Gathering, namespaces: readonly string[], waited = 0) {
  const part = new Set(namespaces);
  const waiting = g.waiting.filter((w) => part.has(w.namespace));
  if (namespaces.length === 1) {
    for (const w of waiting) alone(g, w);
    return;
  }
  const params = new URLSearchParams({ path: g.template, namespaces: namespaces.join(",") });
  try {
    const res = await apiClient.get<{ data?: PerNamespaceAnswer[] }>(`/api/v1/per-namespace?${params}`, { cluster: g.cluster, signal: stopWhenUnwanted(waiting) });
    const byNamespace = new Map((res?.data ?? []).map((a) => [a.namespace, a]));
    for (const w of waiting) settle(g, w, byNamespace.get(w.namespace));
  } catch (err) {
    const wait = err instanceof ApiError ? Math.min(err.retryAfterMs ?? 1000, MAX_RATE_WAIT_MS) : 0;
    if (err instanceof ApiError && err.status === 429 && err.errorCode === "rate_limited" && waited + wait <= RATE_LIMITED_WAIT_MS) {
      await new Promise((r) => setTimeout(r, wait));
      await sendPart(g, namespaces, waited + wait);
    } else if (err instanceof ApiError && err.status === 414) {
      const half = Math.ceil(namespaces.length / 2);
      await sendPart(g, namespaces.slice(0, half));
      await sendPart(g, namespaces.slice(half));
    } else if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
      // A server from before the route: each on its own.
      for (const w of waiting) alone(g, w);
    } else {
      for (const w of waiting) w.reject(err);
    }
  }
}

/**
 * GETs pathFor(namespace), together with the requests for the same list
 * in other namespaces asked for within a few milliseconds, on the same
 * cluster. Resolves and rejects as apiClient.get does: a namespace's
 * refusal is its own ApiError. signal stops the wait for this one.
 */
export function getInNamespace<T>(pathFor: (namespace: string) => string, namespace: string, { signal, cluster }: { signal?: AbortSignal; cluster?: string } = {}): Promise<T | undefined> {
  if (isDemoMode()) return apiClient.get<T>(pathFor(namespace), { signal, cluster });
  if (signal?.aborted) return Promise.reject(new DOMException("The operation was aborted.", "AbortError"));
  const template = pathFor(MARK).replaceAll(MARK, PLACEHOLDER);
  const list: List = { key: `${cluster ?? ""}\n${template}`, template, pathFor, cluster };
  return new Promise<T | undefined>((resolve, reject) => {
    gather(list, { namespace, resolve: resolve as (value: unknown) => void, reject, waited: 0, signal });
    signal?.addEventListener("abort", () => reject(new DOMException("The operation was aborted.", "AbortError")), { once: true });
  });
}
