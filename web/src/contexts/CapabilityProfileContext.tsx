// Copyright 2026 The KubeGlass Authors
// Use of this source code is governed by the license in the LICENSE file.

/**
 * React context provider exposing the RBAC-derived capability profile.
 * Use `useProfile()` in child components to read the profile.
 */

import { createContext, memo, type ReactNode, use } from "react";

import { useCapabilityProfile } from "@/hooks/settings/useCapabilityProfile";
import type { CapabilityProfile } from "@/types/capability-profile";
import { LOADING_PROFILE } from "@/types/capability-profile";

const CapabilityProfileCtx = createContext<CapabilityProfile>(LOADING_PROFILE);

/**
 * Provider that computes the capability profile once and shares it
 * with the entire component tree via React context.
 */
export const CapabilityProfileProvider = memo(function CapabilityProfileProvider({
  children,
}: {
  children: ReactNode;
}) {
  const profile = useCapabilityProfile();

  return (
    <CapabilityProfileCtx value={profile}>
      {children}
    </CapabilityProfileCtx>
  );
});

/**
 * Read the current capability profile from context.
 *
 * Must be called from a component wrapped by `CapabilityProfileProvider`.
 */
export function useProfile(): CapabilityProfile {
  return use(CapabilityProfileCtx);
}
