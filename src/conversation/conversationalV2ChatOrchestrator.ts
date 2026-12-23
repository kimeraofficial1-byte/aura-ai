import {
  evaluateCognitiveSafety,
} from "../cognitive/cognitiveCoordinator";
import type {
  ConsentLifecycleService,
  ConsentLifecycleSnapshot,
} from "../cognitive/consentLifecycleService";
import type { CheckInRecord } from "../memory/types";
import {
  computeProposalDigest,
  ConversationalExecutionEngine,
  createExecutionProposalFromResolution,
  type ConversationalExecutionProposal,
  type ConversationalExecutionResult,
  type ExecutionAuthorizationProof,
  type OperationalRepositoryPort,
} from "./conversationalExecutionEngine";
import { parseConversationalIntentV2 } from "./conversationalIntentParser";
import { resolveConversationalEntities } from "./conversationalEntityResolver";
import {
  buildConversationalV2Response,
  buildExecutionOutcomeResponse,
  buildProposalConfirmationResponse,
  type ConversationalV2Response,
} from "./conversationalV2ResponseBuilder";
import {
  OPERATIONAL_RECENT_REF_SCHEMA_VERSION,
  type ConversationalRecentContext,
  type ConversationalV2Intent,
  type EntityResolutionOutcome,
  type PendingClarificationState,
  type PersistedOperationalRecentRef,
  type RecentOperationalRefStoragePort,
} from "./conversationalV2Types";

const PERSISTED_RECENT_REF_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const SAFE_ENTITY_ID_REGEX = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,119}$/;
const ALLOWED_PERSISTED_REF_KEYS = new Set([
  "schemaVersion",
  "domain",
  "entityId",
  "recordedAt",
]);

function parseAndValidatePersistedRecentRef(
  raw: string | null,
  nowIso: string
): PersistedOperationalRecentRef | null {
  if (!raw || typeof raw !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  const record = parsed as Record<string, unknown>;
  const keys = Object.keys(record);
  if (
    keys.length !== ALLOWED_PERSISTED_REF_KEYS.size ||
    !keys.every((k) => ALLOWED_PERSISTED_REF_KEYS.has(k))
  ) {
    return null;
  }
  if (record.schemaVersion !== OPERATIONAL_RECENT_REF_SCHEMA_VERSION) {
    return null;
  }
  if (record.domain !== "goal" && record.domain !== "plan") {
    return null;
  }
  if (
    typeof record.entityId !== "string" ||
    !SAFE_ENTITY_ID_REGEX.test(record.entityId)
  ) {
    return null;
  }
  if (typeof record.recordedAt !== "string") {
    return null;
  }
  const recordedMs = Date.parse(record.recordedAt);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(recordedMs) || !Number.isFinite(nowMs)) {
    return null;
  }
  if (recordedMs > nowMs || nowMs - recordedMs > PERSISTED_RECENT_REF_TTL_MS) {
    return null;
  }
  return {
    schemaVersion: OPERATIONAL_RECENT_REF_SCHEMA_VERSION,
    domain: record.domain,
    entityId: record.entityId,
    recordedAt: record.recordedAt,
  };
}

const BARE_TEXT_CONFIRMATION_REGEX =
  /^(?:s[ìi]|si|ok|okay|va bene|certo|confermo|conferma|procedi|esegui|fallo|accetto|d'accordo)[.!]?$/i;

const EXPLICIT_PROPOSAL_CANCEL_REGEX =
  /^(?:annulla(?:\s+tutto|\s+la\s+proposta|\s+proposta)?|revoca(?:\s+tutto|\s+la\s+proposta|\s+proposta)?|lascia\s+stare|non\s+procedere|fermati)[.!]?$/i;

const CANCEL_ALL_PROPOSALS_REGEX = /\b(tutto|tutte)\b/i;

function createUniqueRuntimeId(prefix: string): string {
  const rand =
    typeof globalThis.crypto !== "undefined" &&
    typeof globalThis.crypto.randomUUID === "function"
      ? globalThis.crypto.randomUUID().slice(0, 12)
      : `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`;
  return `${prefix}-${rand}`;
}

export interface ConversationalV2PendingProposalEntry {
  proposal: ConversationalExecutionProposal;
  resolution: EntityResolutionOutcome;
  originalInput: string;
  summaryText: string;
  createdAt: string;
}

export interface HandleV2ChatMessageParams {
  input: string;
  repository: OperationalRepositoryPort;
  consentService: ConsentLifecycleService;
  bootRecoveryCompleted: boolean;
  ensureBootRecoveryReady?: () => Promise<boolean>;
  crisisBlocked?: boolean;
  nowIso?: string;
  /** Eventuali check-in già autorizzati: ignorati se il consenso memoria AI non è attivo. */
  checkIns?: ReadonlyArray<CheckInRecord>;
}

export type V2ChatHandleResult =
  | {
      handled: false;
      mode: "delegate_to_existing_chat";
      pendingClarification: PendingClarificationState | null;
      pendingProposals: ReadonlyArray<ConversationalV2PendingProposalEntry>;
      aiMemoryEnabled: boolean;
    }
  | {
      handled: true;
      mode:
        | "safety_blocked"
        | "confirmation_required_via_ui"
        | "clarification_needed"
        | "clarification_cancelled"
        | "resolution_failed"
        | "proposal_awaiting_confirmation"
        | "proposal_cancelled"
        | "read_summary"
        | "recovery_not_ready";
      replyText: string;
      crisisDetected?: boolean;
      response?: ConversationalV2Response;
      resolution?: EntityResolutionOutcome;
      proposal?: ConversationalExecutionProposal;
      pendingClarification: PendingClarificationState | null;
      pendingProposals: ReadonlyArray<ConversationalV2PendingProposalEntry>;
      aiMemoryEnabled: boolean;
      aiMemorySynced: false;
    };

export interface ConfirmV2ProposalParams {
  proposalId: string;
  expectedDigest?: string;
  /** Permette di verificare il rigetto quando una proposta viene alterata dopo la preparazione. */
  proposalSnapshotForVerification?: ConversationalExecutionProposal;
  repository: OperationalRepositoryPort;
  consentService: ConsentLifecycleService;
  bootRecoveryCompleted: boolean;
  ensureBootRecoveryReady?: () => Promise<boolean>;
  crisisBlocked?: boolean;
  /** Deve essere true solo quando l'azione nasce dai controlli espliciti di conferma UI. */
  explicitUiTrigger: boolean;
  nowIso?: string;
}

export interface ConfirmV2ProposalResult {
  executed: boolean;
  crisisDetected?: boolean;
  executionResult: ConversationalExecutionResult;
  response: ConversationalV2Response;
  replyText: string;
  pendingProposals: ReadonlyArray<ConversationalV2PendingProposalEntry>;
  asyncMirrorVerificationNote: string;
  aiMemoryEnabled: boolean;
  aiMemorySynced: false;
}

export interface CancelV2ProposalParams {
  proposalId: string;
  consentService: ConsentLifecycleService;
  crisisBlocked?: boolean;
}

export interface CancelV2ProposalResult {
  cancelled: boolean;
  response: ConversationalV2Response | null;
  replyText: string;
  pendingProposals: ReadonlyArray<ConversationalV2PendingProposalEntry>;
}

export interface ConversationalV2OrchestratorSnapshot {
  pendingClarification: PendingClarificationState | null;
  pendingProposals: ReadonlyArray<ConversationalV2PendingProposalEntry>;
  consumedProposalIdsCount: number;
  recentVerifiedEntity: ConversationalRecentContext | null;
}

function readConsentFlags(
  consentService: ConsentLifecycleService,
  crisisBlocked: boolean
): {
  snapshot: ConsentLifecycleSnapshot | null;
  aiMemoryEnabled: boolean;
  storageVerifiable: boolean;
} {
  try {
    const snapshot = consentService.getSnapshot({ crisisBlocked });
    const storageVerifiable =
      snapshot.storageAvailable && !snapshot.corrupted && !snapshot.aiMemoryCorrupted;
    const aiMemoryEnabled =
      !crisisBlocked &&
      !snapshot.failClosed &&
      storageVerifiable &&
      snapshot.consentState.aiMemoryConsent === true;
    return {
      snapshot,
      aiMemoryEnabled,
      storageVerifiable,
    };
  } catch {
    return {
      snapshot: null,
      aiMemoryEnabled: false,
      storageVerifiable: false,
    };
  }
}

function isBootGateBlockingWrites(repository: OperationalRepositoryPort): boolean {
  const storage = repository.getStorageStatus();
  if (!storage.available) return true;
  const gate = repository.getBootProtectionGateReport();
  return (
    gate.status === "protection_unknown" ||
    gate.status === "protection_unavailable" ||
    gate.status === "protection_corrupted" ||
    gate.status === "blocked_by_tombstone" ||
    gate.status === "blocked_by_guard"
  );
}

/**
 * Orchestratore V2.4 per l'integrazione conversazionale di V2.1, V2.2 e V2.3.
 * Rispetta rigorosamente:
 * 1. Safety Gate prima del parser V2.1.
 * 2. Verifica protezioni/consenso e boot recovery.
 * 3. Risoluzione entità e chiarimenti multi-turno senza scritture premature.
 * 4. Proposte esplicite non dedotte dal linguaggio naturale né eseguite con "sì".
 * 5. Esecuzione esclusivamente tramite V2.2 con ExecutionAuthorizationProof monouso.
 * 6. Risposte naturali e veritiere tramite V2.3.
 */
export class ConversationalV2ChatOrchestrator {
  private readonly executionEngine: ConversationalExecutionEngine;
  private readonly recentRefStorage?: RecentOperationalRefStoragePort;
  private pendingClarification: PendingClarificationState | null = null;
  private pendingProposals: ConversationalV2PendingProposalEntry[] = [];
  private readonly consumedOrInvalidatedProposalIds = new Set<string>();
  private readonly inFlightProposalIds = new Set<string>();
  private recentVerifiedEntity: ConversationalRecentContext | null = null;

  constructor(
    executionEngine?: ConversationalExecutionEngine,
    options?: { recentRefStorage?: RecentOperationalRefStoragePort }
  ) {
    this.executionEngine = executionEngine ?? new ConversationalExecutionEngine();
    this.recentRefStorage = options?.recentRefStorage;
  }

  private persistRecentRef(ctx: ConversationalRecentContext): void {
    if (!this.recentRefStorage) return;
    const payload: PersistedOperationalRecentRef = {
      schemaVersion: OPERATIONAL_RECENT_REF_SCHEMA_VERSION,
      domain: ctx.domain,
      entityId: ctx.entityId,
      recordedAt: ctx.recordedAt,
    };
    try {
      this.recentRefStorage.save(JSON.stringify(payload));
    } catch {
      // Fail-closed: la persistenza del puntatore opzionale non deve mai interrompere o compromettere i dati operativi.
    }
  }

  private clearRecentRef(): void {
    this.recentVerifiedEntity = null;
    if (!this.recentRefStorage) return;
    try {
      this.recentRefStorage.clear();
    } catch {
      // Ignora errori di rimozione storage locale.
    }
  }

  hydrateRecentVerifiedEntity(
    repository: OperationalRepositoryPort,
    params?: { bootRecoveryCompleted?: boolean; nowIso?: string }
  ): ConversationalRecentContext | null {
    if (!this.recentRefStorage || params?.bootRecoveryCompleted !== true) {
      return null;
    }
    const nowIso = params.nowIso ?? new Date().toISOString();
    let raw: string | null = null;
    try {
      raw = this.recentRefStorage.load();
    } catch {
      this.clearRecentRef();
      return null;
    }
    if (!raw) {
      this.recentVerifiedEntity = null;
      return null;
    }

    const validated = parseAndValidatePersistedRecentRef(raw, nowIso);
    if (!validated) {
      this.clearRecentRef();
      return null;
    }

    try {
      const storage = repository.getStorageStatus();
      const gate = repository.getBootProtectionGateReport();
      if (
        !storage.available ||
        gate.status === "protection_unknown" ||
        gate.status === "protection_unavailable" ||
        gate.status === "protection_corrupted"
      ) {
        return null;
      }
      if (
        gate.status === "blocked_by_tombstone" ||
        gate.status === "blocked_by_guard"
      ) {
        this.clearRecentRef();
        return null;
      }
      const snapshot = repository.loadSnapshot();
      const exists =
        validated.domain === "goal"
          ? snapshot.growthGoals.some((g) => g.id === validated.entityId)
          : snapshot.plans.some((p) => p.id === validated.entityId);
      if (!exists) {
        this.clearRecentRef();
        return null;
      }
      const hydrated: ConversationalRecentContext = {
        domain: validated.domain,
        entityId: validated.entityId,
        intent: validated.domain === "plan" ? "READ_PLANS" : "READ_GOALS",
        recordedAt: validated.recordedAt,
        restoredFromPersistence: true,
      };
      this.recentVerifiedEntity = hydrated;
      return { ...hydrated };
    } catch {
      this.clearRecentRef();
      return null;
    }
  }

  getStateSnapshot(): ConversationalV2OrchestratorSnapshot {
    return {
      pendingClarification: this.pendingClarification
        ? structuredClone(this.pendingClarification)
        : null,
      pendingProposals: this.pendingProposals.map((entry) => ({ ...entry })),
      consumedProposalIdsCount: this.consumedOrInvalidatedProposalIds.size,
      recentVerifiedEntity: this.recentVerifiedEntity
        ? { ...this.recentVerifiedEntity }
        : null,
    };
  }

  resetSessionState(): void {
    this.pendingClarification = null;
    this.pendingProposals = [];
    this.inFlightProposalIds.clear();
    this.clearRecentRef();
  }

  private invalidatePendingProposalsOnSafety(): void {
    for (const entry of this.pendingProposals) {
      this.consumedOrInvalidatedProposalIds.add(entry.proposal.proposalId);
    }
    this.pendingProposals = [];
    this.pendingClarification = null;
    this.clearRecentRef();
  }

  private pruneStaleRecentEntity(repository: OperationalRepositoryPort): void {
    if (!this.recentVerifiedEntity) return;
    try {
      const storage = repository.getStorageStatus();
      const gate = repository.getBootProtectionGateReport();
      if (
        !storage.available ||
        gate.status === "protection_unknown" ||
        gate.status === "protection_unavailable" ||
        gate.status === "protection_corrupted"
      ) {
        return;
      }
      const snapshot = repository.loadSnapshot();
      const stillPresent =
        this.recentVerifiedEntity.domain === "goal"
          ? snapshot.growthGoals.some((g) => g.id === this.recentVerifiedEntity!.entityId)
          : snapshot.plans.some((p) => p.id === this.recentVerifiedEntity!.entityId);
      if (!stillPresent) {
        this.clearRecentRef();
      }
    } catch {
      this.clearRecentRef();
    }
  }

  async handleChatMessage(
    params: HandleV2ChatMessageParams
  ): Promise<V2ChatHandleResult> {
    const cleanInput = params.input.trim();
    const crisisBlocked = Boolean(params.crisisBlocked);
    const consentInfo = readConsentFlags(params.consentService, crisisBlocked);

    if (!cleanInput) {
      return {
        handled: false,
        mode: "delegate_to_existing_chat",
        pendingClarification: this.pendingClarification,
        pendingProposals: [...this.pendingProposals],
        aiMemoryEnabled: consentInfo.aiMemoryEnabled,
      };
    }

    // 1–2. Passaggio obbligatorio attraverso il Safety Engine PRIMA del parser V2.1
    const safety = evaluateCognitiveSafety(cleanInput, crisisBlocked);
    if (!safety.safe) {
      this.invalidatePendingProposalsOnSafety();
      return {
        handled: true,
        mode: "safety_blocked",
        crisisDetected: true,
        replyText:
          safety.reply ??
          "Sento che stai attraversando un momento molto difficile. In questo momento la priorità è la tua sicurezza: se sei in pericolo immediato chiama il 112 o contatta una persona fidata o il Telefono Amico (02 2327 2327).",
        pendingClarification: null,
        pendingProposals: [],
        aiMemoryEnabled: false,
        aiMemorySynced: false,
      };
    }

    // 3. Controllo su eventuali risposte testuali di conferma/annullamento quando esistono proposte pendenti
    if (this.pendingProposals.length > 0 && !this.pendingClarification) {
      if (BARE_TEXT_CONFIRMATION_REGEX.test(cleanInput)) {
        const count = this.pendingProposals.length;
        const replyText =
          count > 1
            ? `Hai ${count} proposte in attesa di conferma e non posso considerare "${cleanInput}" come autorizzazione. Usa il pulsante "Conferma" o "Annulla" sulla proposta specifica che vuoi gestire.`
            : "Per sicurezza non posso eseguire la modifica da un semplice messaggio di testo. Usa il pulsante \"Conferma\" oppure \"Annulla\" nel riquadro della proposta qui sotto.";
        return {
          handled: true,
          mode: "confirmation_required_via_ui",
          replyText,
          pendingClarification: this.pendingClarification,
          pendingProposals: [...this.pendingProposals],
          aiMemoryEnabled: consentInfo.aiMemoryEnabled,
          aiMemorySynced: false,
        };
      }

      if (EXPLICIT_PROPOSAL_CANCEL_REGEX.test(cleanInput)) {
        const cancelAll = CANCEL_ALL_PROPOSALS_REGEX.test(cleanInput);
        const targetEntries = cancelAll
          ? [...this.pendingProposals]
          : [this.pendingProposals[this.pendingProposals.length - 1]];

        for (const entry of targetEntries) {
          this.consumedOrInvalidatedProposalIds.add(entry.proposal.proposalId);
        }

        if (cancelAll) {
          this.pendingProposals = [];
        } else {
          this.pendingProposals = this.pendingProposals.slice(0, -1);
        }

        const latest = targetEntries[targetEntries.length - 1];
        const response = buildProposalConfirmationResponse({
          intent: latest.proposal.intent,
          proposal: latest.proposal,
          resolution: latest.resolution,
          cancelled: true,
          aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
        });

        const replyText =
          cancelAll && targetEntries.length > 1
            ? `Ho annullato tutte le ${targetEntries.length} proposte in sospeso. Nessun dato è stato modificato o eliminato.`
            : response.text;

        return {
          handled: true,
          mode: "proposal_cancelled",
          replyText,
          response,
          pendingClarification: this.pendingClarification,
          pendingProposals: [...this.pendingProposals],
          aiMemoryEnabled: consentInfo.aiMemoryEnabled,
          aiMemorySynced: false,
        };
      }
    }

    // 4. Riconoscimento deterministico dell'intento V2.1 (solo dopo Safety Gate positivo)
    const nowIso = params.nowIso ?? new Date().toISOString();
    if (params.bootRecoveryCompleted) {
      this.pruneStaleRecentEntity(params.repository);
    }
    const activeRecentContext = this.recentVerifiedEntity;
    let parsed = parseConversationalIntentV2(
      cleanInput,
      this.pendingClarification,
      activeRecentContext,
      nowIso
    );
    let recentContextForResolution: ConversationalRecentContext | null = activeRecentContext;

    // Un riferimento ripristinato dopo riavvio NON può mai autorizzare o abilitare eliminazioni anaforiche.
    if (
      activeRecentContext?.restoredFromPersistence === true &&
      parsed.matched &&
      (parsed.intent === "DELETE_GOAL" || parsed.intent === "DELETE_PLAN")
    ) {
      recentContextForResolution = null;
      const safeWithoutRecent = parseConversationalIntentV2(
        cleanInput,
        this.pendingClarification,
        null,
        nowIso
      );
      if (!safeWithoutRecent.matched) {
        parsed = safeWithoutRecent;
      } else {
        const hasExplicitTarget =
          Boolean(safeWithoutRecent.slots.targetGoalHint?.trim()) ||
          Boolean(safeWithoutRecent.slots.targetPlanHint?.trim()) ||
          safeWithoutRecent.slots.selectionIndex !== undefined ||
          Boolean(safeWithoutRecent.slots.resolvedTargetId?.trim());
        const isRecencyRef =
          safeWithoutRecent.slots.contextualRef === "recent" ||
          safeWithoutRecent.slots.contextualRef === "last" ||
          safeWithoutRecent.slots.contextualRef === "single_or_latest";
        if (
          (safeWithoutRecent.intent === "DELETE_GOAL" ||
            safeWithoutRecent.intent === "DELETE_PLAN") &&
          isRecencyRef &&
          !hasExplicitTarget
        ) {
          this.pendingClarification = null;
          const noun =
            safeWithoutRecent.intent === "DELETE_PLAN" ? "piano" : "obiettivo";
          const replyText = `Per sicurezza non posso eliminare un ${noun} basandomi su un riferimento ripristinato da una sessione precedente. Specifica esplicitamente quale ${noun} vuoi eliminare.`;
          return {
            handled: true,
            mode: "resolution_failed",
            replyText,
            pendingClarification: null,
            pendingProposals: [...this.pendingProposals],
            aiMemoryEnabled: consentInfo.aiMemoryEnabled,
            aiMemorySynced: false,
          };
        }
        parsed = safeWithoutRecent;
      }
    }

    if (!parsed.matched) {
      if (parsed.clearClarification) {
        this.pendingClarification = null;
      }

      if (parsed.cancelledClarification) {
        return {
          handled: true,
          mode: "clarification_cancelled",
          replyText: "Ho annullato la richiesta. Nessun dato è stato modificato.",
          pendingClarification: null,
          pendingProposals: [...this.pendingProposals],
          aiMemoryEnabled: consentInfo.aiMemoryEnabled,
          aiMemorySynced: false,
        };
      }

      // Richieste CHAT / benessere generiche o fuori perimetro V2.1 restano sul flusso esistente
      return {
        handled: false,
        mode: "delegate_to_existing_chat",
        pendingClarification: this.pendingClarification,
        pendingProposals: [...this.pendingProposals],
        aiMemoryEnabled: consentInfo.aiMemoryEnabled,
      };
    }

    // 5. Verifica completamento boot recovery e stato protezioni prima di operare sui dati
    let effectiveBootReady = params.bootRecoveryCompleted;
    if (!effectiveBootReady && params.ensureBootRecoveryReady) {
      effectiveBootReady = await params.ensureBootRecoveryReady();
    }

    const storageStatus = params.repository.getStorageStatus();
    const bootGate = params.repository.getBootProtectionGateReport();
    const recoveryBlockingForMutation =
      !effectiveBootReady || isBootGateBlockingWrites(params.repository);
    const recoveryBlockingForRead =
      !effectiveBootReady ||
      !storageStatus.available ||
      bootGate.status === "protection_unknown" ||
      bootGate.status === "protection_unavailable" ||
      bootGate.status === "protection_corrupted";

    if (
      (parsed.category === "read" && recoveryBlockingForRead) ||
      (parsed.category !== "read" && recoveryBlockingForMutation)
    ) {
      this.pendingClarification = null;
      const syntheticResult: ConversationalExecutionResult = {
        ok: false,
        status:
          bootGate.status === "protection_corrupted" ? "rejected" : "recovery_not_ready",
        intent: parsed.intent,
        proposalId: "",
        message: bootGate.reason || "Verifica iniziale dell'archivio non ancora completata.",
        aiMemorySynced: false,
        persistedLocally: false,
        verifiedPostWrite: false,
      };
      const response = buildExecutionOutcomeResponse({
        result: syntheticResult,
        aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
      });
      return {
        handled: true,
        mode: "recovery_not_ready",
        replyText: response.text,
        response,
        pendingClarification: null,
        pendingProposals: [...this.pendingProposals],
        aiMemoryEnabled: consentInfo.aiMemoryEnabled,
        aiMemorySynced: false,
      };
    }

    // 6. Risoluzione entità sui dati reali locali
    const snapshot = params.repository.loadSnapshot();
    if (this.recentVerifiedEntity) {
      const stillExists =
        this.recentVerifiedEntity.domain === "goal"
          ? snapshot.growthGoals.some((g) => g.id === this.recentVerifiedEntity!.entityId)
          : snapshot.plans.some((p) => p.id === this.recentVerifiedEntity!.entityId);
      if (!stillExists) {
        this.clearRecentRef();
        recentContextForResolution = null;
      }
    }
    const resolution = resolveConversationalEntities({
      parsed,
      goals: snapshot.growthGoals,
      plans: snapshot.plans,
      pendingClarification: this.pendingClarification,
      recentContext: recentContextForResolution,
      nowIso,
    });

    if (
      resolution.status === "ambiguous" ||
      resolution.status === "insufficient_parameters"
    ) {
      this.pendingClarification = resolution.clarificationState ?? null;
      const response = buildConversationalV2Response({
        intent: parsed.intent,
        resolution,
        aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
      });
      return {
        handled: true,
        mode: "clarification_needed",
        replyText: response.text,
        response,
        resolution,
        pendingClarification: this.pendingClarification,
        pendingProposals: [...this.pendingProposals],
        aiMemoryEnabled: consentInfo.aiMemoryEnabled,
        aiMemorySynced: false,
      };
    }

    if (
      resolution.status === "not_found" ||
      resolution.status === "invalid_contextual_reference"
    ) {
      this.pendingClarification = null;
      const response = buildConversationalV2Response({
        intent: parsed.intent,
        resolution,
        aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
      });
      return {
        handled: true,
        mode: "resolution_failed",
        replyText: response.text,
        response,
        resolution,
        pendingClarification: null,
        pendingProposals: [...this.pendingProposals],
        aiMemoryEnabled: consentInfo.aiMemoryEnabled,
        aiMemorySynced: false,
      };
    }

    // 7a. Richieste READ: mai creare proposte di scrittura; risposta contestuale tramite V2.3
    if (resolution.status === "resolved_read") {
      this.pendingClarification = null;
      const response = buildConversationalV2Response({
        intent: parsed.intent,
        resolution,
        goals: snapshot.growthGoals,
        plans: snapshot.plans,
        missions: snapshot.missions,
        checkIns: consentInfo.aiMemoryEnabled ? params.checkIns : undefined,
        aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
        nowIso,
      });
      return {
        handled: true,
        mode: "read_summary",
        replyText: response.text,
        response,
        resolution,
        pendingClarification: null,
        pendingProposals: [...this.pendingProposals],
        aiMemoryEnabled: consentInfo.aiMemoryEnabled,
        aiMemorySynced: false,
      };
    }

    // 7b. Richieste operative di mutazione -> preparazione proposta (ZERO scritture fino a conferma esplicita UI)
    this.pendingClarification = null;
    const proposal = createExecutionProposalFromResolution({
      proposalId: createUniqueRuntimeId("prop"),
      resolution,
      snapshot,
      createdAt: nowIso,
    });

    const response = buildConversationalV2Response({
      intent: parsed.intent,
      resolution,
      proposal,
      aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
    });

    const entry: ConversationalV2PendingProposalEntry = {
      proposal,
      resolution,
      originalInput: cleanInput,
      summaryText: response.text,
      createdAt: nowIso,
    };

    // Evita duplicati identici se l'utente ripete esattamente la stessa proposta pendente
    const duplicate = this.pendingProposals.find(
      (existing) => existing.proposal.proposalDigest === proposal.proposalDigest
    );
    if (!duplicate) {
      this.pendingProposals = [...this.pendingProposals, entry];
    }

    return {
      handled: true,
      mode: "proposal_awaiting_confirmation",
      replyText: response.text,
      response,
      resolution,
      proposal: duplicate ? duplicate.proposal : proposal,
      pendingClarification: null,
      pendingProposals: [...this.pendingProposals],
      aiMemoryEnabled: consentInfo.aiMemoryEnabled,
      aiMemorySynced: false,
    };
  }

  async confirmProposal(
    params: ConfirmV2ProposalParams
  ): Promise<ConfirmV2ProposalResult> {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const crisisBlocked = Boolean(params.crisisBlocked);
    const consentInfo = readConsentFlags(params.consentService, crisisBlocked);
    const asyncMirrorVerificationNote =
      "La persistenza locale primaria viene verificata in modo sincrono; l'eventuale mirror IndexedDB resta asincrono e non attestato per singola scrittura.";

    // 1. Controllo Safety preventivo anche in fase di conferma
    if (crisisBlocked) {
      this.invalidatePendingProposalsOnSafety();
      const safetyReply =
        "Elaborazione interrotta dal controllo di sicurezza: in questo momento nessuna modifica viene eseguita.";
      const blockedResult: ConversationalExecutionResult = {
        ok: false,
        status: "rejected",
        intent: "READ_GOALS",
        proposalId: params.proposalId,
        message: safetyReply,
        aiMemorySynced: false,
        persistedLocally: false,
        verifiedPostWrite: false,
      };
      const response = buildExecutionOutcomeResponse({
        result: blockedResult,
        aiMemoryConsentEnabled: false,
      });
      return {
        executed: false,
        crisisDetected: true,
        executionResult: blockedResult,
        response,
        replyText: safetyReply,
        pendingProposals: [...this.pendingProposals],
        asyncMirrorVerificationNote,
        aiMemoryEnabled: false,
        aiMemorySynced: false,
      };
    }

    // 2. La conferma deve provenire esclusivamente da controllo UI esplicito
    if (params.explicitUiTrigger !== true) {
      const result: ConversationalExecutionResult = {
        ok: false,
        status: "unauthorized",
        intent: "CREATE_GOAL",
        proposalId: params.proposalId,
        message: "Conferma rifiutata: autorizzazione non generata da controllo esplicito UI.",
        aiMemorySynced: false,
        persistedLocally: false,
        verifiedPostWrite: false,
      };
      const response = buildExecutionOutcomeResponse({
        result,
        aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
      });
      return {
        executed: false,
        executionResult: result,
        response,
        replyText: response.text,
        pendingProposals: [...this.pendingProposals],
        asyncMirrorVerificationNote,
        aiMemoryEnabled: consentInfo.aiMemoryEnabled,
        aiMemorySynced: false,
      };
    }

    // 3. Protezione doppio click / esecuzione concorrente sulla stessa proposta
    if (this.inFlightProposalIds.has(params.proposalId)) {
      const existing = this.pendingProposals.find(
        (p) => p.proposal.proposalId === params.proposalId
      );
      const intent: ConversationalV2Intent = existing?.proposal.intent ?? "EDIT_GOAL";
      const result: ConversationalExecutionResult = {
        ok: false,
        status: "unauthorized",
        intent,
        proposalId: params.proposalId,
        message: "Autorizzazione già in corso o già utilizzata: conferma strettamente monouso.",
        aiMemorySynced: false,
        persistedLocally: false,
        verifiedPostWrite: false,
      };
      const response = buildExecutionOutcomeResponse({
        result,
        proposal: existing?.proposal,
        resolution: existing?.resolution,
        aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
      });
      return {
        executed: false,
        executionResult: result,
        response,
        replyText: response.text,
        pendingProposals: [...this.pendingProposals],
        asyncMirrorVerificationNote,
        aiMemoryEnabled: consentInfo.aiMemoryEnabled,
        aiMemorySynced: false,
      };
    }

    // 4. Verifica associazione esatta a una proposta pendente e mai consumata/revocata
    const entry = this.pendingProposals.find(
      (p) => p.proposal.proposalId === params.proposalId
    );
    if (!entry || this.consumedOrInvalidatedProposalIds.has(params.proposalId)) {
      const alreadyUsed = this.consumedOrInvalidatedProposalIds.has(params.proposalId);
      const result: ConversationalExecutionResult = {
        ok: false,
        status: "unauthorized",
        intent: entry?.proposal.intent ?? "EDIT_GOAL",
        proposalId: params.proposalId,
        message: alreadyUsed
          ? "Autorizzazione già utilizzata o proposta non più valida: ogni conferma è strettamente monouso."
          : "La conferma si riferisce a una proposta non trovata o non più attiva.",
        aiMemorySynced: false,
        persistedLocally: false,
        verifiedPostWrite: false,
      };
      const response = buildExecutionOutcomeResponse({
        result,
        proposal: entry?.proposal,
        resolution: entry?.resolution,
        aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
      });
      return {
        executed: false,
        executionResult: result,
        response,
        replyText: response.text,
        pendingProposals: [...this.pendingProposals],
        asyncMirrorVerificationNote,
        aiMemoryEnabled: consentInfo.aiMemoryEnabled,
        aiMemorySynced: false,
      };
    }

    // 5. Verifica integrità / nessuna modifica post-proposta
    const candidateProposal = params.proposalSnapshotForVerification ?? entry.proposal;
    const computedDigest = computeProposalDigest(candidateProposal);
    if (
      candidateProposal.proposalDigest !== entry.proposal.proposalDigest ||
      computedDigest !== entry.proposal.proposalDigest ||
      (params.expectedDigest && params.expectedDigest !== entry.proposal.proposalDigest)
    ) {
      this.consumedOrInvalidatedProposalIds.add(entry.proposal.proposalId);
      this.pendingProposals = this.pendingProposals.filter(
        (p) => p.proposal.proposalId !== entry.proposal.proposalId
      );
      const result: ConversationalExecutionResult = {
        ok: false,
        status: "unauthorized",
        intent: entry.proposal.intent,
        proposalId: entry.proposal.proposalId,
        message:
          "La proposta è stata modificata o il riferimento non corrisponde: è necessaria una nuova proposta e una nuova conferma.",
        aiMemorySynced: false,
        persistedLocally: false,
        verifiedPostWrite: false,
      };
      const response = buildExecutionOutcomeResponse({
        result,
        proposal: entry.proposal,
        resolution: entry.resolution,
        aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
      });
      return {
        executed: false,
        executionResult: result,
        response,
        replyText: response.text,
        pendingProposals: [...this.pendingProposals],
        asyncMirrorVerificationNote,
        aiMemoryEnabled: consentInfo.aiMemoryEnabled,
        aiMemorySynced: false,
      };
    }

    this.inFlightProposalIds.add(entry.proposal.proposalId);
    try {
      // 6. Attesa completamento boot recovery prima di invocare V2.2
      let effectiveBootReady = params.bootRecoveryCompleted;
      if (!effectiveBootReady && params.ensureBootRecoveryReady) {
        effectiveBootReady = await params.ensureBootRecoveryReady();
      }

      // 7. Costruzione autorizzazione monouso associata in modo univoco alla proposta
      const authorizationProof: ExecutionAuthorizationProof = {
        authorizationId: createUniqueRuntimeId("auth"),
        proposalId: entry.proposal.proposalId,
        proposalDigest: entry.proposal.proposalDigest,
        intent: entry.proposal.intent,
        targetEntityId: entry.proposal.targetEntityId,
        confirmedByUser: true,
        source: "explicit_ui_confirmation",
        grantedAt: nowIso,
        expiresAt: new Date(Date.parse(nowIso) + 60_000).toISOString(),
        singleUseNonce: createUniqueRuntimeId("nonce"),
      };

      // 8. Esecuzione verificata tramite motore V2.2 (con memoria AI sempre disattivata per la persistenza operativa)
      const executionResult = this.executionEngine.execute({
        proposal: entry.proposal,
        authorization: authorizationProof,
        repository: params.repository,
        bootRecoveryCompleted: effectiveBootReady,
        aiMemoryConsentEnabled: false,
        nowIso,
      });

      // Se boot recovery non era pronto, la proposta non ha ancora consumato la conferma in V2.2;
      // in ogni altro caso la proposta e la conferma vengono rimosse per garantire unicità/monouso.
      if (executionResult.status !== "recovery_not_ready") {
        this.consumedOrInvalidatedProposalIds.add(entry.proposal.proposalId);
        this.pendingProposals = this.pendingProposals.filter(
          (p) => p.proposal.proposalId !== entry.proposal.proposalId
        );
      }

      // Aggiornamento contesto recente (RAM + puntatore operativo minimale persistito) dopo scrittura verificata
      if (
        executionResult.ok === true &&
        executionResult.status === "success" &&
        executionResult.verifiedPostWrite === true &&
        executionResult.entity
      ) {
        const ent = executionResult.entity;
        if (ent.kind === "goal" || ent.kind === "goal_step") {
          this.recentVerifiedEntity = {
            domain: "goal",
            entityId: ent.goal.id,
            intent: executionResult.intent,
            recordedAt: nowIso,
            restoredFromPersistence: false,
          };
          this.persistRecentRef(this.recentVerifiedEntity);
        } else if (ent.kind === "plan" || ent.kind === "plan_task") {
          this.recentVerifiedEntity = {
            domain: "plan",
            entityId: ent.plan.id,
            intent: executionResult.intent,
            recordedAt: nowIso,
            restoredFromPersistence: false,
          };
          this.persistRecentRef(this.recentVerifiedEntity);
        } else if (ent.kind === "deleted_goal") {
          if (
            this.recentVerifiedEntity?.domain === "goal" &&
            this.recentVerifiedEntity.entityId === ent.deletedGoalId
          ) {
            this.clearRecentRef();
          }
        } else if (ent.kind === "deleted_plan") {
          if (
            this.recentVerifiedEntity?.domain === "plan" &&
            this.recentVerifiedEntity.entityId === ent.deletedPlanId
          ) {
            this.clearRecentRef();
          }
        }
      }

      // 9. Risposta naturale tramite builder V2.3
      const response = buildExecutionOutcomeResponse({
        result: executionResult,
        proposal: entry.proposal,
        resolution: entry.resolution,
        aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
      });

      return {
        executed: executionResult.ok && executionResult.status === "success",
        executionResult,
        response,
        replyText: response.text,
        pendingProposals: [...this.pendingProposals],
        asyncMirrorVerificationNote,
        aiMemoryEnabled: consentInfo.aiMemoryEnabled,
        aiMemorySynced: false,
      };
    } finally {
      this.inFlightProposalIds.delete(entry.proposal.proposalId);
    }
  }

  cancelProposal(params: CancelV2ProposalParams): CancelV2ProposalResult {
    const consentInfo = readConsentFlags(
      params.consentService,
      Boolean(params.crisisBlocked)
    );
    const entry = this.pendingProposals.find(
      (p) => p.proposal.proposalId === params.proposalId
    );
    if (!entry) {
      return {
        cancelled: false,
        response: null,
        replyText: "La proposta indicata non risulta più attiva.",
        pendingProposals: [...this.pendingProposals],
      };
    }

    this.consumedOrInvalidatedProposalIds.add(entry.proposal.proposalId);
    this.pendingProposals = this.pendingProposals.filter(
      (p) => p.proposal.proposalId !== entry.proposal.proposalId
    );

    const response = buildProposalConfirmationResponse({
      intent: entry.proposal.intent,
      proposal: entry.proposal,
      resolution: entry.resolution,
      cancelled: true,
      aiMemoryConsentEnabled: consentInfo.aiMemoryEnabled,
    });

    return {
      cancelled: true,
      response,
      replyText: response.text,
      pendingProposals: [...this.pendingProposals],
    };
  }
}
