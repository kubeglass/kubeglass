// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * A debug container for a container whose image has no shell: an ephemeral
 * busybox container in the pod that shares the container's processes, as
 * `kubectl debug -it pod --image=busybox --target=app` adds one. Its shell
 * sees the container's files under /proc/1/root. A running one for the same
 * container is used again, since ephemeral containers stay until the pod
 * goes. cluster names the cluster when it isn't the one the app shows (a
 * dock tab's own). The pod page's Debug picks another image, or no target
 * (the pod's network only).
 */
import { t } from "@/i18n";
import { apiClient, P } from "@/lib/api";

/** Where the target container's files are, seen from its debug container. */
export const TARGET_ROOT = "/proc/1/root/";

/** How long to wait for the debug container's image and start. */
const START_TIMEOUT_MS = 90_000;
const POLL_MS = 1_000;

interface EphemeralState {
  running?: unknown;
  waiting?: { reason?: string; message?: string };
  terminated?: { reason?: string; exitCode?: number };
}

/** The user and group a container runs as, where the spec names them. */
interface RunsAs { runAsUser?: number; runAsGroup?: number }

interface DebugSecurityContext extends RunsAs { capabilities?: { add?: string[]; drop?: string[] } }

interface DebuggablePod {
  spec?: {
    securityContext?: RunsAs;
    containers?: { name: string; image?: string; securityContext?: RunsAs }[];
    initContainers?: { name: string; securityContext?: RunsAs }[];
    ephemeralContainers?: { name: string; image?: string; targetContainerName?: string; securityContext?: DebugSecurityContext }[];
  };
  status?: { ephemeralContainerStatuses?: { name: string; state?: EphemeralState }[] };
}

/**
 * Image pulls and starts that won't succeed by waiting: an ephemeral
 * container is never started again, so one that failed to join a target
 * that wasn't running (RunContainerError) stays failed.
 */
const STUCK = new Set(["ErrImagePull", "ImagePullBackOff", "InvalidImageName", "CreateContainerError", "CreateContainerConfigError", "RunContainerError"]);

/** The image the server's debug containers run when none is picked (internal/api handleDebugPod). */
export const DEFAULT_DEBUG_IMAGE = "busybox:latest";

/**
 * A running debug container of the pod that targets container ("" for one
 * with no target), of image when one is given: one that may read its files
 * (SYS_PTRACE, which the server asks for) if there is one.
 */
export function runningDebugger(pod: DebuggablePod | undefined, container: string, image?: string): string | undefined {
  const states = new Map((pod?.status?.ephemeralContainerStatuses ?? []).map((s) => [s.name, s.state]));
  const running = (pod?.spec?.ephemeralContainers ?? []).filter((c) => (c.targetContainerName ?? "") === container
    && (!image || c.image === image) && !!states.get(c.name)?.running);
  return (running.find((c) => debuggerReadsTargetFiles(pod, c.name))
    ?? running.find((c) => c.securityContext?.capabilities?.add?.includes("SYS_PTRACE"))
    ?? running[0])?.name;
}

/** Why a debug container won't start, or undefined while it may still. */
export function debuggerProblem(state: EphemeralState | undefined): string | undefined {
  if (state?.terminated) return state.terminated.reason ?? t("noShell.debugExited", { code: state.terminated.exitCode ?? "?" });
  const reason = state?.waiting?.reason;
  if (reason && STUCK.has(reason)) return state?.waiting?.message ? `${reason}: ${state.waiting.message}` : reason;
  return undefined;
}

async function readPod(namespace: string, pod: string, signal?: AbortSignal, cluster?: string): Promise<DebuggablePod | undefined> {
  const res = await apiClient.get<{ data?: DebuggablePod }>(`/api/v1/namespaces/${P(namespace)}/pods/${P(pod)}`, { signal, cluster });
  return res?.data;
}

/**
 * The name of a running debug container for container, started if there
 * is none, once it runs. Rejects with the API's error, or with why the
 * container didn't start.
 */
export async function debugContainerFor(namespace: string, pod: string, container: string, signal?: AbortSignal, cluster?: string, opts?: {
  image?: string;
  /** How long to wait for it to run; a big image on a busy node takes minutes. */
  timeoutMs?: number;
  /** Told the container's name once it is added, and what it waits for while it starts. */
  onWait?: (name: string, reason: string | undefined) => void;
  /** Told the name of the container it added and whether it can read the target's files (the server's readsTargetFiles). */
  onAdded?: (name: string, readsTargetFiles: boolean) => void;
  /** Told the name of the one already running that it reuses, and whether that one can read the target's files. */
  onReused?: (name: string, readsTargetFiles: boolean) => void;
}): Promise<string> {
  const image = opts?.image?.trim() || undefined;
  const current = await readPod(namespace, pod, signal, cluster);
  const reuse = runningDebugger(current, container, image);
  if (reuse) {
    opts?.onReused?.(reuse, debuggerReadsTargetFiles(current, reuse));
    return reuse;
  }
  const created = await apiClient.post<{ data?: { containerName?: string; readsTargetFiles?: boolean } }>(
    `/api/v1/namespaces/${P(namespace)}/pods/${P(pod)}/debug`,
    { ...(container && { target: container }), ...(image && { image }) },
    { signal, cluster },
  );
  const name = created?.data?.containerName;
  if (!name) throw new Error(t("noShell.debugUnnamed"));
  opts?.onAdded?.(name, created?.data?.readsTargetFiles === true);
  const timeout = opts?.timeoutMs ?? START_TIMEOUT_MS;
  const deadline = Date.now() + timeout;
  opts?.onWait?.(name, undefined);
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    const state = (await readPod(namespace, pod, signal, cluster))?.status?.ephemeralContainerStatuses?.find((s) => s.name === name)?.state;
    if (state?.running) return name;
    const problem = debuggerProblem(state);
    if (problem) throw new Error(problem);
    opts?.onWait?.(name, state?.waiting?.reason);
    await new Promise((r) => setTimeout(r, POLL_MS));
  }
  throw new Error(t("noShell.debugSlow", { name, seconds: timeout / 1000 }));
}

/** Images offered for a debug container, the server's default first. */
export const DEBUG_IMAGES = [
  { image: DEFAULT_DEBUG_IMAGE, id: "busybox" },
  { image: "nicolaka/netshoot:latest", id: "netshoot" },
  { image: "alpine:latest", id: "alpine" },
] as const;

/**
 * Whether an image is one of the well-known ones without a shell, where a
 * debug container is the way in: distroless (but its :debug tags, which
 * have busybox), Chainguard's (but their -dev tags) and the pause image.
 */
export function looksShellless(image: string | undefined): boolean {
  if (!image) return false;
  const [ref = "", tag = ""] = image.split("@")[0]!.split(/:(?=[^/]*$)/);
  if (/(^|\/)distroless\//.test(ref)) return !/(^|-)debug(-|$)/.test(tag);
  if (ref.startsWith("cgr.dev/chainguard/")) return !/(^|-)dev(-|$)/.test(tag);
  return /(^|\/)pause$/.test(ref);
}

/** A namespace's Pod Security level (pod-security.kubernetes.io/enforce). */
export type PodSecurityLevel = "privileged" | "baseline" | "restricted";

/** The Pod Security level a namespace's label enforces, if it has one. */
export function podSecurityLevel(ns: { metadata?: { labels?: Record<string, string> } } | undefined): PodSecurityLevel | undefined {
  const level = ns?.metadata?.labels?.["pod-security.kubernetes.io/enforce"];
  return level === "privileged" || level === "baseline" || level === "restricted" ? level : undefined;
}

/** The user and group the pod's spec gives a container with security context sc: its own, else the pod's (internal/api runsAs). */
function specRunsAs(pod: DebuggablePod | undefined, sc: RunsAs | undefined): RunsAs {
  const podSC = pod?.spec?.securityContext;
  return { runAsUser: sc?.runAsUser ?? podSC?.runAsUser, runAsGroup: sc?.runAsGroup ?? podSC?.runAsGroup };
}

/** specRunsAs for the pod's container named name; the pod's own for "". */
function containerRunsAs(pod: DebuggablePod | undefined, name: string): RunsAs {
  const c = [...(pod?.spec?.containers ?? []), ...(pod?.spec?.initContainers ?? [])].find((x) => x.name === name);
  return specRunsAs(pod, name ? c?.securityContext : undefined);
}

/** The user Pod Security restricted lets a debug container run as where the spec names none, as the server picks it. */
const NON_ROOT_DEBUG_USER = 65532;

/**
 * The user and group a debug container runs as under Pod Security
 * restricted (internal/api restrictedDebugContext): the target's, where
 * the pod's spec names them, else 65532.
 */
export function restrictedDebugUser(pod: DebuggablePod | undefined, target: string): RunsAs {
  const { runAsUser, runAsGroup } = containerRunsAs(pod, target);
  if (!runAsUser) return { runAsUser: NON_ROOT_DEBUG_USER, runAsGroup: runAsGroup ?? NON_ROOT_DEBUG_USER };
  return { runAsUser, ...(runAsGroup !== undefined && { runAsGroup }) };
}

/** What --custom adds to kubectl debug's general profile (SYS_PTRACE) for the server's first try: root. */
const AS_ROOT = { securityContext: { runAsUser: 0, runAsNonRoot: false } };

/**
 * The words of the kubectl command that asks for what the server ends up
 * with in a namespace of that Pod Security level (internal/api
 * debugSecurityContexts), as a shell reads them:
 *
 * - privileged, or a level the namespace's label doesn't say: what the
 *   server asks for first. With a target that is root with SYS_PTRACE,
 *   which --custom (kubectl 1.31 and later) adds to the general profile;
 *   without one, no more than the defaults, as the baseline profile.
 *   Where admission refuses root, the server asks for less, as
 *   --profile=general, --profile=baseline and then --profile=restricted do.
 * - baseline: the baseline profile.
 * - restricted: the restricted profile, run as restrictedDebugUser.
 *
 * --custom reads a file. bash and zsh pass the JSON as one with process
 * substitution; PowerShell has none, so there the JSON goes in a temporary
 * file, removed when the shell ends.
 */
export function kubectlDebugArgs(namespace: string, pod: string, image: string, target: string, shell: "posix" | "powershell" = "posix", security?: {
  level?: PodSecurityLevel;
  /** The pod, for the user and group restricted runs it as. */
  pod?: DebuggablePod;
}, context?: string): string[] {
  // The kubeconfig context the pod is on: KubeGlass's cluster needn't be kubectl's current one.
  const on = context ? ["--context", shellQuoted(context, shell)] : [];
  const debug = ["kubectl", ...on, "debug", "-it", pod, "-n", namespace, `--image=${image}`, ...(target ? [`--target=${target}`] : [])];
  const level = security?.level;
  let profile = "--profile=baseline";
  let custom: object | undefined;
  if (level === "restricted") {
    profile = "--profile=restricted";
    custom = { securityContext: restrictedDebugUser(security?.pod, target) };
  } else if (target && level !== "baseline") {
    profile = "--profile=general";
    custom = AS_ROOT;
  }
  if (!custom) return [...debug, profile];
  const json = JSON.stringify(custom);
  if (shell === "powershell") {
    return ["$f", "=", "[IO.Path]::GetTempFileName();", "Set-Content", "$f", `'${json}';`, ...debug, profile, '"--custom=$f";', "Remove-Item", "$f"];
  }
  return [...debug, profile, `--custom=<(echo '${json}')`];
}

/** v as one word for the shell: as it is when nothing in it is special, else in single quotes. */
function shellQuoted(v: string, shell: "posix" | "powershell"): string {
  if (/^[\w@%+=:,./-]+$/.test(v)) return v;
  return shell === "powershell" ? `'${v.replace(/'/g, "''")}'` : `'${v.replace(/'/g, "'\\''")}'`;
}

/** kubectlDebugArgs as one line to copy. */
export function kubectlDebugCommand(...args: Parameters<typeof kubectlDebugArgs>): string {
  return kubectlDebugArgs(...args).join(" ");
}

/** The container a debug container targets, or undefined when name isn't a debug container with a target. */
export function debuggerTarget(pod: DebuggablePod | undefined, name: string): string | undefined {
  return pod?.spec?.ephemeralContainers?.find((c) => c.name === name)?.targetContainerName || undefined;
}

/**
 * Whether a debug container can read its target's files under
 * /proc/1/root, as the server's readsTargetFiles says: it runs as root
 * with SYS_PTRACE, which the server asks for first, or as the target's
 * user and group, both named in the pod's spec (the kernel lets a process
 * of the same user and group read them). One that admission allowed only
 * SYS_PTRACE, or nothing, runs as the pod's user; one under Pod Security
 * restricted as the target's user where the spec names it, else 65532.
 */
export function debuggerReadsTargetFiles(pod: DebuggablePod | undefined, name: string): boolean {
  const c = pod?.spec?.ephemeralContainers?.find((e) => e.name === name);
  if (!c?.targetContainerName) return false;
  if (c.securityContext?.capabilities?.add?.includes("SYS_PTRACE")) {
    // An older server's debug container asked for SYS_PTRACE only: root unless the pod sets a user.
    if ((c.securityContext.runAsUser ?? pod?.spec?.securityContext?.runAsUser ?? 0) === 0) return true;
  }
  return sameUser(specRunsAs(pod, c.securityContext), containerRunsAs(pod, c.targetContainerName));
}

/** Both run as the same user other than root and the same group, all named in the spec. */
function sameUser(a: RunsAs, b: RunsAs): boolean {
  return !!a.runAsUser && a.runAsGroup !== undefined && a.runAsUser === b.runAsUser && a.runAsGroup === b.runAsGroup;
}

/**
 * Whether the debug container the server would add for target, in a
 * namespace of that Pod Security level, can read the target's files:
 * where the level refuses root with SYS_PTRACE, only as the target's user
 * and group (the pod's under baseline, restrictedDebugUser under
 * restricted).
 */
export function debuggerWouldReadTargetFiles(pod: DebuggablePod | undefined, target: string, level: PodSecurityLevel | undefined): boolean {
  if (!target) return false;
  if (level !== "baseline" && level !== "restricted") return true;
  const self = level === "restricted" ? restrictedDebugUser(pod, target) : specRunsAs(pod, undefined);
  return sameUser(self, containerRunsAs(pod, target));
}

/**
 * Why a debug container couldn't be added, and what to do when the
 * namespace's admission refused it (the server's pod_security_refused and
 * admission_refused, whose message names the policy and what it said).
 */
export function debugFailure(e: unknown): { reason: string; hint?: string } {
  const reason = e instanceof Error ? e.message : String(e);
  const code = (e as { errorCode?: unknown } | null)?.errorCode;
  if (code === "pod_security_refused") return { reason, hint: t("noShell.podSecurityRefused") };
  if (code === "admission_refused") return { reason, hint: t("noShell.admissionRefused") };
  return { reason };
}

/**
 * The container a shell or Files should open in for container: its
 * running debug container when the container has no shell (this tab found
 * none, or its image is one of the well-known ones without), else itself.
 */
export function shellOrDebugger(pod: DebuggablePod | undefined, container: string, noShell: boolean): string {
  const image = pod?.spec?.containers?.find((c) => c.name === container)?.image;
  if (!noShell && !looksShellless(image)) return container;
  return runningDebugger(pod, container) ?? container;
}
