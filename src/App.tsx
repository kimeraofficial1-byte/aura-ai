import { useEffect, useMemo, useRef, useState } from "react";
import { App as CapacitorApp } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";
import type { PluginListenerHandle } from "@capacitor/core";
import { Activity, AlertCircle, AudioLines, Brain, CalendarCheck, Check, ChevronRight, Cpu, Database, HeartPulse, History, Lightbulb, Mic, Moon, RotateCcw, Send, Settings2, ShieldCheck, Sparkles, Waves, X } from "lucide-react";
import {
  handleNativeForegroundResume,
  resolveAndroidBackAction,
} from "./android/nativeLifecycle";
import { AppErrorBoundary } from "./components/AppErrorBoundary";
import { AuraDataCenter } from "./components/AuraDataCenter";
import { CognitiveActionCard } from "./components/CognitiveActionCard";
import { EmotionIndicator } from "./components/EmotionIndicator";
import { EmotionalTrendSection } from "./components/EmotionalTrendSection";
import { GrowthDashboardSection } from "./components/GrowthDashboardSection";
import { MemoryModalSection } from "./components/MemoryModalSection";
import { MissionsView } from "./components/MissionsView";
import { OrchestrationDashboard } from "./components/OrchestrationDashboard";
import { PlanningDashboard } from "./components/PlanningDashboard";
import { ProactiveDashboard } from "./components/ProactiveDashboard";
import {
  routeChatMessageWithCoordinator,
  type ChatCognitiveRouteOutcome,
  type PendingCognitiveAction,
} from "./cognitive/chatBridge";
import {
  formatCancelledCognitiveActionReply,
  formatConversationalCognitiveResponse,
} from "./conversation/conversationalResponseLayer";
import {
  ConversationalV2ChatOrchestrator,
  type ConversationalV2PendingProposalEntry,
} from "./conversation/conversationalV2ChatOrchestrator";
import {
  OPERATIONAL_RECENT_REF_STORAGE_KEY,
  type RecentOperationalRefStoragePort,
} from "./conversation/conversationalV2Types";
import { ConversationalV2ProposalCard } from "./conversation/ConversationalV2ProposalCard";
import { CognitiveCoordinator } from "./cognitive/cognitiveCoordinator";
import {
  ConsentLifecycleService,
  getConsentLifecycleService,
  type ConsentLifecycleSnapshot,
} from "./cognitive/consentLifecycleService";
import { ExperienceGraphEngine } from "./cognitive/experienceGraphEngine";
import { DataRepository } from "./persistence/dataManagement";
import type {
  BootProtectionGateStatus,
  OperationalDataSnapshot,
  OperationalDeletionResult,
  RecoveryOutcomeStatus,
} from "./persistence/types";
import { VoiceConversationPanel } from "./components/VoiceConversationPanel";
import {
  clearPlansFromStorage,
  createPlan,
  detectOverdueTasks,
  exportPlansData,
  recalculatePlan,
  togglePlanPause,
  transitionTaskStatus,
} from "./planning/planningEngine";
import type { PersonalPlan, PlanHorizon, TaskStatus } from "./planning/types";
import type { EmotionCategory, EmotionalAnalysis, EmotionalTrendEntry } from "./emotion/types";
import {
  addGrowthGoalStep,
  createGrowthGoal,
  deleteGrowthGoal,
  generateLocalPersonalInsights,
  removeGrowthGoalStep,
  setGrowthGoalStatus,
  toggleGrowthGoalStep,
  updateGrowthGoal,
} from "./growth/engine";
import type {
  GrowthGoal,
  GrowthGoalStatus,
  PersonalInsightsResult,
} from "./growth/types";
import {
  createEmptyLongTermMemory,
  dedupeAndCap,
  extractLongTermMemoryUpdate,
  syncCompletedMissionsToMemory,
} from "./memory/extractor";
import {
  isCrisisOrClinicalContent,
  isSafeForLongTermMemory,
} from "./memory/privacyFilter";
import { AuraMemoryStore } from "./memory/storage";
import type { CheckInRecord, LongTermMemory } from "./memory/types";
import {
  transitionMissionStatus,
  updateMissionDetails,
} from "./missions/engine";
import { refreshSessionMissions } from "./missions/sessionGeneration";
import type {
  AdaptiveMission,
  EnergyLevel,
  MissionStatus,
} from "./missions/types";
import {
  getAuthenticatedUser,
  signInWithGoogle,
  signOutFromAura,
  type AuraAuthUser,
} from "./services/authService";
import {
  AuraClientError,
  checkAuraBackendHealth,
  requestAdaptiveMissions,
  requestPersonalInsights,
  resolveAuraBackendBaseUrl,
  sendAuraChatMessage,
  type SendAuraChatOptions,
} from "./services/auraClient";
import type {
  AuraChatRequest,
  AuraChatResponse,
  ChatHistoryItem,
} from "./types/aura";
import { HandsFreeSessionManager } from "./voice/handsFreeSession";
import { AuraVoiceEngine } from "./voice/voiceEngine";
import type {
  HandsFreeSnapshot,
  TurnTakingConfig,
  TurnTakingSnapshot,
  VoiceRecognitionStatus,
  VoiceSynthesisStatus,
} from "./voice/types";

export type Message = ChatHistoryItem & { time: string };

function mapMoodToEmotionCategory(mood: string): EmotionCategory {
  switch (mood) {
    case "Sereno":
      return "Serenità";
    case "Bene":
      return "Gioia";
    case "Teso":
      return "Ansia";
    case "Giù":
      return "Tristezza";
    case "Così così":
    default:
      return "Neutro";
  }
}

function createTrendEntryFromAnalysis(analysis: EmotionalAnalysis): EmotionalTrendEntry {
  return {
    id: `emo-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    date: analysis.analyzedAt || new Date().toISOString(),
    primaryEmotion: analysis.primaryEmotion,
    secondaryEmotions: analysis.secondaryEmotions,
    intensity: analysis.intensity,
    confidence: analysis.confidence,
    uncertain: analysis.uncertain,
    stressSignals: analysis.stressSignals,
    source: "chat",
  };
}

function createTrendEntryFromCheckIn(
  mood: string,
  stress: number,
  dateIso: string
): EmotionalTrendEntry {
  return {
    id: `chk-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    date: dateIso,
    primaryEmotion: mapMoodToEmotionCategory(mood),
    secondaryEmotions: [],
    intensity: Math.max(0, Math.min(10, Math.round(stress))),
    confidence: 1,
    uncertain: mood === "Così così",
    stressSignals: stress >= 7 ? ["stress elevato al check-in"] : [],
    source: "checkin",
  };
}

const now = () => new Date().toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" });

function createInitialMessages(): Message[] {
  return [
    {
      role: "assistant",
      text: "Buongiorno. Sono AURA. Questo è uno spazio tranquillo, senza giudizi e senza fretta. Come ti senti oggi?",
      time: now(),
    },
  ];
}

export interface ConsentPreCheckResult {
  verifiable: boolean;
  canPersistPersonal: boolean;
  snapshot: ConsentLifecycleSnapshot | null;
}

export interface ConsentPostAwaitCheckResult extends ConsentPreCheckResult {
  fresh: boolean;
  staleEpoch: boolean;
}

export function isVerifiedPersonalWriteAllowed(
  snapshot: ConsentLifecycleSnapshot | null,
  crisisBlocked: boolean
): boolean {
  if (!snapshot || crisisBlocked) return false;
  if (!snapshot.storageAvailable) return false;
  if (snapshot.corrupted || snapshot.aiMemoryCorrupted) return false;
  return snapshot.consentState.aiMemoryConsent === true;
}

export function verifyConsentSnapshotForPersonalOp(
  consentService: ConsentLifecycleService,
  crisisBlocked: boolean
): ConsentPreCheckResult {
  try {
    const snapshot = consentService.getSnapshot({ crisisBlocked });
    const verifiable =
      snapshot.storageAvailable === true &&
      !snapshot.corrupted &&
      !snapshot.aiMemoryCorrupted;
    return {
      verifiable,
      canPersistPersonal: isVerifiedPersonalWriteAllowed(snapshot, crisisBlocked),
      snapshot,
    };
  } catch {
    return {
      verifiable: false,
      canPersistPersonal: false,
      snapshot: null,
    };
  }
}

export function revalidateConsentAfterAwait(
  consentService: ConsentLifecycleService,
  initialSnapshot: ConsentLifecycleSnapshot | null,
  crisisBlocked: boolean
): ConsentPostAwaitCheckResult {
  if (!initialSnapshot) {
    return {
      fresh: false,
      staleEpoch: true,
      verifiable: false,
      canPersistPersonal: false,
      snapshot: null,
    };
  }
  try {
    const fresh = consentService.isSnapshotFresh(initialSnapshot);
    const access = consentService.assertAccess({
      operation: "write",
      scope: "ai_memory",
      expectedEpoch: initialSnapshot.consentEpoch,
      crisisBlocked,
    });
    const snapshot = access.snapshot;
    const verifiable =
      snapshot.storageAvailable === true &&
      !snapshot.corrupted &&
      !snapshot.aiMemoryCorrupted;
    const canPersistPersonal =
      fresh &&
      verifiable &&
      access.allowed &&
      !access.failClosed &&
      !access.staleEpoch &&
      isVerifiedPersonalWriteAllowed(snapshot, crisisBlocked);
    return {
      fresh,
      staleEpoch: access.staleEpoch || !fresh,
      verifiable,
      canPersistPersonal,
      snapshot,
    };
  } catch {
    return {
      fresh: false,
      staleEpoch: true,
      verifiable: false,
      canPersistPersonal: false,
      snapshot: null,
    };
  }
}

export function buildNeutralChatRequestPayload(
  cleanMessage: string,
  historySnapshot: ReadonlyArray<ChatHistoryItem>
): AuraChatRequest {
  return {
    message: cleanMessage,
    history: historySnapshot
      .slice(-14)
      .map((m) => ({ role: m.role, text: m.text, time: m.time })),
    context: {},
  };
}

export type GuardedAiReplyOutcome =
  | {
      status: "invalidated_by_lifecycle";
      persisted: false;
      postCheck: ConsentPostAwaitCheckResult;
    }
  | {
      status: "completed";
      persisted: boolean;
      data: AuraChatResponse;
      finalMessages: Message[];
      trendEntry: EmotionalTrendEntry | null;
      nextTrends: EmotionalTrendEntry[] | null;
      nextLongTerm: LongTermMemory | null;
      postCheck: ConsentPostAwaitCheckResult;
    };

export async function executeGuardedAiReplyTurn(params: {
  consentService: ConsentLifecycleService;
  memoryStore: AuraMemoryStore;
  cleanMessage: string;
  historySnapshot: Message[];
  updatedMessagesWithUser: Message[];
  crisisBlocked: boolean;
  longTermMemory: LongTermMemory;
  sendChatFn?: (
    payload: AuraChatRequest,
    options?: SendAuraChatOptions
  ) => Promise<AuraChatResponse>;
  isStillCurrentTurn?: () => boolean;
  onStreamingAnalysis?: (analysis: EmotionalAnalysis) => void;
  onStreamingChunk?: (accumulated: string) => void;
  onInvalidatedMidStream?: () => void;
}): Promise<GuardedAiReplyOutcome> {
  const preCheck = verifyConsentSnapshotForPersonalOp(
    params.consentService,
    params.crisisBlocked
  );
  const initialEpoch = preCheck.snapshot?.consentEpoch;
  const isTurnValidNow = () => {
    if (params.isStillCurrentTurn && !params.isStillCurrentTurn()) return false;
    if (!preCheck.snapshot || initialEpoch === undefined) return false;
    try {
      return params.consentService.isSnapshotFresh(preCheck.snapshot);
    } catch {
      return false;
    }
  };

  const payload = buildNeutralChatRequestPayload(
    params.cleanMessage,
    params.historySnapshot
  );
  const sendChat = params.sendChatFn ?? sendAuraChatMessage;
  let midStreamInvalidated = false;

  const data = await sendChat(payload, {
    onAnalysis: (analysis) => {
      if (!isTurnValidNow()) {
        if (!midStreamInvalidated) {
          midStreamInvalidated = true;
          params.onInvalidatedMidStream?.();
        }
        return;
      }
      params.onStreamingAnalysis?.(analysis);
    },
    onChunk: (accumulated) => {
      if (!isTurnValidNow()) {
        if (!midStreamInvalidated) {
          midStreamInvalidated = true;
          params.onInvalidatedMidStream?.();
        }
        return;
      }
      params.onStreamingChunk?.(accumulated);
    },
  });

  const effectiveCrisis = params.crisisBlocked || Boolean(data.crisisDetected);
  const postCheck = revalidateConsentAfterAwait(
    params.consentService,
    preCheck.snapshot,
    effectiveCrisis
  );

  if (
    !postCheck.fresh ||
    postCheck.staleEpoch ||
    (params.isStillCurrentTurn && !params.isStillCurrentTurn())
  ) {
    return {
      status: "invalidated_by_lifecycle",
      persisted: false,
      postCheck,
    };
  }

  const assistantMsg: Message = {
    role: "assistant",
    text: data.reply,
    time: now(),
  };
  const finalMessages = [...params.updatedMessagesWithUser, assistantMsg];

  let trendEntry: EmotionalTrendEntry | null = null;
  let nextTrends: EmotionalTrendEntry[] | null = null;
  let nextLongTerm: LongTermMemory | null = null;
  let persisted = false;

  const safeText = isSafeForLongTermMemory(params.cleanMessage);
  if (!data.crisisDetected && data.emotionalAnalysis && safeText) {
    trendEntry = createTrendEntryFromAnalysis(data.emotionalAnalysis);
  }

  if (
    postCheck.verifiable &&
    postCheck.canPersistPersonal &&
    !data.crisisDetected &&
    safeText
  ) {
    if (trendEntry) {
      nextTrends = params.memoryStore.saveEmotionalTrend(trendEntry, {
        rawText: params.cleanMessage,
        crisisDetected: false,
      });
    }
    const shortSaved = params.memoryStore.saveShortTermMemory(finalMessages);
    const extracted = extractLongTermMemoryUpdate({
      current: params.longTermMemory,
      userMessage: params.cleanMessage,
      crisisDetected: data.crisisDetected,
    });
    if (extracted !== params.longTermMemory) {
      nextLongTerm = extracted;
      params.memoryStore.saveLongTermMemory(extracted);
    }
    persisted = shortSaved;
  }

  return {
    status: "completed",
    persisted,
    data,
    finalMessages,
    trendEntry,
    nextTrends,
    nextLongTerm,
    postCheck,
  };
}

export function executeGuardedCheckinSave(params: {
  consentService: ConsentLifecycleService;
  memoryStore: AuraMemoryStore;
  mood: string;
  stress: number;
  crisisBlocked: boolean;
  dateIso?: string;
}): {
  persisted: boolean;
  verifiable: boolean;
  consentActive: boolean;
  record: CheckInRecord;
  trendEntry: EmotionalTrendEntry;
  savedCheckIns?: CheckInRecord[];
  savedTrends?: EmotionalTrendEntry[];
} {
  const dateIso = params.dateIso ?? new Date().toISOString();
  const record: CheckInRecord = { date: dateIso, stress: params.stress, mood: params.mood };
  const trendEntry = createTrendEntryFromCheckIn(params.mood, params.stress, dateIso);

  const check = verifyConsentSnapshotForPersonalOp(
    params.consentService,
    params.crisisBlocked
  );
  let writeAllowed = false;
  try {
    const access = params.consentService.assertAccess({
      operation: "write",
      scope: "ai_memory",
      expectedEpoch: check.snapshot?.consentEpoch,
      crisisBlocked: params.crisisBlocked,
    });
    writeAllowed =
      check.verifiable &&
      access.allowed &&
      !access.failClosed &&
      !access.staleEpoch &&
      isVerifiedPersonalWriteAllowed(access.snapshot, params.crisisBlocked);
  } catch {
    writeAllowed = false;
  }

  if (!writeAllowed) {
    return {
      persisted: false,
      verifiable: check.verifiable,
      consentActive: check.canPersistPersonal,
      record,
      trendEntry,
    };
  }

  const savedCheckIns = params.memoryStore.saveCheckIn(record);
  const checkInWriteOk = params.memoryStore.getLastWriteResult()?.ok ?? true;
  const savedTrends = params.memoryStore.saveEmotionalTrend(trendEntry);
  const trendWriteOk = params.memoryStore.getLastWriteResult()?.ok ?? true;
  return {
    persisted: checkInWriteOk && trendWriteOk,
    verifiable: true,
    consentActive: true,
    record,
    trendEntry,
    savedCheckIns,
    savedTrends,
  };
}

export function executeGuardedMissionSync(params: {
  consentService: ConsentLifecycleService;
  dataRepository: DataRepository;
  memoryStore: AuraMemoryStore;
  nextMissions: AdaptiveMission[];
  currentLongTermMemory: LongTermMemory;
  expectedEpoch?: number;
  crisisBlocked: boolean;
}): {
  syncedToMemory: boolean;
  verifiable: boolean;
  consentActive: boolean;
  nextLongTermMemory?: LongTermMemory;
} {
  params.dataRepository.saveMissions(params.nextMissions);

  const check = verifyConsentSnapshotForPersonalOp(
    params.consentService,
    params.crisisBlocked
  );
  let writeAllowed = false;
  try {
    const access = params.consentService.assertAccess({
      operation: "write",
      scope: "ai_memory",
      expectedEpoch: params.expectedEpoch ?? check.snapshot?.consentEpoch,
      crisisBlocked: params.crisisBlocked,
    });
    writeAllowed =
      check.verifiable &&
      access.allowed &&
      !access.failClosed &&
      !access.staleEpoch &&
      isVerifiedPersonalWriteAllowed(access.snapshot, params.crisisBlocked);
  } catch {
    writeAllowed = false;
  }

  if (!writeAllowed) {
    return {
      syncedToMemory: false,
      verifiable: check.verifiable,
      consentActive: check.canPersistPersonal,
    };
  }

  const completedTitles = params.nextMissions
    .filter((m) => m.status === "completata")
    .map((m) => m.title);
  const synced = syncCompletedMissionsToMemory(
    params.currentLongTermMemory,
    completedTitles
  );
  if (synced !== params.currentLongTermMemory) {
    params.memoryStore.saveLongTermMemory(synced);
    return {
      syncedToMemory: true,
      verifiable: true,
      consentActive: true,
      nextLongTermMemory: synced,
    };
  }

  return {
    syncedToMemory: false,
    verifiable: true,
    consentActive: true,
  };
}

export function executeGuardedGrowthGoalsSync(params: {
  consentService: ConsentLifecycleService;
  dataRepository: DataRepository;
  memoryStore: AuraMemoryStore;
  nextGoals: GrowthGoal[];
  currentLongTermMemory: LongTermMemory;
  expectedEpoch?: number;
  crisisBlocked: boolean;
}): {
  syncedToMemory: boolean;
  verifiable: boolean;
  consentActive: boolean;
  nextLongTermMemory?: LongTermMemory;
} {
  params.dataRepository.saveGrowthGoals(params.nextGoals);

  const check = verifyConsentSnapshotForPersonalOp(
    params.consentService,
    params.crisisBlocked
  );
  let writeAllowed = false;
  try {
    const access = params.consentService.assertAccess({
      operation: "write",
      scope: "ai_memory",
      expectedEpoch: params.expectedEpoch ?? check.snapshot?.consentEpoch,
      crisisBlocked: params.crisisBlocked,
    });
    writeAllowed =
      check.verifiable &&
      access.allowed &&
      !access.failClosed &&
      !access.staleEpoch &&
      isVerifiedPersonalWriteAllowed(access.snapshot, params.crisisBlocked);
  } catch {
    writeAllowed = false;
  }

  if (!writeAllowed) {
    return {
      syncedToMemory: false,
      verifiable: check.verifiable,
      consentActive: check.canPersistPersonal,
    };
  }

  const activeTitles = dedupeAndCap(
    params.nextGoals.filter((g) => g.status === "attivo").map((g) => g.title)
  );
  const nextLongTerm: LongTermMemory = {
    ...params.currentLongTermMemory,
    goalsAndStrategies: activeTitles,
    updatedAt: new Date().toISOString(),
  };
  params.memoryStore.saveLongTermMemory(nextLongTerm);
  return {
    syncedToMemory: true,
    verifiable: true,
    consentActive: true,
    nextLongTermMemory: params.memoryStore.getLongTermMemory(),
  };
}

export type GuardedCoordinatorOutcome =
  | {
      status: "invalidated_by_lifecycle";
      persisted: false;
      postCheck: ConsentPostAwaitCheckResult;
    }
  | {
      status: "stream_gemini";
      routed: ChatCognitiveRouteOutcome;
      postCheck: ConsentPostAwaitCheckResult;
    }
  | {
      status: "direct";
      routed: ChatCognitiveRouteOutcome;
      persisted: boolean;
      finalMessages: Message[];
      postCheck: ConsentPostAwaitCheckResult;
    };

export async function executeGuardedCoordinatorTurn(params: {
  coordinator: CognitiveCoordinator;
  consentService: ConsentLifecycleService;
  memoryStore: AuraMemoryStore;
  cleanInput: string;
  nextMessagesWithUser: Message[];
  crisisBlocked: boolean;
  activeTab: string;
  isStillCurrentTurn?: () => boolean;
}): Promise<GuardedCoordinatorOutcome> {
  const preCheck = verifyConsentSnapshotForPersonalOp(
    params.consentService,
    params.crisisBlocked
  );

  const routed = await routeChatMessageWithCoordinator(params.coordinator, {
    input: params.cleanInput,
    consentEnabled: preCheck.canPersistPersonal,
    crisisBlocked: params.crisisBlocked,
    sessionContext: {
      activeTab: params.activeTab,
    },
  });

  const postCheck = revalidateConsentAfterAwait(
    params.consentService,
    preCheck.snapshot,
    params.crisisBlocked || Boolean(routed.crisisDetected)
  );

  if (
    !postCheck.fresh ||
    postCheck.staleEpoch ||
    (params.isStillCurrentTurn && !params.isStillCurrentTurn())
  ) {
    return {
      status: "invalidated_by_lifecycle",
      persisted: false,
      postCheck,
    };
  }

  if (routed.mode === "stream_gemini") {
    return {
      status: "stream_gemini",
      routed,
      postCheck,
    };
  }

  const previousAssistantMessages = params.nextMessagesWithUser
    .filter((m) => m.role === "assistant")
    .map((m) => m.text);
  const replyText =
    formatConversationalCognitiveResponse({
      outcome: routed,
      userInput: params.cleanInput,
      previousAssistantMessages,
    }) ??
    routed.reply ??
    routed.result.summary;
  const assistantMsg: Message = { role: "assistant", text: replyText, time: now() };
  const finalMessages = [...params.nextMessagesWithUser, assistantMsg];

  let persisted = false;
  if (
    postCheck.verifiable &&
    postCheck.canPersistPersonal &&
    !routed.crisisDetected &&
    isSafeForLongTermMemory(params.cleanInput)
  ) {
    persisted = params.memoryStore.saveShortTermMemory(finalMessages);
  }

  return {
    status: "direct",
    routed,
    persisted,
    finalMessages,
    postCheck,
  };
}

export async function executeGuardedConfirmAction(params: {
  coordinator: CognitiveCoordinator;
  consentService: ConsentLifecycleService;
  action: PendingCognitiveAction;
  crisisBlocked: boolean;
  isStillCurrentTurn?: () => boolean;
}): Promise<
  | {
      status: "invalidated_by_lifecycle";
      postCheck: ConsentPostAwaitCheckResult;
    }
  | {
      status: "completed";
      routed: ChatCognitiveRouteOutcome;
      postCheck: ConsentPostAwaitCheckResult;
    }
> {
  const preCheck = verifyConsentSnapshotForPersonalOp(
    params.consentService,
    params.crisisBlocked
  );

  const routed = await routeChatMessageWithCoordinator(params.coordinator, {
    input: params.action.originalInput,
    consentEnabled: preCheck.canPersistPersonal,
    crisisBlocked: params.crisisBlocked,
    approvedOperationIds: [params.action.operationId],
    explicitSteps: params.action.explicitSteps,
  });

  const postCheck = revalidateConsentAfterAwait(
    params.consentService,
    preCheck.snapshot,
    params.crisisBlocked || Boolean(routed.crisisDetected)
  );

  if (
    !postCheck.fresh ||
    postCheck.staleEpoch ||
    (params.isStillCurrentTurn && !params.isStillCurrentTurn())
  ) {
    return {
      status: "invalidated_by_lifecycle",
      postCheck,
    };
  }

  return {
    status: "completed",
    routed,
    postCheck,
  };
}

export interface AppBootRecoveryFeedback {
  status:
    | "verifying"
    | "verified"
    | "recovered"
    | "blocked"
    | "unavailable"
    | "corrupted"
    | "timeout"
    | "error";
  gateStatus: BootProtectionGateStatus;
  recoveryStatus?: RecoveryOutcomeStatus;
  message: string;
  migratedConsentGoalsCount: number;
}

export interface AppOperationalDeletionFeedback {
  variant: "pending" | "success" | "warning" | "error";
  title: string;
  message: string;
  result?: OperationalDeletionResult;
}

export function buildAppOperationalDeletionFeedback(
  result: OperationalDeletionResult
): AppOperationalDeletionFeedback {
  const assessment = result.protectionAssessment;
  const level = assessment?.level ?? result.protectionLevel ?? "none";
  const durable = assessment?.durableGuarantee ?? result.durableGuarantee ?? false;

  if (result.status === "completed" && result.deletedLocal && durable) {
    return {
      variant: "success",
      title: "Dati operativi eliminati definitivamente",
      message: `${
        result.message ?? "Dati operativi e mirror rimossi."
      } Protezione anti-resurrezione attiva (${level}).`,
      result,
    };
  }

  if (result.status === "partial_failure" && result.deletedLocal && !durable) {
    return {
      variant: "warning",
      title: "Eliminazione solo in sessione corrente (protezione runtime_only)",
      message: `${
        result.message ??
        "Dati locali eliminati per la sessione corrente, ma nessun tombstone persistente è stato salvato."
      } Senza supporto durevole la protezione non è garantita dopo un riavvio completo.`,
      result,
    };
  }

  if (result.status === "partial_failure" && result.deletedLocal) {
    const extraErrors = result.errors.length > 0 ? ` Dettagli: ${result.errors.join("; ")}` : "";
    return {
      variant: "warning",
      title: "Eliminazione completata con avviso parziale",
      message: `${
        result.message ?? "Dati locali rimossi, ma aggiornamento sul mirror IndexedDB parzialmente fallito."
      } Protezione: ${level}.${extraErrors}`,
      result,
    };
  }

  if (result.status === "partial_failure") {
    const extraErrors = result.errors.length > 0 ? ` Dettagli: ${result.errors.join("; ")}` : "";
    return {
      variant: "error",
      title: "Cancellazione parziale o incompleta",
      message: `${
        result.message ?? "La cancellazione locale non è stata completata su tutte le chiavi."
      } Livello protezione: ${level}.${extraErrors}`,
      result,
    };
  }

  const extraErrors = result.errors.length > 0 ? ` Dettagli: ${result.errors.join("; ")}` : "";
  return {
    variant: "error",
    title: result.status === "blocked" ? "Eliminazione bloccata" : "Eliminazione non completata",
    message: `${
      result.message ?? "Impossibile eliminare i dati operativi."
    } Livello protezione: ${level}.${extraErrors}`,
    result,
  };
}

export async function executeAppBootVerification(params: {
  dataRepository: DataRepository;
  consentService: ConsentLifecycleService;
  memoryStore: AuraMemoryStore;
  crisisBlocked: boolean;
  timeoutMs?: number;
  isCancelled?: () => boolean;
  isDeletingOperational?: () => boolean;
  onApplySnapshot?: (snapshot: OperationalDataSnapshot) => void;
  onBootFeedback?: (feedback: AppBootRecoveryFeedback) => void;
}): Promise<AppBootRecoveryFeedback> {
  const timeoutMs =
    typeof params.timeoutMs === "number" && params.timeoutMs > 0 ? params.timeoutMs : 4500;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let timedOut = false;

  const verifyPromise = params.dataRepository.ensureBootRecoveryVerifiedAsync();
  const timeoutPromise = new Promise<"__BOOT_VERIFY_TIMEOUT__">((resolve) => {
    timerId = setTimeout(() => {
      timedOut = true;
      resolve("__BOOT_VERIFY_TIMEOUT__");
    }, timeoutMs);
  });

  try {
    const raceResult = await Promise.race([verifyPromise, timeoutPromise]);
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }

    if (params.isCancelled?.() || params.isDeletingOperational?.()) {
      const gateNow = params.dataRepository.getBootProtectionGateReport();
      return {
        status: gateNow.blocked ? "blocked" : "verified",
        gateStatus: gateNow.status,
        message: "Verifica boot annullata prima dell'applicazione stato.",
        migratedConsentGoalsCount: 0,
      };
    }

    if (timedOut || raceResult === "__BOOT_VERIFY_TIMEOUT__") {
      const gate = params.dataRepository.getBootProtectionGateReport();
      const timeoutFeedback: AppBootRecoveryFeedback = {
        status: "timeout",
        gateStatus: gate.status,
        message:
          "Verifica asincrona della protezione dati in timeout: migrazione legacy e recupero da backup bloccati in modalità fail-closed.",
        migratedConsentGoalsCount: 0,
      };
      params.onBootFeedback?.(timeoutFeedback);
      return timeoutFeedback;
    }

    const { gateReport, recoveryResult } = raceResult;
    const recoveryBlockedOrFailed =
      recoveryResult !== null &&
      (recoveryResult.status === "blocked_by_tombstone" ||
        recoveryResult.status === "mirror_unavailable" ||
        recoveryResult.status === "validation_error" ||
        recoveryResult.status === "concurrent_mutation_conflict" ||
        recoveryResult.status === "storage_write_failed");

    let migratedConsentGoalsCount = 0;
    const canProceedWithVerifiedMigrations =
      gateReport.safeToLoad &&
      gateReport.legacyMigrationAllowed &&
      !recoveryBlockedOrFailed &&
      params.dataRepository.getLocalTombstoneState().status === "missing" &&
      params.dataRepository.getDeletionGuardStatus() === "inactive";

    let finalSnapshot = params.dataRepository.loadSnapshot();

    if (canProceedWithVerifiedMigrations && finalSnapshot.growthGoals.length === 0) {
      const consentCheck = verifyConsentSnapshotForPersonalOp(
        params.consentService,
        params.crisisBlocked
      );
      if (consentCheck.verifiable && consentCheck.canPersistPersonal) {
        const legacyTitles = params.memoryStore.getLongTermMemory().goalsAndStrategies;
        const migratedFromTitles = legacyTitles
          .map((t) => createGrowthGoal({ title: t }))
          .filter((g): g is GrowthGoal => g !== null);
        if (migratedFromTitles.length > 0) {
          params.dataRepository.persistSnapshot(
            {
              ...finalSnapshot,
              growthGoals: migratedFromTitles,
            },
            "migration"
          );
          if (params.dataRepository.getLastWriteResult()?.ok) {
            migratedConsentGoalsCount = migratedFromTitles.length;
            finalSnapshot = params.dataRepository.loadSnapshot();
          }
        }
      }
    }

    if (params.isCancelled?.() || params.isDeletingOperational?.()) {
      return {
        status: gateReport.blocked ? "blocked" : "verified",
        gateStatus: gateReport.status,
        recoveryStatus: recoveryResult?.status,
        message: "Verifica boot annullata prima dell'applicazione stato.",
        migratedConsentGoalsCount,
      };
    }

    params.onApplySnapshot?.(finalSnapshot);

    const refreshedGate = params.dataRepository.getBootProtectionGateReport();
    let feedbackStatus: AppBootRecoveryFeedback["status"] = "verified";
    let feedbackMessage = refreshedGate.reason;

    if (refreshedGate.status === "protection_corrupted") {
      feedbackStatus = "corrupted";
    } else if (refreshedGate.status === "protection_unavailable") {
      feedbackStatus = "unavailable";
    } else if (refreshedGate.status === "protection_unknown") {
      feedbackStatus = "unavailable";
    } else if (
      refreshedGate.status === "blocked_by_tombstone" ||
      refreshedGate.status === "blocked_by_guard" ||
      recoveryResult?.status === "blocked_by_tombstone"
    ) {
      feedbackStatus = "blocked";
      feedbackMessage = recoveryResult?.message ?? refreshedGate.reason;
    } else if (
      recoveryResult?.status === "recovered_from_mirror" ||
      recoveryResult?.status === "recovered_from_backup"
    ) {
      feedbackStatus = "recovered";
      feedbackMessage = recoveryResult.message ?? refreshedGate.reason;
    } else if (recoveryResult?.status === "validation_error") {
      feedbackStatus = "corrupted";
      feedbackMessage = recoveryResult.message ?? refreshedGate.reason;
    }

    const feedback: AppBootRecoveryFeedback = {
      status: feedbackStatus,
      gateStatus: refreshedGate.status,
      recoveryStatus: recoveryResult?.status,
      message: feedbackMessage,
      migratedConsentGoalsCount,
    };
    params.onBootFeedback?.(feedback);
    return feedback;
  } catch (error) {
    if (timerId !== null) {
      clearTimeout(timerId);
    }
    const gate = params.dataRepository.getBootProtectionGateReport();
    const errFeedback: AppBootRecoveryFeedback = {
      status: "error",
      gateStatus: gate.status,
      message:
        error instanceof Error
          ? error.message
          : "Errore imprevisto durante la verifica di avvio della persistenza.",
      migratedConsentGoalsCount: 0,
    };
    if (!params.isCancelled?.() && !params.isDeletingOperational?.()) {
      params.onBootFeedback?.(errFeedback);
    }
    return errFeedback;
  }
}

export async function executeAppOperationalDeletion(params: {
  dataRepository: DataRepository;
  isInFlight: () => boolean;
  setInFlight: (active: boolean) => void;
  isMounted?: () => boolean;
  onApplySnapshot?: (snapshot: OperationalDataSnapshot) => void;
  onFeedback?: (feedback: AppOperationalDeletionFeedback) => void;
}): Promise<OperationalDeletionResult | null> {
  if (params.isInFlight()) {
    return null;
  }
  params.setInFlight(true);
  params.onFeedback?.({
    variant: "pending",
    title: "Eliminazione in corso",
    message:
      "Rimozione dei dati operativi e registrazione della protezione tombstone in locale e IndexedDB...",
  });

  try {
    const result = await params.dataRepository.deleteOperationalDataAsync(true);
    if (params.isMounted && !params.isMounted()) {
      return result;
    }
    const verifiedSnapshot = params.dataRepository.loadSnapshot();
    params.onApplySnapshot?.(verifiedSnapshot);
    params.onFeedback?.(buildAppOperationalDeletionFeedback(result));
    return result;
  } catch (error) {
    if (!params.isMounted || params.isMounted()) {
      params.onApplySnapshot?.(params.dataRepository.loadSnapshot());
      params.onFeedback?.({
        variant: "error",
        title: "Errore imprevisto durante l'eliminazione",
        message:
          error instanceof Error
            ? error.message
            : "Errore imprevisto durante l'eliminazione dei dati operativi.",
      });
    }
    return null;
  } finally {
    params.setInFlight(false);
  }
}

function createLocalRecentOperationalRefStorage(): RecentOperationalRefStoragePort {
  return {
    load() {
      try {
        if (typeof window === "undefined" || !window.localStorage) return null;
        return window.localStorage.getItem(OPERATIONAL_RECENT_REF_STORAGE_KEY);
      } catch {
        return null;
      }
    },
    save(serialized: string) {
      try {
        if (typeof window === "undefined" || !window.localStorage) return;
        window.localStorage.setItem(OPERATIONAL_RECENT_REF_STORAGE_KEY, serialized);
      } catch {
        // Fail-closed: nessun impatto sui dati operativi primari.
      }
    },
    clear() {
      try {
        if (typeof window === "undefined" || !window.localStorage) return;
        window.localStorage.removeItem(OPERATIONAL_RECENT_REF_STORAGE_KEY);
      } catch {
        // Fail-closed: nessun impatto sui dati operativi primari.
      }
    },
  };
}

export default function App() {
  const memoryStore = useMemo(() => new AuraMemoryStore(), []);
  const experienceGraph = useMemo(() => new ExperienceGraphEngine(), []);
  const consentService = useMemo(
    () =>
      getConsentLifecycleService({
        memoryStore,
        experienceGraph,
      }),
    [memoryStore, experienceGraph]
  );

  const initialConsentAllowed = useMemo(
    () => verifyConsentSnapshotForPersonalOp(consentService, false).canPersistPersonal,
    [consentService]
  );

  const [consent, setConsent] = useState<boolean>(initialConsentAllowed);
  const [longTermMemory, setLongTermMemory] = useState<LongTermMemory>(() =>
    initialConsentAllowed
      ? memoryStore.getLongTermMemory()
      : createEmptyLongTermMemory()
  );
  const [checkIns, setCheckIns] = useState<CheckInRecord[]>(() =>
    initialConsentAllowed ? memoryStore.getCheckIns() : []
  );
  const [emotionalTrends, setEmotionalTrends] = useState<EmotionalTrendEntry[]>(() =>
    initialConsentAllowed ? memoryStore.getEmotionalTrends() : []
  );

  const dataRepository = useMemo(() => new DataRepository(), []);
  const cognitiveCoordinator = useMemo(
    () =>
      new CognitiveCoordinator(
        { repository: dataRepository, memoryStore },
        undefined,
        consentService
      ),
    [dataRepository, memoryStore, consentService]
  );
  const [pendingCognitiveAction, setPendingCognitiveAction] =
    useState<PendingCognitiveAction | null>(null);
  const recentOperationalRefStorage = useMemo(
    () => createLocalRecentOperationalRefStorage(),
    []
  );
  const v2ChatOrchestrator = useMemo(
    () =>
      new ConversationalV2ChatOrchestrator(undefined, {
        recentRefStorage: recentOperationalRefStorage,
      }),
    [recentOperationalRefStorage]
  );
  const [v2PendingProposals, setV2PendingProposals] = useState<
    ConversationalV2PendingProposalEntry[]
  >([]);
  const [bootRecoveryCompleted, setBootRecoveryCompleted] = useState(false);
  const bootRecoveryCompletedRef = useRef(false);
  const bootRecoveryPromiseRef = useRef<Promise<AppBootRecoveryFeedback> | null>(null);
  const [bootGateStatus, setBootGateStatus] = useState<BootProtectionGateStatus>(() =>
    dataRepository.getBootProtectionGateReport().status
  );
  const [operationalSnapshotMeta, setOperationalSnapshotMeta] = useState<
    Pick<
      OperationalDataSnapshot,
      "schemaVersion" | "updatedAt" | "revision" | "legacyMigrationCompleted" | "preferences"
    >
  >(() => {
    const snap = dataRepository.loadSnapshot();
    return {
      schemaVersion: snap.schemaVersion,
      updatedAt: snap.updatedAt,
      revision: snap.revision,
      legacyMigrationCompleted: snap.legacyMigrationCompleted,
      preferences: snap.preferences,
    };
  });
  const [tab, setTab] = useState<"overview" | "chat" | "missions" | "planning" | "proactive" | "orchestration" | "datacenter" | "progress">("overview");
  const [plans, setPlans] = useState<PersonalPlan[]>(() =>
    dataRepository.getPlans().map((p) => detectOverdueTasks(p))
  );
  const [messages, setMessages] = useState<Message[]>(() => {
    if (!initialConsentAllowed) return createInitialMessages();
    const restored = memoryStore.getShortTermMemory().messages;
    return restored.length > 0 ? restored : createInitialMessages();
  });
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [streamingReply, setStreamingReply] = useState("");
  const [latestAnalysis, setLatestAnalysis] = useState<EmotionalAnalysis | null>(null);
  const [chatError, setChatError] = useState<string | null>(null);
  const [lastFailedMessage, setLastFailedMessage] = useState<string | null>(null);
  const [stress, setStress] = useState<number>(() => {
    if (!initialConsentAllowed) return 5;
    const saved = memoryStore.getCheckIns();
    return saved.length > 0 ? saved[saved.length - 1].stress : 5;
  });
  const [mood, setMood] = useState<string>(() => {
    if (!initialConsentAllowed) return "Così così";
    const saved = memoryStore.getCheckIns();
    return saved.length > 0 ? saved[saved.length - 1].mood : "Così così";
  });
  const [missions, setMissions] = useState<AdaptiveMission[]>(() =>
    dataRepository.getMissions()
  );
  const [growthGoals, setGrowthGoals] = useState<GrowthGoal[]>(() =>
    dataRepository.getGrowthGoals()
  );
  const [bootRecoveryFeedback, setBootRecoveryFeedback] =
    useState<AppBootRecoveryFeedback | null>(null);
  const [operationalDeletionFeedback, setOperationalDeletionFeedback] =
    useState<AppOperationalDeletionFeedback | null>(null);
  const [insightsResult, setInsightsResult] = useState<PersonalInsightsResult | null>(null);
  const [generatingInsights, setGeneratingInsights] = useState(false);
  const [availableMinutes, setAvailableMinutes] = useState<number>(10);
  const [energyLevel, setEnergyLevel] = useState<EnergyLevel>("media");
  const [generatingMissions, setGeneratingMissions] = useState(false);
  const [missionPreferencePrompt, setMissionPreferencePrompt] = useState<string | null>(null);
  const [missionNotice, setMissionNotice] = useState<string | null>(null);
  const [sessionCrisisBlocked, setSessionCrisisBlocked] = useState(false);
  const [showSettings, setShowSettings] = useState(false);
  const [authUser, setAuthUser] = useState<AuraAuthUser | null>(null);
  const [authBusy, setAuthBusy] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const voiceEngine = useMemo(() => new AuraVoiceEngine(), []);
  const voiceCapabilities = useMemo(() => voiceEngine.getCapabilities(), [voiceEngine]);
  const [voiceModeEnabled, setVoiceModeEnabled] = useState(false);
  const [autoSpeakResponses, setAutoSpeakResponses] = useState(true);
  const [recognitionStatus, setRecognitionStatus] = useState<VoiceRecognitionStatus>(() =>
    voiceCapabilities.speechRecognitionSupported ? "idle" : "unsupported"
  );
  const [synthesisStatus, setSynthesisStatus] = useState<VoiceSynthesisStatus>(() =>
    voiceCapabilities.speechSynthesisSupported ? "idle" : "unsupported"
  );
  const [interimTranscript, setInterimTranscript] = useState("");
  const [voiceNotice, setVoiceNotice] = useState<string | null>(null);
  const [turnTaking, setTurnTaking] = useState<TurnTakingSnapshot>(() =>
    voiceEngine.getTurnTakingSnapshot()
  );
  const handsFreeManager = useMemo(
    () => new HandsFreeSessionManager(voiceEngine),
    [voiceEngine]
  );
  const [handsFree, setHandsFree] = useState<HandsFreeSnapshot>(() =>
    handsFreeManager.getHandsFreeSnapshot()
  );
  const [status, setStatus] = useState("SISTEMA ONLINE");
  const bottomRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef(input);
  inputRef.current = input;
  const missionsRef = useRef(missions);
  missionsRef.current = missions;
  const growthGoalsRef = useRef(growthGoals);
  growthGoalsRef.current = growthGoals;
  const plansRef = useRef(plans);
  plansRef.current = plans;
  const activeTurnTokenRef = useRef(0);
  const isMountedRef = useRef(true);
  const deletingOperationalRef = useRef(false);
  const sessionCrisisBlockedRef = useRef(sessionCrisisBlocked);
  sessionCrisisBlockedRef.current = sessionCrisisBlocked;
  const lastObservedEpochRef = useRef(consentService.getSnapshot().consentEpoch);
  const sendMessageRef = useRef<(value?: string) => Promise<void>>(async () => {});
  const showSettingsRef = useRef(showSettings);
  showSettingsRef.current = showSettings;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const backendResolution = useMemo(() => resolveAuraBackendBaseUrl(), []);
  const backendUnconfiguredOnDevice =
    backendResolution.status === "missing_backend_url" ||
    backendResolution.status === "invalid_backend_url";

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) return;
    let cancelled = false;
    void getAuthenticatedUser()
      .then((user) => {
        if (!cancelled) setAuthUser(user);
      })
      .catch(() => {
        if (!cancelled) setAuthError("Non è stato possibile verificare la sessione Google su questo dispositivo.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const handleGoogleSignIn = async () => {
    if (!Capacitor.isNativePlatform() || authBusy) return;
    setAuthBusy(true);
    setAuthError(null);
    try {
      const user = await signInWithGoogle();
      setAuthUser(user);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Accesso Google non riuscito. Riprova.");
    } finally {
      setAuthBusy(false);
    }
  };

  const handleAuraSignOut = async () => {
    if (!Capacitor.isNativePlatform() || authBusy) return;
    setAuthBusy(true);
    setAuthError(null);
    try {
      await signOutFromAura();
      setAuthUser(null);
    } catch (error) {
      setAuthError(error instanceof Error ? error.message : "Non è stato possibile uscire dall'account.");
    } finally {
      setAuthBusy(false);
    }
  };

  useEffect(() => {
    isMountedRef.current = true;
    let cancelled = false;

    const bootPromise = executeAppBootVerification({
      dataRepository,
      consentService,
      memoryStore,
      crisisBlocked: sessionCrisisBlockedRef.current,
      isCancelled: () => cancelled || !isMountedRef.current,
      isDeletingOperational: () => deletingOperationalRef.current,
      onApplySnapshot: (snap) => {
        if (cancelled || !isMountedRef.current || deletingOperationalRef.current) return;
        const nextPlans = snap.plans.map((p) => detectOverdueTasks(p));
        plansRef.current = nextPlans;
        missionsRef.current = snap.missions;
        growthGoalsRef.current = snap.growthGoals;
        setPlans(nextPlans);
        setMissions(snap.missions);
        setGrowthGoals(snap.growthGoals);
        setOperationalSnapshotMeta({
          schemaVersion: snap.schemaVersion,
          updatedAt: snap.updatedAt,
          revision: snap.revision,
          legacyMigrationCompleted: snap.legacyMigrationCompleted,
          preferences: snap.preferences,
        });
      },
      onBootFeedback: (feedback) => {
        if (cancelled || !isMountedRef.current) return;
        setBootRecoveryFeedback(feedback);
        const gateNow = dataRepository.getBootProtectionGateReport();
        setBootGateStatus(gateNow.status);
        const ready =
          feedback.status !== "timeout" &&
          feedback.status !== "error" &&
          gateNow.status !== "protection_unknown" &&
          gateNow.status !== "protection_unavailable" &&
          gateNow.status !== "protection_corrupted";
        bootRecoveryCompletedRef.current = ready;
        setBootRecoveryCompleted(ready);
        if (ready && !deletingOperationalRef.current) {
          v2ChatOrchestrator.hydrateRecentVerifiedEntity(dataRepository, {
            bootRecoveryCompleted: true,
          });
        }
      },
    });
    bootRecoveryPromiseRef.current = bootPromise;

    return () => {
      cancelled = true;
      isMountedRef.current = false;
    };
  }, [dataRepository, consentService, memoryStore]);

  useEffect(() => {
    if (!Capacitor.isNativePlatform()) {
      return;
    }

    let disposed = false;
    const handles: PluginListenerHandle[] = [];

    const registerNativeListeners = async () => {
      try {
        const backHandle = await CapacitorApp.addListener("backButton", ({ canGoBack }) => {
          if (disposed || !isMountedRef.current) return;
          const action = resolveAndroidBackAction({
            showSettings: showSettingsRef.current,
            activeTab: tabRef.current,
            canGoBack,
          });
          if (action.type === "close_settings") {
            setShowSettings(false);
          } else if (action.type === "navigate_overview") {
            setTab("overview");
          } else if (action.type === "browser_back" && typeof window !== "undefined") {
            window.history.back();
          } else {
            void CapacitorApp.exitApp();
          }
        });
        if (disposed) {
          await backHandle.remove();
        } else {
          handles.push(backHandle);
        }

        const stateHandle = await CapacitorApp.addListener("appStateChange", ({ isActive }) => {
          if (disposed || !isMountedRef.current) return;
          if (!isActive) {
            handsFreeManager.handleVisibilityHidden();
            return;
          }
          void handleNativeForegroundResume({
            getGateStatus: () => dataRepository.getBootProtectionGateReport().status,
            runBootVerification: async () => {
              await executeAppBootVerification({
                dataRepository,
                consentService,
                memoryStore,
                crisisBlocked: sessionCrisisBlockedRef.current,
                isCancelled: () => disposed || !isMountedRef.current,
                isDeletingOperational: () => deletingOperationalRef.current,
                onApplySnapshot: (snap) => {
                  if (disposed || !isMountedRef.current || deletingOperationalRef.current) return;
                  applyOperationalSnapshotToState(snap);
                },
                onBootFeedback: (feedback) => {
                  if (disposed || !isMountedRef.current) return;
                  setBootRecoveryFeedback(feedback);
                },
              });
            },
            refreshConsentState: () => {
              const snap = consentService.getSnapshot();
              const aiOn =
                snap.storageAvailable === true &&
                !snap.corrupted &&
                !snap.aiMemoryCorrupted &&
                snap.consentState.aiMemoryConsent === true;
              setConsent(aiOn);
            },
            syncOperationalState: () => {
              if (!deletingOperationalRef.current) {
                syncOperationalStateFromRepository();
              }
            },
          });
          if (backendResolution.status === "configured_https") {
            void checkAuraBackendHealth();
          }
        });
        if (disposed) {
          await stateHandle.remove();
        } else {
          handles.push(stateHandle);
        }
      } catch {
        // Ignore if native bridge plugin is unavailable
      }
    };

    void registerNativeListeners();

    return () => {
      disposed = true;
      for (const h of handles) {
        void h.remove();
      }
    };
  }, [dataRepository, consentService, memoryStore, handsFreeManager, backendResolution.status]);

  useEffect(() => {
    const unsub = consentService.subscribe((nextSnap) => {
      const aiOn =
        nextSnap.storageAvailable === true &&
        !nextSnap.corrupted &&
        !nextSnap.aiMemoryCorrupted &&
        nextSnap.consentState.aiMemoryConsent === true;
      const epochChanged = nextSnap.consentEpoch !== lastObservedEpochRef.current;
      lastObservedEpochRef.current = nextSnap.consentEpoch;
      setConsent(aiOn);
      if (!aiOn || epochChanged) {
        activeTurnTokenRef.current += 1;
      }
      if (!aiOn) {
        voiceEngine.cancelProgressiveResponse(setSynthesisStatus);
        voiceEngine.notifyProcessingEnd();
        setStreamingReply("");
        setLongTermMemory(createEmptyLongTermMemory());
        setInsightsResult(null);
        setEmotionalTrends([]);
        setLatestAnalysis(null);
        setCheckIns([]);
      }
    });
    const detachStorage = consentService.attachWindowStorageListener();
    return () => {
      unsub();
      detachStorage();
    };
  }, [consentService, voiceEngine]);

  useEffect(() => {
    handsFreeManager.setCallbacks({
      onSnapshotChange: (snap) => {
        setHandsFree(snap);
        if (snap.lastNotice) {
          setVoiceNotice(snap.lastNotice);
        }
      },
      onRecognitionStatus: setRecognitionStatus,
      onSynthesisStatus: setSynthesisStatus,
      onTranscriptUpdate: (combined, interim) => {
        setInput(combined);
        setInterimTranscript(interim);
      },
      onSubmitTurn: (transcript) => {
        void sendMessageRef.current(transcript);
      },
    });

    voiceEngine.setTurnTakingCallbacks({
      onStateChange: (snapshot) => {
        setTurnTaking(snapshot);
        handsFreeManager.syncFromTurnTaking(snapshot);
      },
      onTurnEnd: (reason) => {
        setInterimTranscript("");
        if (reason === "long_pause") {
          if (handsFreeManager.getHandsFreeSnapshot().enabled && inputRef.current.trim()) {
            handsFreeManager.handleUserTurn(inputRef.current);
          } else {
            setVoiceNotice("Pausa rilevata: puoi rivedere il testo o inviarlo a AURA.");
          }
        } else if (reason === "max_timeout") {
          setVoiceNotice("Ascolto concluso per inattività. Puoi modificare o inviare il testo.");
        }
        setStatus("SISTEMA ONLINE");
      },
    });

    const onVisibilityChange = () => {
      if (document.hidden) {
        handsFreeManager.handleVisibilityHidden();
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      handsFreeManager.disableHandsFree();
      voiceEngine.dispose();
    };
  }, [voiceEngine, handsFreeManager]);

  useEffect(() => { bottomRef.current?.scrollIntoView({ behavior: "smooth" }); }, [messages, streamingReply, tab]);
  const listening = recognitionStatus === "listening";
  const speaking = synthesisStatus === "speaking";
  const latestAssistantReply = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      if (messages[i].role === "assistant") return messages[i].text;
    }
    return null;
  }, [messages]);
  const completed = missions.filter((m) => m.status === "completata").length;
  const activeMissionCount = missions.filter(
    (m) => m.status === "proposta" || m.status === "accettata" || m.status === "completata"
  ).length;
  const missionProgressPct =
    activeMissionCount > 0 ? Math.round((completed / activeMissionCount) * 100) : 0;
  const activeGoals = useMemo(
    () =>
      dedupeAndCap([
        ...growthGoals.filter((g) => g.status === "attivo").map((g) => g.title),
        ...(consent ? longTermMemory.goalsAndStrategies : []),
      ]),
    [growthGoals, consent, longTermMemory.goalsAndStrategies]
  );
  const stressHistory = checkIns.map((c) => c.stress);
  const stressLabel = stress <= 3 ? "Basso" : stress <= 6 ? "Moderato" : "Elevato";
  const stressColor = stress <= 3 ? "mint" : stress <= 6 ? "amber" : "rose";

  function handleToggleVoiceMode(enabled: boolean) {
    voiceEngine.setVoiceModeEnabled(enabled, {
      onRecognitionStatus: setRecognitionStatus,
      onSynthesisStatus: setSynthesisStatus,
    });
    setVoiceModeEnabled(enabled);
    if (!enabled) {
      setInterimTranscript("");
      setVoiceNotice(null);
      setStatus("SISTEMA ONLINE");
    }
  }

  function handleToggleAutoSpeak(enabled: boolean) {
    voiceEngine.setAutoSpeakResponses(enabled);
    setAutoSpeakResponses(enabled);
  }

  function speakText(text: string, force = false) {
    if (!force && (!voiceModeEnabled || !autoSpeakResponses)) return;
    setVoiceNotice(null);
    voiceEngine.speakReply(text, {
      force,
      callbacks: {
        onStatusChange: setSynthesisStatus,
        onError: (err) => setVoiceNotice(err.message),
      },
    });
  }

  function startListening() {
    if (!voiceModeEnabled) {
      voiceEngine.setVoiceModeEnabled(true);
      setVoiceModeEnabled(true);
    }
    setTab("chat");
    setVoiceNotice(null);
    setInterimTranscript("");
    const started = voiceEngine.startListening(
      {
        onSynthesisStatus: setSynthesisStatus,
        onStatusChange: (next) => {
          setRecognitionStatus(next);
          setStatus(next === "listening" ? "TI STO ASCOLTANDO" : "SISTEMA ONLINE");
        },
        onTranscript: (payload) => {
          setInterimTranscript(payload.interimTranscript);
          setInput(payload.combinedTranscript);
        },
        onError: (err) => {
          setInterimTranscript("");
          setVoiceNotice(err.message);
          setStatus("SISTEMA ONLINE");
        },
      },
      input
    );
    if (!started) {
      setStatus("SISTEMA ONLINE");
    }
  }

  function stopListening() {
    voiceEngine.stopListening(setRecognitionStatus);
    setInterimTranscript("");
    setStatus("SISTEMA ONLINE");
  }

  function handlePauseSpeaking() {
    voiceEngine.pauseSpeaking(setSynthesisStatus);
  }

  function handleResumeSpeaking() {
    voiceEngine.resumeSpeaking(setSynthesisStatus);
  }

  function handleStopSpeaking() {
    voiceEngine.stopSpeaking(setSynthesisStatus);
  }

  function handleInterruptVoice() {
    voiceEngine.interruptAura({
      onSynthesisStatus: setSynthesisStatus,
      onRecognitionStatus: setRecognitionStatus,
    });
    setInterimTranscript("");
    setVoiceNotice("Riproduzione interrotta. Puoi parlare o scrivere quando vuoi.");
    setStatus("SISTEMA ONLINE");
  }

  function handleToggleHandsFree(enabled: boolean) {
    if (enabled) {
      setTab("chat");
      setVoiceModeEnabled(true);
      setAutoSpeakResponses(true);
      handsFreeManager.enableHandsFree();
      handsFreeManager.startHandsFreeSession(input);
    } else {
      handsFreeManager.disableHandsFree();
      setInterimTranscript("");
      setStatus("SISTEMA ONLINE");
    }
  }

  function handleStopHandsFree() {
    handsFreeManager.stopHandsFreeSession("Sessione vivavoce interrotta dall'utente.");
    setInterimTranscript("");
    setStatus("SISTEMA ONLINE");
  }

  function handleUpdateTurnConfig(partial: Partial<TurnTakingConfig>) {
    voiceEngine.setTurnTakingConfig(partial);
  }

  async function requestAiReply(
    cleanMessage: string,
    historySnapshot: Message[],
    updatedMessagesWithUser: Message[],
    turnToken?: number
  ) {
    const myTurnToken =
      turnToken !== undefined ? turnToken : ++activeTurnTokenRef.current;
    setBusy(true);
    voiceEngine.notifyProcessingStart();
    setStreamingReply("");
    setChatError(null);
    setStatus("AURA STA ELABORANDO");

    let sawSpeakingInTurn = false;
    const progressiveEnabled = voiceEngine.startProgressiveResponse({
      onStatusChange: (nextStatus) => {
        setSynthesisStatus(nextStatus);
        if (nextStatus === "speaking") {
          sawSpeakingInTurn = true;
        } else if (nextStatus === "idle" && sawSpeakingInTurn) {
          sawSpeakingInTurn = false;
          if (handsFreeManager.getHandsFreeSnapshot().enabled) {
            handsFreeManager.resumeListeningAfterResponse();
          }
        }
      },
      onError: (err) => {
        setVoiceNotice(err.message);
        if (handsFreeManager.getHandsFreeSnapshot().enabled) {
          handsFreeManager.handleHandsFreeError(err);
        }
      },
    });

    try {
      const outcome = await executeGuardedAiReplyTurn({
        consentService,
        memoryStore,
        cleanMessage,
        historySnapshot,
        updatedMessagesWithUser,
        crisisBlocked: sessionCrisisBlocked,
        longTermMemory,
        isStillCurrentTurn: () => activeTurnTokenRef.current === myTurnToken,
        onStreamingAnalysis: (analysis) => {
          setLatestAnalysis(analysis);
        },
        onStreamingChunk: (accumulated) => {
          setStreamingReply(accumulated);
          if (progressiveEnabled) {
            voiceEngine.pushProgressiveAccumulatedText(accumulated);
          }
        },
        onInvalidatedMidStream: () => {
          voiceEngine.cancelProgressiveResponse(setSynthesisStatus);
          setStreamingReply("");
        },
      });

      if (outcome.status === "invalidated_by_lifecycle") {
        voiceEngine.cancelProgressiveResponse(setSynthesisStatus);
        voiceEngine.notifyProcessingEnd();
        setStreamingReply("");
        setStatus("SISTEMA ONLINE");
        if (!outcome.postCheck.verifiable || !outcome.postCheck.canPersistPersonal) {
          setConsent(false);
        }
        return;
      }

      const { data, finalMessages, trendEntry, nextTrends, nextLongTerm, postCheck } =
        outcome;

      if (!postCheck.verifiable) {
        setConsent(false);
      }

      setStreamingReply("");
      setMessages(finalMessages);
      setLastFailedMessage(null);
      setStatus("SISTEMA ONLINE");

      if (data.crisisDetected) {
        setLatestAnalysis(null);
        setSessionCrisisBlocked(true);
      } else if (data.emotionalAnalysis) {
        setSessionCrisisBlocked(false);
        setLatestAnalysis(data.emotionalAnalysis);
        if (nextTrends) {
          setEmotionalTrends(nextTrends);
        } else if (trendEntry && !postCheck.canPersistPersonal) {
          setEmotionalTrends((prev) => [...prev, trendEntry].slice(-60));
        }
      }

      if (nextLongTerm) {
        setLongTermMemory(nextLongTerm);
      }

      voiceEngine.notifyProcessingEnd();
      if (progressiveEnabled) {
        voiceEngine.finishProgressiveResponse(data.reply);
      } else {
        speakText(data.reply, false);
      }
    } catch (error) {
      voiceEngine.cancelProgressiveResponse(setSynthesisStatus);
      voiceEngine.notifyProcessingEnd();
      setStreamingReply("");
      if (activeTurnTokenRef.current !== myTurnToken) {
        setStatus("SISTEMA ONLINE");
        return;
      }
      const errMsg =
        error instanceof AuraClientError
          ? error.message
          : "Impossibile contattare AURA AI in questo momento. Riprova tra poco.";
      if (handsFreeManager.getHandsFreeSnapshot().enabled) {
        handsFreeManager.handleHandsFreeError({
          code: "NETWORK",
          message: errMsg,
        });
      }
      setChatError(errMsg);
      setLastFailedMessage(cleanMessage);
      setStatus(
        error instanceof AuraClientError && error.code === "RATE_LIMIT"
          ? "LIMITE RICHIESTE AI"
          : "ERRORE CONNESSIONE AI"
      );
    } finally {
      setBusy(false);
    }
  }

  function applyOperationalSnapshotToState(snap: OperationalDataSnapshot) {
    const nextPlans = snap.plans.map((p) => detectOverdueTasks(p));
    plansRef.current = nextPlans;
    missionsRef.current = snap.missions;
    growthGoalsRef.current = snap.growthGoals;
    setPlans(nextPlans);
    setMissions(snap.missions);
    setGrowthGoals(snap.growthGoals);
    setOperationalSnapshotMeta({
      schemaVersion: snap.schemaVersion,
      updatedAt: snap.updatedAt,
      revision: snap.revision,
      legacyMigrationCompleted: snap.legacyMigrationCompleted,
      preferences: snap.preferences,
    });
    setBootGateStatus(dataRepository.getBootProtectionGateReport().status);
  }

  function syncOperationalStateFromRepository() {
    applyOperationalSnapshotToState(dataRepository.loadSnapshot());
  }

  function handleOperationalImportCompleted(
    mode: "merge" | "overwrite",
    savedSnapshot: OperationalDataSnapshot
  ) {
    if (mode === "overwrite") {
      v2ChatOrchestrator.resetSessionState();
      setV2PendingProposals([]);
    }
    applyOperationalSnapshotToState(savedSnapshot);
    syncOperationalStateFromRepository();
  }

  async function handleDeleteOperationalData() {
    await executeAppOperationalDeletion({
      dataRepository,
      isInFlight: () => deletingOperationalRef.current,
      setInFlight: (active) => {
        deletingOperationalRef.current = active;
      },
      isMounted: () => isMountedRef.current,
      onApplySnapshot: (snap) => {
        v2ChatOrchestrator.resetSessionState();
        setV2PendingProposals([]);
        applyOperationalSnapshotToState(snap);
      },
      onFeedback: (feedback) => {
        setOperationalDeletionFeedback(feedback);
      },
    });
  }

  async function ensureV2BootRecoveryReady(): Promise<boolean> {
    if (bootRecoveryCompletedRef.current) {
      const gate = dataRepository.getBootProtectionGateReport();
      return (
        gate.status !== "protection_unknown" &&
        gate.status !== "protection_unavailable" &&
        gate.status !== "protection_corrupted"
      );
    }
    if (bootRecoveryPromiseRef.current) {
      const feedback = await bootRecoveryPromiseRef.current;
      const gate = dataRepository.getBootProtectionGateReport();
      const ready =
        feedback.status !== "timeout" &&
        feedback.status !== "error" &&
        gate.status !== "protection_unknown" &&
        gate.status !== "protection_unavailable" &&
        gate.status !== "protection_corrupted";
      bootRecoveryCompletedRef.current = ready;
      if (isMountedRef.current) {
        setBootRecoveryCompleted(ready);
      }
      if (ready && !deletingOperationalRef.current) {
        v2ChatOrchestrator.hydrateRecentVerifiedEntity(dataRepository, {
          bootRecoveryCompleted: true,
        });
      }
      return ready;
    }
    return false;
  }

  async function sendMessage(value = input) {
    const clean = value.trim();
    if (!clean || busy) return;
    stopListening();
    const myTurnToken = ++activeTurnTokenRef.current;
    const historySnapshot = messages;
    const userMsg: Message = { role: "user", text: clean, time: now() };
    const nextMessages = [...messages, userMsg];
    setTab("chat");
    setInput("");
    setInterimTranscript("");
    setMessages(nextMessages);
    setChatError(null);

    try {
      const v2Outcome = await v2ChatOrchestrator.handleChatMessage({
        input: clean,
        repository: dataRepository,
        consentService,
        bootRecoveryCompleted: bootRecoveryCompletedRef.current,
        ensureBootRecoveryReady: ensureV2BootRecoveryReady,
        crisisBlocked: sessionCrisisBlocked,
        checkIns: consent ? checkIns : undefined,
      });

      if (activeTurnTokenRef.current !== myTurnToken) {
        return;
      }

      setV2PendingProposals([...v2Outcome.pendingProposals]);

      if (v2Outcome.handled) {
        if (v2Outcome.crisisDetected) {
          setLatestAnalysis(null);
          setSessionCrisisBlocked(true);
        }
        const assistantMsg: Message = {
          role: "assistant",
          text: v2Outcome.replyText,
          time: now(),
        };
        const finalMessages = [...nextMessages, assistantMsg];
        setMessages(finalMessages);
        const consentCheck = verifyConsentSnapshotForPersonalOp(
          consentService,
          sessionCrisisBlocked || Boolean(v2Outcome.crisisDetected)
        );
        if (!consentCheck.verifiable) {
          setConsent(false);
        } else if (
          consentCheck.canPersistPersonal &&
          !v2Outcome.crisisDetected &&
          isSafeForLongTermMemory(clean)
        ) {
          memoryStore.saveShortTermMemory(finalMessages);
        }
        speakText(v2Outcome.replyText, false);
        return;
      }

      const guarded = await executeGuardedCoordinatorTurn({
        coordinator: cognitiveCoordinator,
        consentService,
        memoryStore,
        cleanInput: clean,
        nextMessagesWithUser: nextMessages,
        crisisBlocked: sessionCrisisBlocked,
        activeTab: tab,
        isStillCurrentTurn: () => activeTurnTokenRef.current === myTurnToken,
      });

      if (guarded.status === "invalidated_by_lifecycle") {
        setPendingCognitiveAction(null);
        if (!guarded.postCheck.verifiable || !guarded.postCheck.canPersistPersonal) {
          setConsent(false);
        }
        return;
      }

      if (guarded.status === "stream_gemini") {
        await requestAiReply(clean, historySnapshot, nextMessages, myTurnToken);
        return;
      }

      const { routed, finalMessages, postCheck } = guarded;
      if (!postCheck.verifiable) {
        setConsent(false);
      }

      if (routed.crisisDetected) {
        setLatestAnalysis(null);
        setSessionCrisisBlocked(true);
      }

      if (routed.mode === "awaiting_confirmation" && routed.pendingAction) {
        setPendingCognitiveAction(routed.pendingAction);
      } else {
        setPendingCognitiveAction(null);
      }

      const replyText =
        finalMessages[finalMessages.length - 1]?.text ??
        routed.reply ??
        routed.result.summary;
      setMessages(finalMessages);
      syncOperationalStateFromRepository();
      speakText(replyText, false);
    } catch {
      if (activeTurnTokenRef.current !== myTurnToken) return;
      await requestAiReply(clean, historySnapshot, nextMessages, myTurnToken);
    }
  }
  sendMessageRef.current = sendMessage;

  async function handleConfirmV2Proposal(proposalId: string, expectedDigest: string) {
    if (busy) return;
    const myTurnToken = ++activeTurnTokenRef.current;
    setBusy(true);
    try {
      const outcome = await v2ChatOrchestrator.confirmProposal({
        proposalId,
        expectedDigest,
        repository: dataRepository,
        consentService,
        bootRecoveryCompleted: bootRecoveryCompletedRef.current,
        ensureBootRecoveryReady: ensureV2BootRecoveryReady,
        crisisBlocked: sessionCrisisBlocked,
        explicitUiTrigger: true,
      });
      if (activeTurnTokenRef.current !== myTurnToken) {
        return;
      }
      setV2PendingProposals([...outcome.pendingProposals]);
      if (outcome.crisisDetected) {
        setLatestAnalysis(null);
        setSessionCrisisBlocked(true);
      }
      syncOperationalStateFromRepository();
      setMessages((prev) => [
        ...prev,
        { role: "assistant", text: outcome.replyText, time: now() },
      ]);
      speakText(outcome.replyText, false);
    } finally {
      setBusy(false);
    }
  }

  function handleCancelV2Proposal(proposalId: string) {
    const outcome = v2ChatOrchestrator.cancelProposal({
      proposalId,
      consentService,
      crisisBlocked: sessionCrisisBlocked,
    });
    setV2PendingProposals([...outcome.pendingProposals]);
    if (!outcome.cancelled) return;
    setMessages((prev) => [
      ...prev,
      { role: "assistant", text: outcome.replyText, time: now() },
    ]);
    speakText(outcome.replyText, false);
  }

  async function handleConfirmCognitiveAction() {
    if (!pendingCognitiveAction || busy) return;
    const action = pendingCognitiveAction;
    const myTurnToken = ++activeTurnTokenRef.current;
    setBusy(true);
    try {
      const outcome = await executeGuardedConfirmAction({
        coordinator: cognitiveCoordinator,
        consentService,
        action,
        crisisBlocked: sessionCrisisBlocked,
        isStillCurrentTurn: () => activeTurnTokenRef.current === myTurnToken,
      });
      setPendingCognitiveAction(null);
      if (outcome.status === "invalidated_by_lifecycle") {
        if (!outcome.postCheck.verifiable || !outcome.postCheck.canPersistPersonal) {
          setConsent(false);
        }
        return;
      }
      syncOperationalStateFromRepository();
      const previousAssistantMessages = messages
        .filter((m) => m.role === "assistant")
        .map((m) => m.text);
      const replyText =
        formatConversationalCognitiveResponse({
          outcome: outcome.routed,
          userInput: action.originalInput,
          previousAssistantMessages,
        }) ??
        outcome.routed.reply ??
        outcome.routed.result.summary;
      setMessages((prev) => [
        ...prev,
        { role: "assistant", text: replyText, time: now() },
      ]);
      speakText(replyText, false);
    } finally {
      setBusy(false);
    }
  }

  function handleCancelCognitiveAction() {
    if (!pendingCognitiveAction) return;
    const cancelledIntent = pendingCognitiveAction.intent;
    setPendingCognitiveAction(null);
    const replyText = formatCancelledCognitiveActionReply(cancelledIntent);
    setMessages((prev) => [
      ...prev,
      { role: "assistant", text: replyText, time: now() },
    ]);
    speakText(replyText, false);
  }

  async function retryLastMessage() {
    if (!lastFailedMessage || busy) return;
    const historyWithoutLastUser =
      messages.length > 0 && messages[messages.length - 1].role === "user"
        ? messages.slice(0, -1)
        : messages;
    await requestAiReply(lastFailedMessage, historyWithoutLastUser, messages);
  }

  function saveCheckin() {
    const res = executeGuardedCheckinSave({
      consentService,
      memoryStore,
      mood,
      stress,
      crisisBlocked: sessionCrisisBlocked,
    });
    if (!res.verifiable) {
      setConsent(false);
    }
    if (res.persisted && res.savedCheckIns && res.savedTrends) {
      setCheckIns(res.savedCheckIns);
      setEmotionalTrends(res.savedTrends);
    } else if (!sessionCrisisBlocked) {
      setCheckIns((prev) => [...prev, res.record].slice(-60));
      setEmotionalTrends((prev) => [...prev, res.trendEntry].slice(-60));
    }
    setTab("progress");
  }

  function persistMissionsAndSync(
    nextMissions: AdaptiveMission[],
    expectedEpoch?: number
  ) {
    const syncRes = executeGuardedMissionSync({
      consentService,
      dataRepository,
      memoryStore,
      nextMissions,
      currentLongTermMemory: longTermMemory,
      expectedEpoch,
      crisisBlocked: sessionCrisisBlocked,
    });
    if (!syncRes.verifiable) {
      setConsent(false);
    }
    if (syncRes.nextLongTermMemory) {
      setLongTermMemory(syncRes.nextLongTermMemory);
    }
  }

  function handleTransitionMissionStatus(id: string, nextStatus: MissionStatus) {
    const next = missionsRef.current.map((m) =>
      m.id === id ? transitionMissionStatus(m, nextStatus) : m
    );
    missionsRef.current = next;
    setMissions(next);
    persistMissionsAndSync(next);
  }

  function handleEditMission(
    id: string,
    patch: { title?: string; description?: string; estimatedMinutes?: number }
  ) {
    const next = missionsRef.current.map((m) =>
      m.id === id ? updateMissionDetails(m, patch) : m
    );
    missionsRef.current = next;
    setMissions(next);
    persistMissionsAndSync(next);
  }

  async function handleGenerateMissions(focusNote?: string) {
    if (generatingMissions || sessionCrisisBlocked) return;
    setGeneratingMissions(true);
    setMissionNotice(null);

    const preCheck = verifyConsentSnapshotForPersonalOp(
      consentService,
      sessionCrisisBlocked
    );
    const trimmedFocus = focusNote?.trim();
    const safetyOnlyFocus =
      trimmedFocus && isCrisisOrClinicalContent(trimmedFocus)
        ? trimmedFocus
        : undefined;

    try {
      // Il controllo remoto riceve esclusivamente il testo già classificato come safety-only.
      // Le missioni personalizzate vengono invece generate localmente: nessun dato personale
      // viene inviato a Gemini o al backend per costruire le proposte.
      if (safetyOnlyFocus) {
        let safetyResult;
        try {
          safetyResult = await requestAdaptiveMissions({
            availableMinutes,
            energyLevel,
            goals: [],
            preferences: [],
            consentEnabled: false,
            existingMissions: [],
            focusNote: safetyOnlyFocus,
            useGemini: false,
          });
        } catch {
          setMissionNotice(
            "Non riesco a verificare in sicurezza questa richiesta in questo momento. Le missioni sono state sospese; puoi riprovare o parlarne con una persona fidata."
          );
          return;
        }

        if (safetyResult.blockedBySafety) {
          setSessionCrisisBlocked(true);
          setMissionPreferencePrompt(null);
          return;
        }
      }

      const postCheck = revalidateConsentAfterAwait(
        consentService,
        preCheck.snapshot,
        sessionCrisisBlocked
      );
      const canUseConsentedPrefs =
        postCheck.fresh && postCheck.verifiable && postCheck.canPersistPersonal;

      if (!postCheck.verifiable || !postCheck.canPersistPersonal) {
        setConsent(false);
      }

      const currentMissions = missionsRef.current;
      const refreshed = refreshSessionMissions(
        {
          availableMinutes,
          energyLevel,
          goals: activeGoals,
          preferences: canUseConsentedPrefs ? longTermMemory.preferences : [],
          recentMood: mood,
          recentStress: stress,
          emotionalAnalysis: latestAnalysis,
          consentEnabled: canUseConsentedPrefs,
          existingMissions: currentMissions,
          focusNote: trimmedFocus || undefined,
        },
        3
      );

      setMissionPreferencePrompt(
        refreshed.askUserPreference ? refreshed.preferencePrompt ?? null : null
      );

      missionsRef.current = refreshed.allMissions;
      setMissions(refreshed.allMissions);
      persistMissionsAndSync(
        refreshed.allMissions,
        preCheck.snapshot?.consentEpoch
      );
      setMissionNotice(
        "Missioni personalizzate localmente in base al tempo, alle energie e al contesto disponibile. I dati personali restano sul dispositivo."
      );
    } catch {
      setMissionNotice(
        "Non è stato possibile aggiornare le missioni. I tuoi dati sono rimasti invariati."
      );
    } finally {
      setGeneratingMissions(false);
    }
  }

  function persistGrowthGoals(nextGoals: GrowthGoal[]) {
    const syncRes = executeGuardedGrowthGoalsSync({
      consentService,
      dataRepository,
      memoryStore,
      nextGoals,
      currentLongTermMemory: longTermMemory,
      crisisBlocked: sessionCrisisBlocked,
    });
    if (!syncRes.verifiable) {
      setConsent(false);
    }
    if (syncRes.nextLongTermMemory) {
      setLongTermMemory(syncRes.nextLongTermMemory);
    }
  }

  function handleCreateGrowthGoal(title: string, description?: string): boolean {
    const created = createGrowthGoal({ title, description });
    if (!created) return false;
    const next = [...growthGoalsRef.current, created];
    growthGoalsRef.current = next;
    setGrowthGoals(next);
    persistGrowthGoals(next);
    return true;
  }

  function handleEditGrowthGoal(
    id: string,
    patch: { title?: string; description?: string }
  ) {
    const next = growthGoalsRef.current.map((g) =>
      g.id === id ? updateGrowthGoal(g, patch) : g
    );
    growthGoalsRef.current = next;
    setGrowthGoals(next);
    persistGrowthGoals(next);
  }

  function handleChangeGrowthGoalStatus(id: string, nextStatus: GrowthGoalStatus) {
    const next = growthGoalsRef.current.map((g) =>
      g.id === id ? setGrowthGoalStatus(g, nextStatus) : g
    );
    growthGoalsRef.current = next;
    setGrowthGoals(next);
    persistGrowthGoals(next);
  }

  function handleDeleteGrowthGoal(id: string) {
    const next = deleteGrowthGoal(growthGoalsRef.current, id);
    growthGoalsRef.current = next;
    setGrowthGoals(next);
    persistGrowthGoals(next);
  }

  function handleAddGrowthGoalStep(goalId: string, stepTitle: string): boolean {
    let added = false;
    const next = growthGoalsRef.current.map((g) => {
      if (g.id !== goalId) return g;
      const updated = addGrowthGoalStep(g, stepTitle);
      if (updated !== g) added = true;
      return updated;
    });
    if (added) {
      growthGoalsRef.current = next;
      setGrowthGoals(next);
      persistGrowthGoals(next);
    }
    return added;
  }

  function handleToggleGrowthGoalStep(goalId: string, stepId: string) {
    const next = growthGoalsRef.current.map((g) =>
      g.id === goalId ? toggleGrowthGoalStep(g, stepId) : g
    );
    growthGoalsRef.current = next;
    setGrowthGoals(next);
    persistGrowthGoals(next);
  }

  function handleRemoveGrowthGoalStep(goalId: string, stepId: string) {
    const next = growthGoalsRef.current.map((g) =>
      g.id === goalId ? removeGrowthGoalStep(g, stepId) : g
    );
    growthGoalsRef.current = next;
    setGrowthGoals(next);
    persistGrowthGoals(next);
  }

  async function handleRefreshPersonalInsights(focusPrompt?: string) {
    if (generatingInsights || sessionCrisisBlocked) return;
    setGeneratingInsights(true);
    const preCheck = verifyConsentSnapshotForPersonalOp(
      consentService,
      sessionCrisisBlocked
    );
    const trimmedPrompt = focusPrompt?.trim();
    const safetyOnlyPrompt =
      trimmedPrompt && isCrisisOrClinicalContent(trimmedPrompt)
        ? trimmedPrompt
        : undefined;

    try {
      // Opzione B (C1): invia al server esclusivamente un eventuale segnale safety-only,
      // senza goals, preferences, missions, checkIns, emotionalTrends o consentEnabled=true.
      if (safetyOnlyPrompt) {
        const safetyRes = await requestPersonalInsights({
          goals: [],
          preferences: [],
          missions: [],
          checkIns: [],
          emotionalTrends: [],
          latestAnalysis: null,
          consentEnabled: false,
          focusPrompt: safetyOnlyPrompt,
        });
        if (safetyRes.blockedBySafety) {
          setSessionCrisisBlocked(true);
          setInsightsResult(safetyRes);
          return;
        }
      }

      const postCheck = revalidateConsentAfterAwait(
        consentService,
        preCheck.snapshot,
        sessionCrisisBlocked
      );
      if (!postCheck.fresh) {
        setConsent(postCheck.canPersistPersonal);
        return;
      }

      const canUseConsented = postCheck.verifiable && postCheck.canPersistPersonal;
      const local = generateLocalPersonalInsights({
        goals: growthGoals,
        preferences: canUseConsented ? longTermMemory.preferences : [],
        missions,
        checkIns,
        emotionalTrends: canUseConsented ? emotionalTrends : [],
        latestAnalysis,
        consentEnabled: canUseConsented,
        focusPrompt: trimmedPrompt || undefined,
      });
      setInsightsResult(local);
    } catch {
      const postCheck = revalidateConsentAfterAwait(
        consentService,
        preCheck.snapshot,
        sessionCrisisBlocked
      );
      if (!postCheck.fresh) return;
      const canUseConsented = postCheck.verifiable && postCheck.canPersistPersonal;
      const local = generateLocalPersonalInsights({
        goals: growthGoals,
        preferences: canUseConsented ? longTermMemory.preferences : [],
        missions,
        checkIns,
        emotionalTrends: canUseConsented ? emotionalTrends : [],
        latestAnalysis,
        consentEnabled: canUseConsented,
        focusPrompt: trimmedPrompt || undefined,
      });
      setInsightsResult(local);
    } finally {
      setGeneratingInsights(false);
    }
  }

  function handleAddGoal(goal: string): boolean {
    return handleCreateGrowthGoal(goal);
  }

  function handleRemoveGoal(index: number) {
    const titleToRemove = activeGoals[index];
    if (!titleToRemove) return;
    const next = growthGoalsRef.current.filter((g) => g.title !== titleToRemove);
    growthGoalsRef.current = next;
    setGrowthGoals(next);
    persistGrowthGoals(next);
  }

  function handleToggleConsent(nextEnabled: boolean) {
    activeTurnTokenRef.current += 1;
    if (nextEnabled) {
      const granted = consentService.grantAiMemoryConsent();
      const postGrantCheck = verifyConsentSnapshotForPersonalOp(
        consentService,
        sessionCrisisBlocked
      );
      const effective =
        granted.allowed &&
        !granted.failClosed &&
        postGrantCheck.verifiable &&
        postGrantCheck.canPersistPersonal;
      setConsent(effective);
      if (!effective) return;
      const safeMessages = messages.filter((m) => isSafeForLongTermMemory(m.text));
      memoryStore.saveShortTermMemory(
        safeMessages.length > 0 ? safeMessages : createInitialMessages()
      );
      const completedTitles = missions
        .filter((m) => m.status === "completata")
        .map((m) => m.title);
      const mergedGoals = dedupeAndCap([
        ...longTermMemory.goalsAndStrategies,
        ...growthGoals.filter((g) => g.status === "attivo").map((g) => g.title),
      ]);
      const synced = syncCompletedMissionsToMemory(
        { ...longTermMemory, goalsAndStrategies: mergedGoals },
        completedTitles
      );
      setLongTermMemory(synced);
      memoryStore.saveLongTermMemory(synced);
      checkIns.forEach((c) => memoryStore.saveCheckIn(c));
      emotionalTrends.forEach((t) => memoryStore.saveEmotionalTrend(t));
    } else {
      // Revoca del consenso AI: invalida subito eventuali risposte in-flight, pulisce Memoria AI e partizione associativa ai_memory
      voiceEngine.cancelProgressiveResponse(setSynthesisStatus);
      voiceEngine.notifyProcessingEnd();
      setStreamingReply("");
      consentService.revokeAiMemoryConsent();
      setConsent(false);
      setLongTermMemory(createEmptyLongTermMemory());
      setInsightsResult(null);
      setEmotionalTrends([]);
      setLatestAnalysis(null);
      setCheckIns([]);
    }
  }

  function handleUpdateLongTermMemory(next: LongTermMemory) {
    const check = verifyConsentSnapshotForPersonalOp(
      consentService,
      sessionCrisisBlocked
    );
    if (!check.verifiable || !check.canPersistPersonal) {
      setConsent(false);
      return;
    }
    memoryStore.saveLongTermMemory(next);
    setLongTermMemory(memoryStore.getLongTermMemory());
  }

  function handleDeleteMemory() {
    // Invalida subito turni in-flight e cancella solo la memoria personale AI
    activeTurnTokenRef.current += 1;
    voiceEngine.cancelProgressiveResponse(setSynthesisStatus);
    voiceEngine.notifyProcessingEnd();
    setStreamingReply("");
    memoryStore.clearAllPersonalMemory();
    consentService.clearAuthorizedScope("ai_memory", {
      explicitClearRequested: true,
      crisisBlocked: sessionCrisisBlocked,
    });
    consentService.clearSessionEphemeral(undefined, {
      crisisBlocked: sessionCrisisBlocked,
    });
    setLongTermMemory(createEmptyLongTermMemory());
    setMessages(createInitialMessages());
    setCheckIns([]);
    setEmotionalTrends([]);
    setLatestAnalysis(null);
    setInsightsResult(null);
    setSessionCrisisBlocked(false);
    setMissionPreferencePrompt(null);
    setMissionNotice(null);
    setStress(5);
    setMood("Così così");
    setChatError(null);
    setLastFailedMessage(null);
  }

  function updatePlansState(updater: (prev: PersonalPlan[]) => PersonalPlan[]) {
    const next = updater(plansRef.current);
    plansRef.current = next;
    setPlans(next);
    try {
      dataRepository.savePlans(next);
    } catch {
      // Mantiene stato sessione senza crash React in caso di errore storage
    }
  }

  function handleCreatePlan(input: {
    declaredGoal: string;
    desiredOutcome?: string;
    horizon: PlanHorizon;
    dailyMinutesLimit: number;
    constraints: string[];
  }) {
    if (sessionCrisisBlocked) return;
    const newPlan = createPlan({
      declaredGoal: input.declaredGoal,
      desiredOutcome: input.desiredOutcome,
      horizon: input.horizon,
      dailyMinutesLimit: input.dailyMinutesLimit,
      constraints: input.constraints,
      consentEnabled: consent,
      crisisBlocked: sessionCrisisBlocked,
      existingMissionTitles: missions.map((m) => m.title),
      growthGoalTitles: growthGoals.filter((g) => g.status === "attivo").map((g) => g.title),
      emotionalTone: latestAnalysis?.primaryEmotion,
    });
    updatePlansState((prev) => [newPlan, ...prev]);
  }

  function handleTogglePausePlan(planId: string) {
    updatePlansState((prev) => prev.map((p) => (p.id === planId ? togglePlanPause(p) : p)));
  }

  function handleRecalculatePlan(planId: string, reason: string, newDailyMinutesLimit?: number) {
    updatePlansState((prev) =>
      prev.map((p) =>
        p.id === planId
          ? recalculatePlan(p, { reason, newDailyMinutesLimit })
          : p
      )
    );
  }

  function handleTransitionPlanTask(planId: string, taskId: string, newStatus: TaskStatus) {
    updatePlansState((prev) =>
      prev.map((p) => (p.id === planId ? transitionTaskStatus(p, taskId, newStatus) : p))
    );
  }

  function handleDeletePlan(planId: string) {
    updatePlansState((prev) => prev.filter((p) => p.id !== planId));
  }

  function handleExportPlans() {
    try {
      const json = exportPlansData(plans, consent);
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `aura-piani-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch {
      // Protezione fail-safe da errori export DOM/Blob
    }
  }

  function handleDeleteAllPlans() {
    try {
      clearPlansFromStorage();
      dataRepository.savePlans([]);
    } catch {
      // Non blocca il reset UI
    }
    plansRef.current = [];
    setPlans([]);
  }

  function handleExportData() {
    try {
      const bundle = memoryStore.exportBundle({
        shortTermMessages: messages,
        longTermMemory,
        checkIns,
        emotionalTrends,
        missions,
        growthGoals,
      });
      const json = JSON.stringify(bundle, null, 2);
      const blob = new Blob([json], { type: "application/json;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `aura-dati-personali-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
    } catch {
      // Protezione fail-safe da errori export DOM/Blob
    }
  }

  return <div className="app-shell">
    <aside className="sidebar">
      <div className="brand"><div className="brand-mark"><Waves size={22}/></div><div><b>AURA AI</b><small>WELLNESS INTELLIGENCE</small></div></div>
      <div className="side-label">WORKSPACE</div>
      <nav>
        <button className={tab === "overview" ? "nav-item active" : "nav-item"} onClick={() => setTab("overview")}><Activity size={18}/> Panoramica</button>
        <button className={tab === "chat" ? "nav-item active" : "nav-item"} onClick={() => setTab("chat")}><Brain size={18}/> Conversazione</button>
        <button className={tab === "missions" ? "nav-item active" : "nav-item"} onClick={() => setTab("missions")}><Sparkles size={18}/> Missioni <span className="nav-count">{completed}/{activeMissionCount}</span></button>
        <button className={tab === "planning" ? "nav-item active" : "nav-item"} onClick={() => setTab("planning")}><CalendarCheck size={18}/> Piani {plans.length > 0 && <span className="nav-count">{plans.length}</span>}</button>
        <button className={tab === "proactive" ? "nav-item active" : "nav-item"} onClick={() => setTab("proactive")}><Lightbulb size={18}/> Proattività</button>
        <button className={tab === "orchestration" ? "nav-item active" : "nav-item"} onClick={() => setTab("orchestration")}><Cpu size={18}/> Strumenti</button>
        <button className={tab === "datacenter" ? "nav-item active" : "nav-item"} onClick={() => setTab("datacenter")}><Database size={18}/> Data Center</button>
        <button className={tab === "progress" ? "nav-item active" : "nav-item"} onClick={() => setTab("progress")}><History size={18}/> Progressi</button>
      </nav>
      <div className="sidebar-bottom">
        <div className="privacy-note">
          <ShieldCheck size={17}/>
          <span>
            {consent
              ? "Memoria locale attiva: conversazioni e preferenze salvate in questo browser."
              : "Memoria disattivata: nessun dato personale viene salvato dopo la sessione."}
          </span>
        </div>
        <button className="nav-item" onClick={() => setShowSettings(true)}><Settings2 size={18}/> Impostazioni</button>
        <div className="profile"><div className="avatar">A</div><div><b>Assistente AURA</b><small>Modalità benessere</small></div><span className="online-dot"/></div>
      </div>
    </aside>

    <main className="main">
      <header className="topbar">
        <div className="mobile-brand"><div className="brand-mark"><Waves size={19}/></div><b>AURA AI</b></div>
        <div className="system-status"><span className="pulse-dot"/>{status}</div>
        <div className="top-actions">
          <button
            type="button"
            className={`memory-status-pill ${consent ? "active" : "inactive"}`}
            onClick={() => setShowSettings(true)}
            title="Gestisci consenso e memoria"
          >
            {consent ? "MEMORIA ATTIVA" : "MEMORIA DISATTIVATA"}
          </button>
          <span className="date">{new Date().toLocaleDateString("it-IT", { weekday: "long", day: "numeric", month: "long" })}</span>
          <button className="icon-btn" onClick={() => setShowSettings(true)} aria-label="Impostazioni"><Settings2 size={19}/></button>
        </div>
      </header>

      {tab === "overview" && (
        <AppErrorBoundary scope="section" sectionTitle="Panoramica" resetKeys={[tab]}>
          <section className="content">
            <div className="welcome-row"><div><div className="eyebrow"><span className="tiny-orb"/> IL TUO SPAZIO PERSONALE</div><h1>Buongiorno.<br/><span>Come stai oggi?</span></h1><p>Prendiamoci un momento per capire di cosa hai bisogno.</p></div>
              <div className={"aura-orb " + (speaking ? "speaking" : "")}><div className="orb-core"><Waves size={34}/></div><div className="orb-ring ring-one"/><div className="orb-ring ring-two"/><div className="orb-ring ring-three"/></div>
            </div>
            <div className="grid two">
              <div className="panel checkin-panel"><div className="panel-head"><div><span className="eyebrow">CHECK-IN QUOTIDIANO</span><h2>Facciamo il punto</h2></div><span className="panel-icon"><HeartPulse size={19}/></span></div>
                <label className="field-label">Come descriveresti il tuo umore?</label>
                <div className="mood-options">{["Sereno","Bene","Così così","Teso","Giù"].map(m => <button key={m} className={mood === m ? "mood selected" : "mood"} onClick={() => setMood(m)}>{m}</button>)}</div>
                <div className="range-head"><label className="field-label">Quanto stress senti oggi?</label><strong>{stress}/10</strong></div>
                <input className="stress-range" type="range" min="0" max="10" value={stress} onChange={e => setStress(Number(e.target.value))}/>
                <div className="range-labels"><span>Per niente</span><span>Molto</span></div>
                <button className="primary-btn full" onClick={saveCheckin}>Salva check-in <ChevronRight size={17}/></button>
              </div>
              <div className="panel talk-panel"><div className="panel-head"><div><span className="eyebrow">AURA CORE</span><h2>Parliamone</h2></div><span className="panel-icon"><AudioLines size={19}/></span></div>
                <p className="talk-copy">Puoi raccontarmi cosa ti passa per la testa. Ti ascolterò senza giudicare e ti aiuterò a individuare un prossimo piccolo passo.</p>
                <div className="voice-visual"><div className="voice-bars">{Array.from({length:25}, (_,i)=><i key={i} style={{height: `${10 + ((i*17)%29)}px`}}/>)}</div><span>{speaking ? "AURA STA PARLANDO" : "PRONTA AD ASCOLTARTI"}</span></div>
                <div className="talk-actions"><button className="primary-btn" onClick={() => setTab("chat")}>Apri conversazione <ChevronRight size={17}/></button><button className="round-btn" onClick={startListening} aria-label="Parla con AURA"><Mic size={19}/></button></div>
              </div>
            </div>
            <div className="section-title"><div><span className="eyebrow">IL TUO EQUILIBRIO</span><h2>Oggi, in sintesi</h2></div><button className="text-btn" onClick={() => setTab("progress")}>Vedi progressi <ChevronRight size={15}/></button></div>
            <div className="grid three">
              <div className="metric-card"><div className="metric-top"><span>STRESS PERCEPITO</span><Activity size={17}/></div><div className="metric-value">{stress}<small>/10</small></div><span className={`metric-status ${stressColor}`}>{stressLabel}</span><div className="mini-track"><i style={{width:`${stress*10}%`}}/></div></div>
              <div className="metric-card"><div className="metric-top"><span>MISSIONI COMPLETATE</span><Check size={17}/></div><div className="metric-value">{completed}<small>/{activeMissionCount}</small></div><span className="metric-caption">Piccoli passi, senza fretta</span><div className="mini-track"><i style={{width:`${missionProgressPct}%`}}/></div></div>
              <div className="metric-card"><div className="metric-top"><span>STATO AURA</span><Sparkles size={17}/></div><div className="metric-value text-value">{backendUnconfiguredOnDevice ? "Locale" : "Presente"}</div><span className="metric-caption">{backendUnconfiguredOnDevice ? "Backend AI non configurato" : "Pronta quando vuoi"}</span><div className="status-line"><i/> {backendUnconfiguredOnDevice ? (consent ? "Solo funzioni locali + Memoria attiva" : "Solo funzioni locali · Memoria disattivata") : (consent ? "Gemini AI + Memoria attiva" : "Gemini AI · Memoria disattivata")}</div></div>
            </div>
            <div className="disclaimer"><ShieldCheck size={17}/><span>AURA è uno strumento di supporto al benessere, non formula diagnosi e non sostituisce uno psicologo o un servizio di emergenza.</span></div>
          </section>
        </AppErrorBoundary>
      )}

      {tab === "chat" && (
        <AppErrorBoundary
          scope="section"
          sectionTitle="Conversazione"
          resetKeys={[tab]}
          onNavigateOverview={() => setTab("overview")}
        >
          <section className="content chat-content">
            <div className="chat-heading">
              <div>
                <span className="eyebrow">AURA CORE / SESSIONE PRIVATA</span>
                <h1>Conversazione</h1>
                <p>Uno spazio per esprimerti liberamente.</p>
              </div>
              <div className="mini-aura"><Waves size={21}/></div>
            </div>
            {backendUnconfiguredOnDevice && (
              <div className="memory-warning" role="status">
                {backendResolution.error}
              </div>
            )}
            {latestAnalysis && <EmotionIndicator analysis={latestAnalysis} />}
            <AppErrorBoundary scope="section" sectionTitle="Controlli vocali" resetKeys={[tab]}>
              <VoiceConversationPanel
                capabilities={voiceCapabilities}
                voiceModeEnabled={voiceModeEnabled}
                autoSpeakResponses={autoSpeakResponses}
                recognitionStatus={recognitionStatus}
                synthesisStatus={synthesisStatus}
                turnTaking={turnTaking}
                handsFree={handsFree}
                busy={busy}
                transcriptDraft={input}
                interimTranscript={interimTranscript}
                voiceNotice={voiceNotice}
                latestAssistantReply={latestAssistantReply}
                onToggleVoiceMode={handleToggleVoiceMode}
                onToggleHandsFree={handleToggleHandsFree}
                onStopHandsFree={handleStopHandsFree}
                onToggleAutoSpeak={handleToggleAutoSpeak}
                onStartListening={startListening}
                onStopListening={stopListening}
                onInterrupt={handleInterruptVoice}
                onUpdateTurnConfig={handleUpdateTurnConfig}
                onChangeTranscriptDraft={setInput}
                onSendTranscript={() => void sendMessage(input)}
                onClearTranscript={() => {
                  setInput("");
                  setInterimTranscript("");
                }}
                onSpeakLatestReply={() => {
                  if (latestAssistantReply) speakText(latestAssistantReply, true);
                }}
                onPauseSpeaking={handlePauseSpeaking}
                onResumeSpeaking={handleResumeSpeaking}
                onStopSpeaking={handleStopSpeaking}
              />
            </AppErrorBoundary>
            <div className="chat-window">{messages.map((m,i)=><div key={i} className={`message-row ${m.role}`}><div className="message-avatar">{m.role === "assistant" ? <Waves size={16}/> : "TU"}</div><div className="message-bubble"><div className="message-meta">{m.role === "assistant" ? "AURA" : "TU"} <span>{m.time}</span></div>{m.text}</div></div>)}{v2PendingProposals.map((entry) => <ConversationalV2ProposalCard key={entry.proposal.proposalId} entry={entry} busy={busy || !bootRecoveryCompleted} onConfirm={(proposalId, proposalDigest) => void handleConfirmV2Proposal(proposalId, proposalDigest)} onCancel={handleCancelV2Proposal} />)}{pendingCognitiveAction && <CognitiveActionCard action={pendingCognitiveAction} busy={busy} onConfirm={() => void handleConfirmCognitiveAction()} onCancel={handleCancelCognitiveAction} />}{busy && streamingReply && <div className="message-row assistant"><div className="message-avatar"><Waves size={16}/></div><div className="message-bubble"><div className="message-meta">AURA <span>{now()}</span></div>{streamingReply}</div></div>}{busy && !streamingReply && <div className="typing"><span/><span/><span/> AURA sta elaborando</div>}{chatError && <div className="chat-error" role="alert"><AlertCircle size={16}/><span>{chatError}</span>{lastFailedMessage && <button className="retry-btn" onClick={() => void retryLastMessage()} disabled={busy}><RotateCcw size={13}/> Riprova</button>}</div>}<div ref={bottomRef}/></div>
            <div className="chat-composer"><button className={`round-btn mic-composer ${listening ? "recording" : ""}`} onClick={listening ? stopListening : startListening} title={listening ? "Interrompi ascolto" : "Parla"} aria-label={listening ? "Interrompi ascolto" : "Parla con AURA"}><Mic size={19}/></button><input value={input} onChange={e=>setInput(e.target.value)} onKeyDown={e=>e.key==="Enter" && void sendMessage()} placeholder="Scrivi qui quello che senti..." aria-label="Messaggio per AURA" /><button className="send-btn" onClick={()=>void sendMessage()} disabled={!input.trim() || busy} aria-label="Invia messaggio"><Send size={18}/></button></div>
            <div className="chat-foot"><ShieldCheck size={14}/> {consent ? "Memoria attiva su questo dispositivo · AURA AI non costituisce assistenza clinica." : "Memoria disattivata · AURA AI offre supporto al benessere e non costituisce assistenza clinica o medica."}</div>
          </section>
        </AppErrorBoundary>
      )}

      {tab === "missions" && (
        <AppErrorBoundary
          scope="section"
          sectionTitle="Missioni"
          resetKeys={[tab]}
          onNavigateOverview={() => setTab("overview")}
        >
          <MissionsView
            missions={missions}
            goals={activeGoals}
            availableMinutes={availableMinutes}
            energyLevel={energyLevel}
            consent={consent}
            generating={generatingMissions}
            crisisBlocked={sessionCrisisBlocked}
            preferencePrompt={missionPreferencePrompt}
            generationNotice={missionNotice}
            onChangeAvailableMinutes={setAvailableMinutes}
            onChangeEnergyLevel={setEnergyLevel}
            onGenerateMissions={(note) => void handleGenerateMissions(note)}
            onTransitionStatus={handleTransitionMissionStatus}
            onEditMission={handleEditMission}
            onAddGoal={handleAddGoal}
            onRemoveGoal={handleRemoveGoal}
          />
        </AppErrorBoundary>
      )}

      {tab === "planning" && (
        <AppErrorBoundary
          scope="section"
          sectionTitle="Piani"
          resetKeys={[tab]}
          onNavigateOverview={() => setTab("overview")}
        >
          <PlanningDashboard
            plans={plans}
            consent={consent}
            crisisBlocked={sessionCrisisBlocked}
            onCreatePlan={handleCreatePlan}
            onTogglePausePlan={handleTogglePausePlan}
            onRecalculatePlan={handleRecalculatePlan}
            onTransitionTaskStatus={handleTransitionPlanTask}
            onDeletePlan={handleDeletePlan}
            onExportPlans={handleExportPlans}
            onDeleteAllPlans={handleDeleteAllPlans}
          />
        </AppErrorBoundary>
      )}

      {tab === "proactive" && (
        <AppErrorBoundary
          scope="section"
          sectionTitle="Proattività"
          resetKeys={[tab]}
          onNavigateOverview={() => setTab("overview")}
        >
          <ProactiveDashboard
            plans={plans}
            missions={missions}
            growthGoals={growthGoals}
            consent={consent}
            crisisBlocked={sessionCrisisBlocked}
          />
        </AppErrorBoundary>
      )}

      {tab === "orchestration" && (
        <AppErrorBoundary
          scope="section"
          sectionTitle="Strumenti"
          resetKeys={[tab]}
          onNavigateOverview={() => setTab("overview")}
        >
          <OrchestrationDashboard
            consent={consent}
            crisisBlocked={sessionCrisisBlocked}
            dataRepository={dataRepository}
            onOperationalDataChanged={syncOperationalStateFromRepository}
          />
        </AppErrorBoundary>
      )}

      {tab === "datacenter" && (
        <AppErrorBoundary
          scope="section"
          sectionTitle="Data Center"
          resetKeys={[tab]}
          onNavigateOverview={() => setTab("overview")}
        >
          {bootRecoveryFeedback &&
            (bootRecoveryFeedback.status === "recovered" ||
              bootRecoveryFeedback.status === "blocked" ||
              bootRecoveryFeedback.status === "unavailable" ||
              bootRecoveryFeedback.status === "corrupted" ||
              bootRecoveryFeedback.status === "timeout" ||
              bootRecoveryFeedback.status === "error") && (
              <div
                className={
                  bootRecoveryFeedback.status === "recovered"
                    ? "memory-notice"
                    : "memory-warning"
                }
                role={bootRecoveryFeedback.status === "recovered" ? "status" : "alert"}
                data-testid="boot-protection-status"
                style={{ margin: "0 0 12px" }}
              >
                <strong>
                  Boot Protection Gate ({bootRecoveryFeedback.gateStatus}):
                </strong>{" "}
                {bootRecoveryFeedback.message}
              </div>
            )}
          {operationalDeletionFeedback && (
            <div
              className={
                operationalDeletionFeedback.variant === "success"
                  ? "memory-notice"
                  : operationalDeletionFeedback.variant === "pending"
                  ? "safety-box"
                  : "memory-warning"
              }
              role={
                operationalDeletionFeedback.variant === "success" ||
                operationalDeletionFeedback.variant === "pending"
                  ? "status"
                  : "alert"
              }
              data-testid="operational-deletion-status"
              style={{ margin: "0 0 12px" }}
            >
              <strong>{operationalDeletionFeedback.title}:</strong>{" "}
              {operationalDeletionFeedback.message}
            </div>
          )}
          <AuraDataCenter
            repository={dataRepository}
            snapshot={{
              ...operationalSnapshotMeta,
              plans,
              missions,
              growthGoals,
            }}
            consent={consent}
            bootRecoveryCompleted={bootRecoveryCompleted}
            bootGateStatus={bootGateStatus}
            onRefreshFromRepository={syncOperationalStateFromRepository}
            onImportCompleted={handleOperationalImportCompleted}
            onOpenAiMemorySettings={() => setShowSettings(true)}
            onExportAiMemory={handleExportData}
            onDeleteOperationalData={() => {
              void handleDeleteOperationalData();
            }}
          />
        </AppErrorBoundary>
      )}

      {tab === "progress" && (
        <AppErrorBoundary
          scope="section"
          sectionTitle="Progressi"
          resetKeys={[tab]}
          onNavigateOverview={() => setTab("overview")}
        >
          <section className="content">
            <div className="page-heading"><span className="eyebrow">PROGRESS CENTER</span><h1>Il tuo percorso.</h1><p>Osservare come ti senti può aiutarti a riconoscere schemi e cambiamenti nel tempo.</p></div>
            <div className="panel progress-panel"><div className="panel-head"><div><span className="eyebrow">CHECK-IN</span><h2>Stress percepito</h2></div><span className="panel-icon"><Activity size={19}/></span></div><div className="chart-placeholder"><div className="chart-y"><span>10</span><span>5</span><span>0</span></div><div className="chart-area"><div className="chart-grid"><i/><i/><i/></div><div className="chart-bars">{(stressHistory.length?stressHistory:[stress]).slice(-14).map((v,i)=><div key={i} className="chart-bar-wrap"><i style={{height:`${Math.max(4,v*10)}%`}}/><span>{i+1}</span></div>)}</div></div></div><p className="chart-note">{consent ? "I valori rappresentano autovalutazioni personali, non misurazioni cliniche. I dati vengono salvati localmente in questo browser." : "Memoria disattivata: i check-in restano visibili solo durante la sessione corrente e non vengono salvati."}</p></div>
            <AppErrorBoundary scope="section" sectionTitle="Andamento emotivo" resetKeys={[tab]}>
              <EmotionalTrendSection trends={emotionalTrends} consent={consent} />
            </AppErrorBoundary>
            <AppErrorBoundary scope="section" sectionTitle="Crescita personale" resetKeys={[tab]}>
              <GrowthDashboardSection goals={growthGoals} preferences={consent ? longTermMemory.preferences : []} missions={missions} checkIns={checkIns} emotionalTrends={emotionalTrends} consent={consent} insightsResult={insightsResult} generatingInsights={generatingInsights} crisisBlocked={sessionCrisisBlocked} onCreateGoal={handleCreateGrowthGoal} onEditGoal={handleEditGrowthGoal} onChangeGoalStatus={handleChangeGrowthGoalStatus} onDeleteGoal={handleDeleteGrowthGoal} onAddGoalStep={handleAddGrowthGoalStep} onToggleGoalStep={handleToggleGrowthGoalStep} onRemoveGoalStep={handleRemoveGrowthGoalStep} onRefreshInsights={(prompt) => void handleRefreshPersonalInsights(prompt)} />
            </AppErrorBoundary>
            <div className="grid two"><div className="metric-card"><div className="metric-top"><span>ULTIMO CHECK-IN</span><HeartPulse size={17}/></div><div className="metric-value">{stress}<small>/10</small></div><span className="metric-caption">Stress percepito oggi</span></div><div className="metric-card"><div className="metric-top"><span>UMORE DICHIARATO</span><Moon size={17}/></div><div className="metric-value text-value">{mood}</div><span className="metric-caption">La tua percezione attuale</span></div></div>
          </section>
        </AppErrorBoundary>
      )}
    </main>

    <nav className="mobile-nav" aria-label="Navigazione mobile">
      <button type="button" className={tab === "overview" ? "active" : ""} onClick={() => setTab("overview")}><Activity size={17}/><span>Panoramica</span></button>
      <button type="button" className={tab === "chat" ? "active" : ""} onClick={() => setTab("chat")}><Brain size={17}/><span>Chat</span></button>
      <button type="button" className={tab === "missions" ? "active" : ""} onClick={() => setTab("missions")}><Sparkles size={17}/><span>Missioni</span></button>
      <button type="button" className={tab === "planning" ? "active" : ""} onClick={() => setTab("planning")}><CalendarCheck size={17}/><span>Piani</span></button>
      <button type="button" className={tab === "proactive" ? "active" : ""} onClick={() => setTab("proactive")}><Lightbulb size={17}/><span>Proattività</span></button>
      <button type="button" className={tab === "orchestration" ? "active" : ""} onClick={() => setTab("orchestration")}><Cpu size={17}/><span>Strumenti</span></button>
      <button type="button" className={tab === "datacenter" ? "active" : ""} onClick={() => setTab("datacenter")}><Database size={17}/><span>Dati</span></button>
      <button type="button" className={tab === "progress" ? "active" : ""} onClick={() => setTab("progress")}><History size={17}/><span>Progressi</span></button>
    </nav>

    {showSettings && <div className="modal-backdrop" onClick={()=>setShowSettings(false)}><div className="settings-modal settings-modal-wide" onClick={e=>e.stopPropagation()}><div className="modal-head"><div><span className="eyebrow">CONFIGURAZIONE</span><h2>Impostazioni AURA</h2></div><button className="icon-btn" onClick={()=>setShowSettings(false)} aria-label="Chiudi impostazioni"><X size={19}/></button></div>
      <section className="panel" aria-labelledby="aura-account-title" style={{ marginBottom: 16 }}>
        <div className="panel-head">
          <div><span className="eyebrow">ACCOUNT AURA</span><h2 id="aura-account-title">Il tuo account</h2></div>
          <span className="panel-icon"><ShieldCheck size={19}/></span>
        </div>
        {Capacitor.isNativePlatform() ? (
          authUser ? (
            <div>
              <p><strong>{authUser.displayName || "Account Google"}</strong></p>
              <p className="chart-note">{authUser.email || "Email non disponibile"}</p>
              <p className="chart-note">Accesso Google attivo su questo dispositivo.</p>
              <button type="button" className="secondary-btn" onClick={() => void handleAuraSignOut()} disabled={authBusy}>
                {authBusy ? "Attendi..." : "Esci dall'account"}
              </button>
            </div>
          ) : (
            <div>
              <p className="chart-note">Accedi con Google per verificare la tua identità. Il login non attiva la memoria emotiva e non modifica il consenso ai dati locali.</p>
              <button type="button" className="primary-btn full" onClick={() => void handleGoogleSignIn()} disabled={authBusy}>
                {authBusy ? "Connessione..." : "Continua con Google"}
              </button>
            </div>
          )
        ) : (
          <p className="chart-note">L'accesso Google è disponibile nella versione Android installata. La modalità web resta utilizzabile senza account.</p>
        )}
        {authError && <p className="chat-error" role="alert">{authError}</p>}
      </section><label className="setting-row"><div><b>Modalità vocale</b><small>Abilita i controlli vocali e la lettura naturale delle risposte in italiano.</small></div><input type="checkbox" checked={voiceModeEnabled} onChange={e=>handleToggleVoiceMode(e.target.checked)} aria-label="Modalità vocale"/></label><label className="setting-row"><div><b>Lettura automatica risposte</b><small>Legge automaticamente le risposte di AURA quando la modalità vocale è attiva.</small></div><input type="checkbox" checked={autoSpeakResponses} onChange={e=>handleToggleAutoSpeak(e.target.checked)} aria-label="Lettura automatica risposte"/></label><label className="setting-row"><div><b>Consenso alla memoria locale</b><small>Salva su questo browser la cronologia recente, preferenze, obiettivi e check-in. Disattivandola, ogni dato salvato viene rimosso.</small></div><input type="checkbox" checked={consent} onChange={e=>handleToggleConsent(e.target.checked)} aria-label="Consenso alla memoria locale"/></label><AppErrorBoundary scope="section" sectionTitle="Gestione memoria" resetKeys={[showSettings]}><MemoryModalSection consent={consent} memory={longTermMemory} onUpdateMemory={handleUpdateLongTermMemory} onExportData={handleExportData} onDeleteMemory={handleDeleteMemory} /></AppErrorBoundary><div className="safety-box"><ShieldCheck size={18}/><span>Contenuti di crisi o informazioni cliniche/sanitarie non vengono mai memorizzati automaticamente. AURA non formula diagnosi mediche né sostituisce un professionista sanitario.</span></div><button className="primary-btn full" onClick={()=>setShowSettings(false)}>Salva e chiudi</button></div></div>}
  </div>;
}
