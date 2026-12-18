// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

import { useSyncExternalStore } from "react";

import App from "@/App";
import { SignInProblemDialog, SignInScreen } from "@/components/auth/SignInScreen";
import { SSODoneScreen } from "@/components/auth/SSODoneScreen";
import { FirstRunScreen } from "@/components/setup/FirstRunScreen";
import { useConnectionMonitor, useServerReach } from "@/hooks/cluster/useHealthCheck";
import { authSession, showsSignInPage, signInProblem, SSO_DONE_PATH, subscribeSignInProblem } from "@/lib/auth";
import { withoutBase } from "@/lib/base-path";
import { useClusterSetup } from "@/lib/cluster-setup";
import { useAppStore } from "@/stores/appStore";

/**
 * The sign-in page for people who must sign in, before anything else: it
 * starts no connection checks, and nobody signed out sees the first-run or
 * unreachable screens. (main.tsx has sent signed-out visitors here before
 * the first render.)
 */
export function Root() {
  const demoActive = useAppStore((s) => s.demoActive);
  // A sign-in another trip to the sign-in page wouldn't fix: its advice
  // shows over the app, wherever the problem showed. The app stays mounted
  // behind it, inert, so nothing in it is lost.
  const problem = useSyncExternalStore(subscribeSignInProblem, signInProblem);
  const session = authSession();
  const path = withoutBase(window.location.pathname);
  // The identity provider's tab after Add cluster › SSO: nothing of the app.
  if (path === SSO_DONE_PATH) return <SSODoneScreen />;
  if (session && !demoActive && showsSignInPage(path)) return <SignInScreen session={session} />;
  return (
    <>
      <AppOrFirstRun />
      {session && !demoActive && problem && <SignInProblemDialog session={session} problem={problem} />}
    </>
  );
}

/**
 * The app, or the first-run screen while there is nothing for it to show:
 * the server has no usable kubeconfig, or the server never answered. Sample
 * data opens the app either way. Clusters › Add cluster doesn't: its ways
 * need the server's API, which setup mode answers with 503, and the setup
 * screen has those that work there.
 */
function AppOrFirstRun() {
  const setup = useClusterSetup((s) => s.info);
  const demoActive = useAppStore((s) => s.demoActive);
  // What follows from the connection check runs here once, for the first-run screen and the app.
  useConnectionMonitor();
  const { reach, retry, retrying } = useServerReach();
  if (!demoActive) {
    if (setup) return <FirstRunScreen mode="setup" setup={setup} />;
    if (reach === "noServer") return <FirstRunScreen mode="noServer" onRetry={retry} retrying={retrying} />;
  }
  return <App />;
}
