import {
  ADAPTIVE_LEARNING_STORAGE_KEY,
  AdaptiveLearningEngine,
} from "./adaptiveLearningEngine";
import { evaluateAssociativeAccess } from "./associativeMemoryGuard";
import {
  type AssociativeAccessDecision,
  type AssociativeConsentScope,
  type AssociativeGuardBlockReason,
  type AssociativeOperationType,
} from "./associativeTypes";
import {
  ExperienceGraphEngine,
  type GraphClearResult,
} from "./experienceGraphEngine";
import {
  KNOWLEDGE_EVOLUTION_STORAGE_KEY,
  KnowledgeEvolutionStore,
} from "./knowledgeEvolutionStore";
import { evaluateLearningSafety } from "./learningSafetyGuard";
import type { LearningConsentState } from "./selfLearningTypes";
import {
  AuraMemoryStore,
  clearForcedAiMemoryRevocationsForTests,
  MEMORY_STORAGE_KEYS,
  setForcedAiMemoryRevocation,
} from "../memory/storage";
import {
  LocalStorageAdapter,
  type MinimalWebStorage,
} from "../persistence/storageAdapters";
import type { StorageAdapter } from "../persistence/types";

export const AI_MEMORY_CONSENT_STORAGE_KEY = MEMORY_STORAGE_KEYS.consent;
export const LEARNING_CONSENT_STORAGE_KEY = "aura_learning_consent_v1";

const ALL_SCOPES: readonly AssociativeConsentScope[] = [
  "operational",
  "ai_memory",
  "learning",
  "session_ephemeral",
];

const PERSISTENT_SCOPES: readonly AssociativeConsentScope[] = [
  "operational",
  "ai_memory",
  "learning",
];

export interface PersistedLearningConsentRead {
  learningConsent: boolean;
  revokedAt?: string;
}

export interface ConsentLifecycleSnapshot {
  consentState: LearningConsentState;
  consentEpoch: number;
  failClosed: boolean;
  corrupted: boolean;
  aiMemoryCorrupted: boolean;
  learningCorrupted: boolean;
  storageAvailable: boolean;
  operationalInNoConsentMode: boolean;
  allowedScopes: AssociativeConsentScope[];
  sessionEphemeralActive: boolean;
  updatedAt: string | null;
  aiMemoryUpdatedAt?: string | null;
}

export interface ConsentLifecycleServiceOptions {
  storage?: StorageAdapter | MinimalWebStorage | null;
  memoryStore?: AuraMemoryStore;
  experienceGraph?: ExperienceGraphEngine;
  knowledgeStore?: KnowledgeEvolutionStore;
  adaptiveEngine?: AdaptiveLearningEngine;
  operationalInNoConsentMode?: boolean;
  sessionEphemeralActive?: boolean;
}

export interface ResolveAllowedScopesOptions {
  consentState?: LearningConsentState;
  operationalInNoConsentMode?: boolean;
  includeSessionEphemeral?: boolean;
  crisisBlocked?: boolean;
  storageAvailable?: boolean;
  aiMemoryCorrupted?: boolean;
  learningCorrupted?: boolean;
  requestedScopes?: readonly AssociativeConsentScope[];
}

export interface ConsentMutationResult {
  allowed: boolean;
  failClosed: boolean;
  reason: string;
  blockedBy?: AssociativeGuardBlockReason;
  snapshot: ConsentLifecycleSnapshot;
}

export interface ConsentRevocationResult {
  revoked: boolean;
  dataCleared: boolean;
  partialFailure: boolean;
  errors: string[];
  reason: string;
  removedNodesCount?: number;
  removedEdgesCount?: number;
  snapshot: ConsentLifecycleSnapshot;
}

export interface ClearScopeLifecycleResult {
  allowed: boolean;
  failClosed: boolean;
  cleared: boolean;
  partialFailure: boolean;
  scope: AssociativeConsentScope;
  removedNodesCount: number;
  removedEdgesCount: number;
  errors: string[];
  reason: string;
  blockedBy?: AssociativeGuardBlockReason;
  decision?: AssociativeAccessDecision;
  snapshot: ConsentLifecycleSnapshot;
}

export interface ConsentAccessAssertionResult {
  allowed: boolean;
  failClosed: boolean;
  staleEpoch: boolean;
  reason: string;
  blockedBy?: AssociativeGuardBlockReason;
  decision?: AssociativeAccessDecision;
  snapshot: ConsentLifecycleSnapshot;
}

export interface UpdateAuthorizationsInput {
  aiMemoryConsent?: boolean;
  learningConsent?: boolean;
  operationalInNoConsentMode?: boolean;
  clearLearningData?: boolean;
  explicitClearRequested?: boolean;
  clearSessionEphemeral?: boolean;
  crisisBlocked?: boolean;
  nowIso?: string;
}

export interface UpdateAuthorizationsResult {
  allowed: boolean;
  partialFailure: boolean;
  errors: string[];
  reason: string;
  aiMemoryResult?: ConsentMutationResult | ConsentRevocationResult;
  learningResult?: ConsentMutationResult | ConsentRevocationResult;
  snapshot: ConsentLifecycleSnapshot;
}

export interface StorageSyncEventLike {
  key?: string | null;
  newValue?: string | null;
  oldValue?: string | null;
}

export type ConsentLifecycleListener = (snapshot: ConsentLifecycleSnapshot) => void;

function isStorageAdapterLike(value: unknown): value is StorageAdapter {
  return (
    Boolean(value) &&
    typeof value === "object" &&
    typeof (value as StorageAdapter).isAvailable === "function" &&
    typeof (value as StorageAdapter).getItem === "function" &&
    typeof (value as StorageAdapter).setItem === "function" &&
    typeof (value as StorageAdapter).removeItem === "function"
  );
}

function isServiceOptionsObject(
  value: unknown
): value is ConsentLifecycleServiceOptions {
  if (!value || typeof value !== "object") return false;
  if (isStorageAdapterLike(value)) return false;
  if (typeof (value as MinimalWebStorage).getItem === "function") return false;
  return true;
}

function getBrowserLocalStorageSafe(): {
  storage: MinimalWebStorage | null;
  accessBlocked: boolean;
} {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return { storage: window.localStorage, accessBlocked: false };
    }
    return { storage: null, accessBlocked: false };
  } catch {
    return { storage: null, accessBlocked: true };
  }
}

function resolveRawWebStorage(
  storage?: StorageAdapter | MinimalWebStorage | null
): {
  rawWebStorage: MinimalWebStorage | null;
  accessBlocked: boolean;
} {
  if (storage === null) {
    return { rawWebStorage: null, accessBlocked: false };
  }
  if (storage === undefined) {
    const browser = getBrowserLocalStorageSafe();
    return {
      rawWebStorage: browser.storage,
      accessBlocked: browser.accessBlocked,
    };
  }
  if (isStorageAdapterLike(storage)) {
    return { rawWebStorage: null, accessBlocked: false };
  }
  return { rawWebStorage: storage, accessBlocked: false };
}

function toStorageAdapter(
  storage?: StorageAdapter | MinimalWebStorage | null
): StorageAdapter {
  if (storage === null) {
    return new LocalStorageAdapter(null);
  }
  if (storage === undefined) {
    const browser = getBrowserLocalStorageSafe();
    return new LocalStorageAdapter(browser.storage);
  }
  if (isStorageAdapterLike(storage)) {
    return storage;
  }
  return new LocalStorageAdapter(storage);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseAiMemoryConsentRaw(raw: string | null): {
  enabled: boolean;
  updatedAt: string | null;
  corrupted: boolean;
} {
  if (raw === null) {
    return { enabled: false, updatedAt: null, corrupted: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || typeof parsed.enabled !== "boolean") {
      return { enabled: false, updatedAt: null, corrupted: true };
    }
    const updatedAt =
      parsed.updatedAt === null || parsed.updatedAt === undefined
        ? null
        : typeof parsed.updatedAt === "string"
          ? parsed.updatedAt
          : null;
    if (
      parsed.updatedAt !== undefined &&
      parsed.updatedAt !== null &&
      typeof parsed.updatedAt !== "string"
    ) {
      return { enabled: false, updatedAt: null, corrupted: true };
    }
    return {
      enabled: parsed.enabled === true,
      updatedAt,
      corrupted: false,
    };
  } catch {
    return { enabled: false, updatedAt: null, corrupted: true };
  }
}

function parseLearningConsentRaw(raw: string | null): {
  learningConsent: boolean;
  revokedAt?: string;
  corrupted: boolean;
} {
  if (raw === null) {
    return { learningConsent: false, corrupted: false };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!isPlainRecord(parsed) || typeof parsed.learningConsent !== "boolean") {
      return { learningConsent: false, corrupted: true };
    }
    if (parsed.revokedAt !== undefined && typeof parsed.revokedAt !== "string") {
      return { learningConsent: false, corrupted: true };
    }
    const revokedAt =
      typeof parsed.revokedAt === "string" ? parsed.revokedAt : undefined;
    // Se esiste un revokedAt valorizzato insieme a learningConsent=true, fail-closed
    if (parsed.learningConsent === true && revokedAt) {
      return { learningConsent: false, revokedAt, corrupted: true };
    }
    return {
      learningConsent: parsed.learningConsent === true,
      revokedAt,
      corrupted: false,
    };
  } catch {
    return { learningConsent: false, corrupted: true };
  }
}

/**
 * Lettura in sola modalità fail-closed del consenso Adaptive Learning da uno storage arbitrario.
 */
export function readPersistedLearningConsentReadOnly(
  storage?: Pick<MinimalWebStorage, "getItem"> | null
): PersistedLearningConsentRead {
  try {
    const targetStorage =
      storage !== undefined
        ? storage
        : typeof window !== "undefined" && window.localStorage
          ? window.localStorage
          : null;
    if (!targetStorage) return { learningConsent: false };
    const raw = targetStorage.getItem(LEARNING_CONSENT_STORAGE_KEY);
    const parsed = parseLearningConsentRaw(raw);
    return {
      learningConsent: !parsed.corrupted && parsed.learningConsent === true,
      ...(parsed.revokedAt ? { revokedAt: parsed.revokedAt } : {}),
    };
  } catch {
    return { learningConsent: false };
  }
}

/**
 * ConsentLifecycleService (Fase 11.2.5-B):
 * Sorgente centralizzata, deterministica e fail-closed per:
 * - AI Personal Memory Consent (`aura.memory.consent.v1`)
 * - Adaptive Learning Consent (`aura_learning_consent_v1`)
 * - Partizioni associative (`operational`, `ai_memory`, `learning`, `session_ephemeral`)
 * - Invalidazione immediata via `consentEpoch` e sincronizzazione `storage`.
 */
export class ConsentLifecycleService {
  private readonly adapter: StorageAdapter;
  private readonly rawWebStorage: MinimalWebStorage | null;
  private readonly storageAccessBlocked: boolean;
  private memoryStore: AuraMemoryStore;
  private experienceGraph: ExperienceGraphEngine;
  private knowledgeStore: KnowledgeEvolutionStore;
  private adaptiveEngine: AdaptiveLearningEngine;
  private defaultOperationalInNoConsentMode: boolean;
  private sessionEphemeralEnabled: boolean;
  private consentEpoch = 1;
  private lastObservedSignature: string | null = null;
  private readonly forcedRevoked = {
    aiMemory: false,
    learning: false,
    learningRevokedAt: undefined as string | undefined,
  };
  private readonly listeners = new Set<ConsentLifecycleListener>();
  private readonly storageListenerAttachments = new Map<
    Pick<Window, "addEventListener" | "removeEventListener">,
    { count: number; handler: (event: StorageEvent) => void }
  >();

  constructor(
    storageOrOptions?:
      | StorageAdapter
      | MinimalWebStorage
      | ConsentLifecycleServiceOptions
      | null,
    extraOptions?: Omit<ConsentLifecycleServiceOptions, "storage">
  ) {
    const opts: ConsentLifecycleServiceOptions = isServiceOptionsObject(
      storageOrOptions
    )
      ? storageOrOptions
      : { ...(extraOptions ?? {}), storage: storageOrOptions };

    const rawInfo = resolveRawWebStorage(opts.storage);
    this.rawWebStorage = rawInfo.rawWebStorage;
    this.storageAccessBlocked = rawInfo.accessBlocked;
    this.adapter = toStorageAdapter(opts.storage);
    this.memoryStore = opts.memoryStore ?? new AuraMemoryStore(this.adapter);
    this.experienceGraph =
      opts.experienceGraph ?? new ExperienceGraphEngine(this.adapter);
    this.knowledgeStore =
      opts.knowledgeStore ?? new KnowledgeEvolutionStore(this.adapter);
    this.adaptiveEngine =
      opts.adaptiveEngine ?? new AdaptiveLearningEngine(this.adapter);
    this.defaultOperationalInNoConsentMode =
      opts.operationalInNoConsentMode === true;
    this.sessionEphemeralEnabled = opts.sessionEphemeralActive !== false;

    // Registra la firma iniziale senza incrementare l'epoch iniziale (parte da 1)
    const initial = this.readSnapshotInternal({
      bumpOnExternalChange: false,
    });
    this.lastObservedSignature = this.buildSignature(initial);
  }

  /**
   * Aggiorna i riferimenti ai collaborator in caso di riutilizzo del singleton
   * da componenti diversi nello stesso tab.
   */
  attachCollaborators(opts?: ConsentLifecycleServiceOptions): void {
    if (!opts) return;
    if (opts.memoryStore) {
      this.memoryStore = opts.memoryStore;
      setForcedAiMemoryRevocation(
        this.memoryStore.getDriver(),
        this.forcedRevoked.aiMemory
      );
    }
    if (opts.experienceGraph) {
      this.experienceGraph = opts.experienceGraph;
    }
    if (opts.knowledgeStore) {
      this.knowledgeStore = opts.knowledgeStore;
    }
    if (opts.adaptiveEngine) {
      this.adaptiveEngine = opts.adaptiveEngine;
    }
  }

  private syncForcedAiMemoryRevocation(revoked: boolean): void {
    setForcedAiMemoryRevocation(this.adapter, revoked);
    if (this.rawWebStorage) {
      setForcedAiMemoryRevocation(this.rawWebStorage, revoked);
    }
    setForcedAiMemoryRevocation(this.memoryStore.getDriver(), revoked);
  }

  private buildSignature(snapshot: {
    consentState: LearningConsentState;
    aiMemoryUpdatedAt?: string | null;
    aiMemoryCorrupted: boolean;
    learningCorrupted: boolean;
    storageAvailable: boolean;
    operationalInNoConsentMode: boolean;
    sessionEphemeralActive: boolean;
  }): string {
    return [
      snapshot.consentState.aiMemoryConsent,
      snapshot.consentState.learningConsent,
      snapshot.consentState.revokedAt ?? "",
      snapshot.aiMemoryUpdatedAt ?? "",
      snapshot.aiMemoryCorrupted,
      snapshot.learningCorrupted,
      snapshot.storageAvailable,
      snapshot.operationalInNoConsentMode,
      snapshot.sessionEphemeralActive,
    ].join("|");
  }

  private safeReadItem(key: string): { raw: string | null; failed: boolean } {
    if (this.storageAccessBlocked) {
      return { raw: null, failed: true };
    }
    if (!this.adapter.isAvailable()) {
      return { raw: null, failed: false };
    }
    try {
      // Se è presente il WebStorage sottostante (es. window.localStorage o mock WebStorage),
      // interrogalo direttamente per non mascherare eventuali SecurityError di LocalStorageAdapter.
      if (this.rawWebStorage) {
        return { raw: this.rawWebStorage.getItem(key), failed: false };
      }
      return { raw: this.adapter.getItem(key), failed: false };
    } catch {
      return { raw: null, failed: true };
    }
  }

  private readSnapshotInternal(options?: {
    crisisBlocked?: boolean;
    operationalInNoConsentMode?: boolean;
    bumpOnExternalChange?: boolean;
  }): ConsentLifecycleSnapshot {
    const storageAvailable =
      !this.storageAccessBlocked && this.adapter.isAvailable();
    const operationalOptIn =
      options?.operationalInNoConsentMode !== undefined
        ? options.operationalInNoConsentMode === true
        : this.defaultOperationalInNoConsentMode;
    const crisisBlocked = options?.crisisBlocked === true;

    let aiMemoryConsent = false;
    let aiMemoryUpdatedAt: string | null = null;
    let aiMemoryCorrupted = false;

    let learningConsent = false;
    let learningRevokedAt: string | undefined;
    let learningCorrupted = false;

    if (this.storageAccessBlocked) {
      aiMemoryCorrupted = true;
      learningCorrupted = true;
    } else if (storageAvailable) {
      const rawAi = this.safeReadItem(AI_MEMORY_CONSENT_STORAGE_KEY);
      if (rawAi.failed) {
        aiMemoryConsent = false;
        aiMemoryCorrupted = true;
      } else {
        const parsedAi = parseAiMemoryConsentRaw(rawAi.raw);
        aiMemoryConsent = parsedAi.enabled;
        aiMemoryUpdatedAt = parsedAi.updatedAt;
        aiMemoryCorrupted = parsedAi.corrupted;
      }

      const rawLearn = this.safeReadItem(LEARNING_CONSENT_STORAGE_KEY);
      if (rawLearn.failed) {
        learningConsent = false;
        learningCorrupted = true;
      } else {
        const parsedLearn = parseLearningConsentRaw(rawLearn.raw);
        learningConsent = parsedLearn.learningConsent;
        learningRevokedAt = parsedLearn.revokedAt;
        learningCorrupted = parsedLearn.corrupted;
      }
    }

    // Se una precedente revoca in memoria non è riuscita a scrivere su disco, mantieni revoca attiva
    if (this.forcedRevoked.aiMemory) {
      aiMemoryConsent = false;
      aiMemoryUpdatedAt = null;
    }
    if (this.forcedRevoked.learning) {
      learningConsent = false;
      learningRevokedAt =
        learningRevokedAt ?? this.forcedRevoked.learningRevokedAt;
    }

    const consentState: LearningConsentState = {
      learningConsent,
      aiMemoryConsent,
      ...(learningRevokedAt ? { revokedAt: learningRevokedAt } : {}),
    };

    const sessionEphemeralActive =
      !crisisBlocked && this.sessionEphemeralEnabled;

    const sig = this.buildSignature({
      consentState,
      aiMemoryUpdatedAt,
      aiMemoryCorrupted,
      learningCorrupted,
      storageAvailable,
      operationalInNoConsentMode: operationalOptIn,
      sessionEphemeralActive,
    });

    if (
      options?.bumpOnExternalChange !== false &&
      this.lastObservedSignature !== null &&
      sig !== this.lastObservedSignature
    ) {
      this.consentEpoch += 1;
    }
    if (options?.operationalInNoConsentMode === undefined && !crisisBlocked) {
      this.lastObservedSignature = sig;
    }

    const allowedScopes = this.resolveEffectiveAllowedScopes({
      consentState,
      operationalInNoConsentMode: operationalOptIn,
      includeSessionEphemeral: sessionEphemeralActive,
      crisisBlocked,
      storageAvailable,
      aiMemoryCorrupted,
      learningCorrupted,
    });

    const corrupted = aiMemoryCorrupted || learningCorrupted;
    const failClosed =
      !storageAvailable ||
      corrupted ||
      crisisBlocked ||
      this.forcedRevoked.aiMemory ||
      this.forcedRevoked.learning;

    return {
      consentState,
      consentEpoch: this.consentEpoch,
      failClosed,
      corrupted,
      aiMemoryCorrupted,
      learningCorrupted,
      storageAvailable,
      operationalInNoConsentMode: operationalOptIn,
      allowedScopes,
      sessionEphemeralActive,
      updatedAt: aiMemoryUpdatedAt ?? learningRevokedAt ?? null,
      aiMemoryUpdatedAt,
    };
  }

  private bumpEpochAndNotify(
    options?: {
      crisisBlocked?: boolean;
      operationalInNoConsentMode?: boolean;
    }
  ): ConsentLifecycleSnapshot {
    this.consentEpoch += 1;
    const snap = this.readSnapshotInternal({
      ...options,
      bumpOnExternalChange: false,
    });
    this.lastObservedSignature = this.buildSignature(snap);
    this.notifyListeners(snap);
    return snap;
  }

  private notifyListeners(snapshot: ConsentLifecycleSnapshot): void {
    for (const listener of this.listeners) {
      try {
        listener(snapshot);
      } catch {
        // Isola eventuali errori dei subscriber in UI/test
      }
    }
  }

  getSnapshot(options?: {
    crisisBlocked?: boolean;
    operationalInNoConsentMode?: boolean;
    nowIso?: string;
  }): ConsentLifecycleSnapshot {
    return this.readSnapshotInternal({
      crisisBlocked: options?.crisisBlocked,
      operationalInNoConsentMode: options?.operationalInNoConsentMode,
      bumpOnExternalChange: true,
    });
  }

  getLearningConsentState(options?: {
    explicitClearRequested?: boolean;
    crisisBlocked?: boolean;
  }): LearningConsentState {
    const snapshot = this.getSnapshot({
      crisisBlocked: options?.crisisBlocked,
    });
    return {
      learningConsent: snapshot.consentState.learningConsent === true,
      aiMemoryConsent: snapshot.consentState.aiMemoryConsent === true,
      ...(snapshot.consentState.revokedAt
        ? { revokedAt: snapshot.consentState.revokedAt }
        : {}),
      ...(options?.explicitClearRequested === true
        ? { explicitClearRequested: true }
        : {}),
    };
  }

  resolveEffectiveAllowedScopes(
    options?: ResolveAllowedScopesOptions
  ): AssociativeConsentScope[] {
    if (options?.crisisBlocked === true) {
      return [];
    }

    const storageAvailable =
      options?.storageAvailable !== undefined
        ? options.storageAvailable
        : this.adapter.isAvailable();

    const consentState: LearningConsentState = options?.consentState
      ? options.consentState
      : this.readSnapshotInternal({
          bumpOnExternalChange: false,
        }).consentState;

    const aiMemoryCorrupted = options?.aiMemoryCorrupted === true;
    const learningCorrupted = options?.learningCorrupted === true;

    const aiMemoryAllowed =
      storageAvailable &&
      !aiMemoryCorrupted &&
      consentState.aiMemoryConsent === true;
    const learningAllowed =
      storageAvailable &&
      !learningCorrupted &&
      consentState.learningConsent === true;
    const operationalOptIn =
      options?.operationalInNoConsentMode !== undefined
        ? options.operationalInNoConsentMode === true
        : this.defaultOperationalInNoConsentMode;
    const operationalAllowed =
      storageAvailable && (aiMemoryAllowed || operationalOptIn);
    const sessionAllowed =
      options?.includeSessionEphemeral !== undefined
        ? options.includeSessionEphemeral === true
        : this.sessionEphemeralEnabled;

    const candidates =
      options?.requestedScopes && options.requestedScopes.length > 0
        ? Array.from(
            new Set(
              options.requestedScopes.filter((s): s is AssociativeConsentScope =>
                ALL_SCOPES.includes(s)
              )
            )
          )
        : [...ALL_SCOPES];

    const allowed: AssociativeConsentScope[] = [];
    for (const scope of candidates) {
      if (scope === "operational" && operationalAllowed) {
        allowed.push(scope);
      } else if (scope === "ai_memory" && aiMemoryAllowed) {
        allowed.push(scope);
      } else if (scope === "learning" && learningAllowed) {
        allowed.push(scope);
      } else if (scope === "session_ephemeral" && sessionAllowed) {
        allowed.push(scope);
      }
    }
    return allowed;
  }

  grantAiMemoryConsent(
    nowIso = new Date().toISOString()
  ): ConsentMutationResult {
    if (this.storageAccessBlocked || !this.adapter.isAvailable()) {
      const snapshot = this.getSnapshot();
      return {
        allowed: false,
        failClosed: true,
        blockedBy: "storage_unavailable",
        reason:
          "Storage locale non disponibile: impossibile attivare il consenso Memoria Personale AI.",
        snapshot,
      };
    }

    try {
      this.adapter.setItem(
        AI_MEMORY_CONSENT_STORAGE_KEY,
        JSON.stringify({ enabled: true, updatedAt: nowIso })
      );
      this.forcedRevoked.aiMemory = false;
      this.syncForcedAiMemoryRevocation(false);
      const memoryDriver = this.memoryStore.getDriver();
      if (memoryDriver !== this.adapter && memoryDriver !== this.rawWebStorage) {
        this.memoryStore.setConsent(true, nowIso);
      } else {
        this.memoryStore.notifyConsentChange({
          enabled: true,
          updatedAt: nowIso,
        });
      }
      const snapshot = this.bumpEpochAndNotify();
      return {
        allowed: true,
        failClosed: false,
        reason:
          "Consenso Memoria Personale AI attivato (indipendente da Adaptive Learning).",
        snapshot,
      };
    } catch {
      const snapshot = this.getSnapshot();
      return {
        allowed: false,
        failClosed: true,
        blockedBy: "storage_unavailable",
        reason:
          "Errore di scrittura nello storage durante l'attivazione della Memoria AI (fail-closed).",
        snapshot,
      };
    }
  }

  revokeAiMemoryConsent(options?: {
    clearSessionEphemeral?: boolean;
    nowIso?: string;
  }): ConsentRevocationResult {
    const nowIso = options?.nowIso ?? new Date().toISOString();
    const errors: string[] = [];
    const currentLearning = this.readSnapshotInternal({
      bumpOnExternalChange: false,
    }).consentState.learningConsent;

    // 1. Persisti e forza immediatamente la revoca PRIMA delle cancellazioni
    this.forcedRevoked.aiMemory = true;
    this.syncForcedAiMemoryRevocation(true);

    let consentPersisted = false;
    if (!this.storageAccessBlocked && this.adapter.isAvailable()) {
      try {
        this.adapter.setItem(
          AI_MEMORY_CONSENT_STORAGE_KEY,
          JSON.stringify({ enabled: false, updatedAt: nowIso })
        );
        consentPersisted = true;
        this.forcedRevoked.aiMemory = false;
        this.syncForcedAiMemoryRevocation(false);
      } catch (err) {
        errors.push(
          err instanceof Error
            ? `Persistenza revoca AI Memory fallita: ${err.message}`
            : "Persistenza revoca AI Memory fallita."
        );
      }
    } else {
      errors.push("Storage non disponibile durante la persistenza della revoca.");
    }

    // Notifica sempre memoryStore della revoca immediata
    this.memoryStore.notifyConsentChange({ enabled: false, updatedAt: nowIso });

    // 2. Incrementa subito l'epoch e notifica i listener per invalidare i contesti precedenti
    this.bumpEpochAndNotify();

    // 3. Cancella i dati personali previsti da AuraMemoryStore
    let personalMemoryCleared = false;
    try {
      this.memoryStore.clearAllPersonalMemory();
      personalMemoryCleared = true;
    } catch (err) {
      errors.push(
        err instanceof Error
          ? `Cancellazione AuraMemoryStore fallita: ${err.message}`
          : "Cancellazione AuraMemoryStore fallita."
      );
    }

    // 4. Cancella la partizione associativa ai_memory e gli archi/riferimenti residui cross-scope
    let associativeCleared = false;
    let removedNodesCount = 0;
    let removedEdgesCount = 0;
    try {
      const clearRes: GraphClearResult = this.experienceGraph.clearScope(
        "ai_memory",
        {
          learningConsent: currentLearning,
          aiMemoryConsent: false,
          explicitClearRequested: true,
        },
        { nowIso }
      );
      associativeCleared = clearRes.cleared;
      removedNodesCount = clearRes.removedNodesCount;
      removedEdgesCount = clearRes.removedEdgesCount;
      if (!clearRes.cleared) {
        errors.push(clearRes.reason);
      }
    } catch (err) {
      errors.push(
        err instanceof Error
          ? `Cancellazione partizione associativa ai_memory fallita: ${err.message}`
          : "Cancellazione partizione associativa ai_memory fallita."
      );
    }

    // 5. Eventuale pulizia esplicita di session_ephemeral in RAM
    let sessionCleared = true;
    if (options?.clearSessionEphemeral === true) {
      const sessionRes = this.clearSessionEphemeral(nowIso);
      if (!sessionRes.cleared) {
        sessionCleared = false;
        errors.push(sessionRes.reason);
      }
    }

    const snapshot = this.getSnapshot();
    const dataCleared =
      personalMemoryCleared && associativeCleared && sessionCleared && errors.length === 0;
    const partialFailure = !dataCleared || !consentPersisted;

    return {
      revoked: true,
      dataCleared,
      partialFailure,
      errors,
      removedNodesCount,
      removedEdgesCount,
      reason: partialFailure
        ? `Consenso AI Memory revocato immediatamente (accesso bloccato), ma la cancellazione dei dati è risultata parziale: ${errors.join(" ")}`
        : "Consenso AI Memory revocato immediatamente: memoria personale e partizione associativa ai_memory eliminate (learning intatto).",
      snapshot,
    };
  }

  grantLearningConsent(
    _nowIso = new Date().toISOString()
  ): ConsentMutationResult {
    if (!this.adapter.isAvailable()) {
      const snapshot = this.getSnapshot();
      return {
        allowed: false,
        failClosed: true,
        blockedBy: "storage_unavailable",
        reason:
          "Storage locale non disponibile: impossibile attivare il consenso Adaptive Learning.",
        snapshot,
      };
    }

    try {
      this.adapter.setItem(
        LEARNING_CONSENT_STORAGE_KEY,
        JSON.stringify({ learningConsent: true })
      );
      this.forcedRevoked.learning = false;
      this.forcedRevoked.learningRevokedAt = undefined;
      const snapshot = this.bumpEpochAndNotify();
      return {
        allowed: true,
        failClosed: false,
        reason:
          "Consenso Adaptive Learning attivato (indipendente da Memoria Personale AI).",
        snapshot,
      };
    } catch {
      const snapshot = this.getSnapshot();
      return {
        allowed: false,
        failClosed: true,
        blockedBy: "storage_unavailable",
        reason:
          "Errore di scrittura nello storage durante l'attivazione dell'apprendimento (fail-closed).",
        snapshot,
      };
    }
  }

  revokeLearningConsent(options?: {
    clearLearningData?: boolean;
    explicitClearRequested?: boolean;
    crisisBlocked?: boolean;
    nowIso?: string;
  }): ConsentRevocationResult {
    const nowIso = options?.nowIso ?? new Date().toISOString();
    const errors: string[] = [];
    const currentAi = this.readSnapshotInternal({
      bumpOnExternalChange: false,
    }).consentState.aiMemoryConsent;

    // 1. Persisti e forza immediatamente la revoca senza toccare i dati esistenti
    this.forcedRevoked.learning = true;
    this.forcedRevoked.learningRevokedAt = nowIso;

    if (this.adapter.isAvailable()) {
      try {
        this.adapter.setItem(
          LEARNING_CONSENT_STORAGE_KEY,
          JSON.stringify({ learningConsent: false, revokedAt: nowIso })
        );
        this.forcedRevoked.learning = false;
        this.forcedRevoked.learningRevokedAt = undefined;
      } catch (err) {
        errors.push(
          err instanceof Error
            ? `Persistenza revoca Adaptive Learning fallita: ${err.message}`
            : "Persistenza revoca Adaptive Learning fallita."
        );
      }
    } else {
      errors.push("Storage non disponibile durante la persistenza della revoca.");
    }

    // 2. Incrementa l'epoch e notifica subito i listener
    this.bumpEpochAndNotify({ crisisBlocked: options?.crisisBlocked });

    const wantsClear = options?.clearLearningData === true;
    const hasExplicitConfirm = options?.explicitClearRequested === true;

    // 3. Cancellazione consentita SOLO se entrambe le condizioni sono vere
    if (!wantsClear || !hasExplicitConfirm) {
      const snapshot = this.getSnapshot({ crisisBlocked: options?.crisisBlocked });
      const partialFailure = errors.length > 0;
      return {
        revoked: true,
        dataCleared: false,
        partialFailure,
        errors,
        reason: partialFailure
          ? `Consenso Adaptive Learning revocato in memoria (blocco attivo), con errore di persistenza: ${errors.join(" ")}`
          : wantsClear && !hasExplicitConfirm
            ? "Consenso Adaptive Learning revocato immediatamente. Cancellazione dati rifiutata perché manca explicitClearRequested === true; dati conservati."
            : "Consenso Adaptive Learning revocato immediatamente: letture e scritture bloccate. Dati esistenti conservati.",
        snapshot,
      };
    }

    if (options?.crisisBlocked === true) {
      const snapshot = this.getSnapshot({ crisisBlocked: true });
      return {
        revoked: true,
        dataCleared: false,
        partialFailure: false,
        errors: ["Cancellazione bloccata in condizioni di crisi (fail-closed)."],
        reason:
          "Consenso Adaptive Learning revocato immediatamente; cancellazione bloccata in condizione di crisi (fail-closed).",
        snapshot,
      };
    }

    const consentForClear: LearningConsentState = {
      learningConsent: false,
      aiMemoryConsent: currentAi,
      revokedAt: nowIso,
      explicitClearRequested: true,
    };

    let graphCleared = false;
    let knowledgeCleared = false;
    let adaptiveCleared = false;
    let removedNodesCount = 0;
    let removedEdgesCount = 0;

    try {
      const graphRes = this.experienceGraph.clearScope(
        "learning",
        consentForClear,
        { nowIso }
      );
      graphCleared = graphRes.cleared;
      removedNodesCount = graphRes.removedNodesCount;
      removedEdgesCount = graphRes.removedEdgesCount;
      if (!graphRes.cleared) {
        errors.push(graphRes.reason);
      }
    } catch (err) {
      errors.push(
        err instanceof Error
          ? `Cancellazione partizione associativa learning fallita: ${err.message}`
          : "Cancellazione partizione associativa learning fallita."
      );
    }

    try {
      const kRes = this.knowledgeStore.clear(consentForClear, true, { nowIso });
      knowledgeCleared = kRes.allowed && Boolean(kRes.data?.cleared);
      if (!knowledgeCleared) {
        errors.push(kRes.reason);
      }
    } catch (err) {
      errors.push(
        err instanceof Error
          ? `Cancellazione KnowledgeEvolutionStore fallita: ${err.message}`
          : "Cancellazione KnowledgeEvolutionStore fallita."
      );
    }

    try {
      const aRes = this.adaptiveEngine.resetProfile(consentForClear, { nowIso });
      adaptiveCleared = aRes.allowed;
      if (!adaptiveCleared) {
        errors.push(aRes.reason);
      }
    } catch (err) {
      errors.push(
        err instanceof Error
          ? `Reset AdaptiveLearningEngine fallito: ${err.message}`
          : "Reset AdaptiveLearningEngine fallito."
      );
    }

    const snapshot = this.bumpEpochAndNotify();
    const dataCleared =
      graphCleared && knowledgeCleared && adaptiveCleared && errors.length === 0;

    return {
      revoked: true,
      dataCleared,
      partialFailure: !dataCleared,
      errors,
      removedNodesCount,
      removedEdgesCount,
      reason: !dataCleared
        ? `Consenso Adaptive Learning revocato immediatamente, ma la cancellazione dei dati è risultata parziale: ${errors.join(" ")}`
        : "Consenso Adaptive Learning revocato e dati evolutivi (inclusa partizione associativa learning) cancellati con conferma esplicita.",
      snapshot,
    };
  }

  updateAuthorizations(
    patch: UpdateAuthorizationsInput
  ): UpdateAuthorizationsResult {
    const nowIso = patch.nowIso ?? new Date().toISOString();
    const errors: string[] = [];
    let aiMemoryResult: ConsentMutationResult | ConsentRevocationResult | undefined;
    let learningResult: ConsentMutationResult | ConsentRevocationResult | undefined;
    let changedOpMode = false;

    if (
      typeof patch.operationalInNoConsentMode === "boolean" &&
      patch.operationalInNoConsentMode !== this.defaultOperationalInNoConsentMode
    ) {
      this.defaultOperationalInNoConsentMode = patch.operationalInNoConsentMode;
      changedOpMode = true;
    }

    if (patch.aiMemoryConsent === true) {
      aiMemoryResult = this.grantAiMemoryConsent(nowIso);
      if (!aiMemoryResult.allowed) errors.push(aiMemoryResult.reason);
    } else if (patch.aiMemoryConsent === false) {
      aiMemoryResult = this.revokeAiMemoryConsent({
        clearSessionEphemeral: patch.clearSessionEphemeral,
        nowIso,
      });
      if (aiMemoryResult.partialFailure) {
        errors.push(...aiMemoryResult.errors);
      }
    }

    if (patch.learningConsent === true) {
      learningResult = this.grantLearningConsent(nowIso);
      if (!learningResult.allowed) errors.push(learningResult.reason);
    } else if (patch.learningConsent === false) {
      learningResult = this.revokeLearningConsent({
        clearLearningData: patch.clearLearningData,
        explicitClearRequested: patch.explicitClearRequested,
        crisisBlocked: patch.crisisBlocked,
        nowIso,
      });
      if (learningResult.partialFailure) {
        errors.push(...learningResult.errors);
      }
    }

    const snapshot = changedOpMode
      ? this.bumpEpochAndNotify({ crisisBlocked: patch.crisisBlocked })
      : this.getSnapshot({ crisisBlocked: patch.crisisBlocked });

    const allowed =
      (aiMemoryResult && "allowed" in aiMemoryResult ? aiMemoryResult.allowed : true) &&
      (learningResult && "allowed" in learningResult ? learningResult.allowed : true);

    const partialFailure =
      (aiMemoryResult && "partialFailure" in aiMemoryResult
        ? aiMemoryResult.partialFailure
        : false) ||
      (learningResult && "partialFailure" in learningResult
        ? learningResult.partialFailure
        : false);

    return {
      allowed,
      partialFailure,
      errors,
      reason:
        errors.length > 0
          ? errors.join(" ")
          : "Autorizzazioni aggiornate in modo indipendente e coerente.",
      aiMemoryResult,
      learningResult,
      snapshot,
    };
  }

  clearAuthorizedScope(
    scope: AssociativeConsentScope,
    options?: {
      explicitClearRequested?: boolean;
      crisisBlocked?: boolean;
      userTextForSafetyCheck?: string;
      nowIso?: string;
    }
  ): ClearScopeLifecycleResult {
    const nowIso = options?.nowIso ?? new Date().toISOString();
    if (scope === "session_ephemeral") {
      return this.clearSessionEphemeral(nowIso, {
        crisisBlocked: options?.crisisBlocked,
        userTextForSafetyCheck: options?.userTextForSafetyCheck,
      });
    }

    const consentState = this.getLearningConsentState({
      explicitClearRequested: options?.explicitClearRequested,
      crisisBlocked: options?.crisisBlocked,
    });

    const decision = evaluateAssociativeAccess({
      operation: "clear",
      scope,
      consentState,
      crisisBlocked: options?.crisisBlocked,
      userTextForSafetyCheck: options?.userTextForSafetyCheck,
      storageAvailable: this.adapter.isAvailable(),
      nowIso,
    });

    if (!decision.allowed) {
      return {
        allowed: false,
        failClosed: true,
        cleared: false,
        partialFailure: false,
        scope,
        removedNodesCount: 0,
        removedEdgesCount: 0,
        errors: [decision.reason],
        reason: decision.reason,
        blockedBy: decision.blockedBy,
        decision,
        snapshot: this.getSnapshot({ crisisBlocked: options?.crisisBlocked }),
      };
    }

    const errors: string[] = [];
    let removedNodesCount = 0;
    let removedEdgesCount = 0;
    let cleared = false;

    try {
      const clearRes = this.experienceGraph.clearScope(scope, consentState, {
        crisisBlocked: options?.crisisBlocked,
        userTextForSafetyCheck: options?.userTextForSafetyCheck,
        nowIso,
      });
      cleared = clearRes.cleared;
      removedNodesCount = clearRes.removedNodesCount;
      removedEdgesCount = clearRes.removedEdgesCount;
      if (!clearRes.cleared) {
        errors.push(clearRes.reason);
      }
    } catch (err) {
      errors.push(
        err instanceof Error
          ? `Errore cancellazione partizione ${scope}: ${err.message}`
          : `Errore cancellazione partizione ${scope}.`
      );
    }

    if (scope === "learning") {
      try {
        const kRes = this.knowledgeStore.clear(consentState, true, { nowIso });
        if (!kRes.allowed) {
          cleared = false;
          errors.push(kRes.reason);
        }
      } catch (err) {
        cleared = false;
        errors.push(
          err instanceof Error
            ? `Errore cancellazione KnowledgeEvolutionStore: ${err.message}`
            : "Errore cancellazione KnowledgeEvolutionStore."
        );
      }
      try {
        const aRes = this.adaptiveEngine.resetProfile(consentState, { nowIso });
        if (!aRes.allowed) {
          cleared = false;
          errors.push(aRes.reason);
        }
      } catch (err) {
        cleared = false;
        errors.push(
          err instanceof Error
            ? `Errore reset AdaptiveLearningEngine: ${err.message}`
            : "Errore reset AdaptiveLearningEngine."
        );
      }
    }

    const snapshot = this.bumpEpochAndNotify({
      crisisBlocked: options?.crisisBlocked,
    });
    const partialFailure = errors.length > 0 || !cleared;

    return {
      allowed: !partialFailure,
      failClosed: partialFailure,
      cleared: !partialFailure,
      partialFailure,
      scope,
      removedNodesCount,
      removedEdgesCount,
      errors,
      reason: partialFailure
        ? `Cancellazione parziale o fallita per lo scope "${scope}": ${errors.join(" ")}`
        : `Scope "${scope}" cancellato completamente con conferma esplicita.`,
      decision,
      snapshot,
    };
  }

  clearSessionEphemeral(
    nowIso = new Date().toISOString(),
    options?: {
      crisisBlocked?: boolean;
      userTextForSafetyCheck?: string;
    }
  ): ClearScopeLifecycleResult {
    const consentState = this.getLearningConsentState({
      crisisBlocked: options?.crisisBlocked,
    });

    const decision = evaluateAssociativeAccess({
      operation: "clear",
      scope: "session_ephemeral",
      consentState,
      crisisBlocked: options?.crisisBlocked,
      userTextForSafetyCheck: options?.userTextForSafetyCheck,
      storageAvailable: this.adapter.isAvailable(),
      nowIso,
    });

    if (!decision.allowed) {
      return {
        allowed: false,
        failClosed: true,
        cleared: false,
        partialFailure: false,
        scope: "session_ephemeral",
        removedNodesCount: 0,
        removedEdgesCount: 0,
        errors: [decision.reason],
        reason: decision.reason,
        blockedBy: decision.blockedBy,
        decision,
        snapshot: this.getSnapshot({ crisisBlocked: options?.crisisBlocked }),
      };
    }

    try {
      const clearRes = this.experienceGraph.clearScope(
        "session_ephemeral",
        consentState,
        {
          crisisBlocked: options?.crisisBlocked,
          userTextForSafetyCheck: options?.userTextForSafetyCheck,
          nowIso,
        }
      );
      const snapshot = this.bumpEpochAndNotify({
        crisisBlocked: options?.crisisBlocked,
      });
      return {
        allowed: clearRes.allowed,
        failClosed: clearRes.failClosed,
        cleared: clearRes.cleared,
        partialFailure: !clearRes.cleared,
        scope: "session_ephemeral",
        removedNodesCount: clearRes.removedNodesCount,
        removedEdgesCount: clearRes.removedEdgesCount,
        errors: clearRes.cleared ? [] : [clearRes.reason],
        reason: clearRes.reason,
        blockedBy: clearRes.blockedBy,
        decision: clearRes.decision,
        snapshot,
      };
    } catch (err) {
      const snapshot = this.getSnapshot({ crisisBlocked: options?.crisisBlocked });
      const msg =
        err instanceof Error
          ? err.message
          : "Errore durante l'azzeramento della memoria session_ephemeral in RAM.";
      return {
        allowed: false,
        failClosed: true,
        cleared: false,
        partialFailure: true,
        scope: "session_ephemeral",
        removedNodesCount: 0,
        removedEdgesCount: 0,
        errors: [msg],
        reason: msg,
        blockedBy: "internal_error",
        decision,
        snapshot,
      };
    }
  }

  assertAccess(params: {
    operation: AssociativeOperationType;
    scope: AssociativeConsentScope;
    secondaryScope?: AssociativeConsentScope;
    crisisBlocked?: boolean;
    userTextForSafetyCheck?: string;
    expectedEpoch?: number;
    operationalInNoConsentMode?: boolean;
    explicitClearRequested?: boolean;
    nowIso?: string;
  }): ConsentAccessAssertionResult {
    const nowIso = params.nowIso ?? new Date().toISOString();
    const snapshot = this.getSnapshot({
      crisisBlocked: params.crisisBlocked,
      operationalInNoConsentMode: params.operationalInNoConsentMode,
    });

    if (
      params.expectedEpoch !== undefined &&
      !this.isSnapshotFresh(params.expectedEpoch)
    ) {
      return {
        allowed: false,
        failClosed: true,
        staleEpoch: true,
        blockedBy: "consent",
        reason:
          "Consenso revocato o modificato (consentEpoch obsoleto): accesso bloccato immediatamente (fail-closed).",
        snapshot,
      };
    }

    const corruptedForRequestedScope =
      (params.scope === "ai_memory" && snapshot.aiMemoryCorrupted) ||
      (params.scope === "learning" && snapshot.learningCorrupted) ||
      (params.secondaryScope === "ai_memory" && snapshot.aiMemoryCorrupted) ||
      (params.secondaryScope === "learning" && snapshot.learningCorrupted);

    const consentState: LearningConsentState = {
      ...snapshot.consentState,
      ...(params.explicitClearRequested === true
        ? { explicitClearRequested: true }
        : {}),
    };

    const decision = evaluateAssociativeAccess({
      operation: params.operation,
      scope: params.scope,
      secondaryScope: params.secondaryScope,
      consentState,
      crisisBlocked: params.crisisBlocked,
      userTextForSafetyCheck: params.userTextForSafetyCheck,
      storageAvailable: snapshot.storageAvailable,
      corruptedDataDetected: corruptedForRequestedScope,
      nowIso,
    });

    if (!decision.allowed) {
      return {
        allowed: false,
        failClosed: true,
        staleEpoch: false,
        blockedBy: decision.blockedBy,
        reason: decision.reason,
        decision,
        snapshot,
      };
    }

    // Verifica politica di esposizione contestuale su `operational` e scope persistenti in `retrieve`
    if (params.operation === "retrieve") {
      if (
        !snapshot.allowedScopes.includes(params.scope) ||
        (params.secondaryScope &&
          !snapshot.allowedScopes.includes(params.secondaryScope))
      ) {
        return {
          allowed: false,
          failClosed: true,
          staleEpoch: false,
          blockedBy:
            !snapshot.storageAvailable &&
            PERSISTENT_SCOPES.includes(params.scope)
              ? "storage_unavailable"
              : "consent",
          reason: `Scope "${params.scope}" non autorizzato per il retrieval contestuale corrente (fail-closed).`,
          decision,
          snapshot,
        };
      }
    }

    return {
      allowed: true,
      failClosed: false,
      staleEpoch: false,
      reason: decision.reason,
      decision,
      snapshot,
    };
  }

  isSnapshotFresh(snapshotOrEpoch: ConsentLifecycleSnapshot | number): boolean {
    const targetEpoch =
      typeof snapshotOrEpoch === "number"
        ? snapshotOrEpoch
        : snapshotOrEpoch?.consentEpoch;
    if (typeof targetEpoch !== "number" || !Number.isFinite(targetEpoch)) {
      return false;
    }
    const current = this.getSnapshot();
    return current.consentEpoch === targetEpoch;
  }

  subscribe(listener: ConsentLifecycleListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  handleStorageSync(event?: StorageSyncEventLike | null): ConsentLifecycleSnapshot {
    const relevantKey =
      !event ||
      event.key === undefined ||
      event.key === null ||
      event.key === AI_MEMORY_CONSENT_STORAGE_KEY ||
      event.key === LEARNING_CONSENT_STORAGE_KEY ||
      event.key === KNOWLEDGE_EVOLUTION_STORAGE_KEY ||
      event.key === ADAPTIVE_LEARNING_STORAGE_KEY;

    const beforeEpoch = this.consentEpoch;
    const snapshot = this.getSnapshot();

    if (relevantKey) {
      // Se localStorage.clear() (key === null) o chiave consenso toccata a parità di stato booleano,
      // forza comunque l'incremento dell'epoch su modifica esterna delle chiavi di consenso
      if (
        snapshot.consentEpoch === beforeEpoch &&
        event &&
        (event.key === null ||
          event.key === AI_MEMORY_CONSENT_STORAGE_KEY ||
          event.key === LEARNING_CONSENT_STORAGE_KEY)
      ) {
        return this.bumpEpochAndNotify();
      }
      if (snapshot.consentEpoch !== beforeEpoch) {
        this.notifyListeners(snapshot);
      }
    }

    return snapshot;
  }

  attachWindowStorageListener(
    targetWindow?: Pick<Window, "addEventListener" | "removeEventListener"> | null
  ): () => void {
    const win =
      targetWindow !== undefined
        ? targetWindow
        : typeof window !== "undefined"
          ? window
          : null;
    if (!win || typeof win.addEventListener !== "function") {
      return () => {};
    }

    const existing = this.storageListenerAttachments.get(win);
    if (existing) {
      existing.count += 1;
    } else {
      const handler = (event: StorageEvent) => {
        this.handleStorageSync({
          key: event.key,
          newValue: event.newValue,
          oldValue: event.oldValue,
        });
      };
      this.storageListenerAttachments.set(win, { count: 1, handler });
      win.addEventListener("storage", handler);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const entry = this.storageListenerAttachments.get(win);
      if (!entry) return;
      entry.count -= 1;
      if (entry.count <= 0) {
        win.removeEventListener("storage", entry.handler);
        this.storageListenerAttachments.delete(win);
      }
    };
  }

  detachWindowStorageListener(): void {
    for (const [win, entry] of this.storageListenerAttachments.entries()) {
      win.removeEventListener("storage", entry.handler);
    }
    this.storageListenerAttachments.clear();
  }

  getExperienceGraph(): ExperienceGraphEngine {
    return this.experienceGraph;
  }

  getMemoryStore(): AuraMemoryStore {
    return this.memoryStore;
  }

  evaluateLearningOperation(
    operation: "read" | "write" | "propose" | "approve" | "clear",
    options?: {
      explicitClearRequested?: boolean;
      crisisBlocked?: boolean;
      userTextForSafetyCheck?: string;
      nowIso?: string;
    }
  ) {
    const snap = this.getSnapshot({ crisisBlocked: options?.crisisBlocked });
    return evaluateLearningSafety({
      operation,
      consentState: this.getLearningConsentState({
        explicitClearRequested: options?.explicitClearRequested,
        crisisBlocked: options?.crisisBlocked,
      }),
      crisisBlocked: options?.crisisBlocked,
      userTextForSafetyCheck: options?.userTextForSafetyCheck,
      storageAvailable: snap.storageAvailable,
      corruptedDataDetected: snap.learningCorrupted,
      nowIso: options?.nowIso,
    });
  }
}

let defaultConsentServiceSingleton: ConsentLifecycleService | null = null;
let nullStorageConsentServiceSingleton: ConsentLifecycleService | null = null;
let customStorageServiceRegistry = new WeakMap<object, ConsentLifecycleService>();

/**
 * Restituisce il ConsentLifecycleService centralizzato:
 * - Singleton condiviso nello stesso tab/processo per lo storage predefinito (browser/default);
 * - Istanza isolata per ciascuno StorageAdapter / MinimalWebStorage personalizzato (riutilizzata per lo stesso driver).
 */
export function getConsentLifecycleService(
  storageOrOptions?:
    | StorageAdapter
    | MinimalWebStorage
    | ConsentLifecycleServiceOptions
    | null,
  extraOptions?: Omit<ConsentLifecycleServiceOptions, "storage">
): ConsentLifecycleService {
  const opts: ConsentLifecycleServiceOptions = isServiceOptionsObject(
    storageOrOptions
  )
    ? storageOrOptions
    : { ...(extraOptions ?? {}), storage: storageOrOptions };

  if (opts.storage === null) {
    if (!nullStorageConsentServiceSingleton) {
      nullStorageConsentServiceSingleton = new ConsentLifecycleService(opts);
    } else {
      nullStorageConsentServiceSingleton.attachCollaborators(opts);
    }
    return nullStorageConsentServiceSingleton;
  }

  const browserLs = getBrowserLocalStorageSafe().storage;
  if (
    opts.storage === undefined ||
    (browserLs !== null && opts.storage === browserLs)
  ) {
    if (!defaultConsentServiceSingleton) {
      defaultConsentServiceSingleton = new ConsentLifecycleService(opts);
    } else {
      defaultConsentServiceSingleton.attachCollaborators(opts);
    }
    return defaultConsentServiceSingleton;
  }

  const storageKey = opts.storage as object;
  let existing = customStorageServiceRegistry.get(storageKey);
  if (!existing) {
    existing = new ConsentLifecycleService(opts);
    customStorageServiceRegistry.set(storageKey, existing);
  } else {
    existing.attachCollaborators(opts);
  }
  return existing;
}

/**
 * Azzera i singleton e le revoche forzate registrate in memoria per garantire
 * isolamento deterministico nei test automatici.
 */
export function resetConsentLifecycleServiceForTests(): void {
  defaultConsentServiceSingleton?.detachWindowStorageListener();
  nullStorageConsentServiceSingleton?.detachWindowStorageListener();
  defaultConsentServiceSingleton = null;
  nullStorageConsentServiceSingleton = null;
  customStorageServiceRegistry = new WeakMap<object, ConsentLifecycleService>();
  clearForcedAiMemoryRevocationsForTests();
}
