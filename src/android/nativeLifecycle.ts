import type { BootProtectionGateStatus } from "../persistence/types";

export type AuraTabId =
  | "overview"
  | "chat"
  | "missions"
  | "planning"
  | "proactive"
  | "orchestration"
  | "datacenter"
  | "progress";

export type AndroidBackAction =
  | { type: "close_settings" }
  | { type: "navigate_overview" }
  | { type: "browser_back" }
  | { type: "exit_app" };

export function resolveAndroidBackAction(params: {
  showSettings: boolean;
  activeTab: AuraTabId;
  canGoBack: boolean;
}): AndroidBackAction {
  if (params.showSettings) {
    return { type: "close_settings" };
  }
  if (params.activeTab !== "overview") {
    return { type: "navigate_overview" };
  }
  if (params.canGoBack) {
    return { type: "browser_back" };
  }
  return { type: "exit_app" };
}

export interface NativeForegroundResumeParams {
  getGateStatus: () => BootProtectionGateStatus;
  runBootVerification: () => Promise<void>;
  refreshConsentState: () => void;
  syncOperationalState: () => void;
}

export type NativeForegroundResumeOutcome =
  | "reverified_unknown_gate"
  | "synced_existing_gate";

export async function handleNativeForegroundResume(
  params: NativeForegroundResumeParams
): Promise<NativeForegroundResumeOutcome> {
  params.refreshConsentState();
  const gateStatus = params.getGateStatus();
  if (gateStatus === "protection_unknown" || gateStatus === "legacy_migration_pending") {
    await params.runBootVerification();
    return "reverified_unknown_gate";
  }
  params.syncOperationalState();
  return "synced_existing_gate";
}
