import {
  addGrowthGoalStep,
  createGrowthGoal,
  deleteGrowthGoal,
  setGrowthGoalStatus,
  toggleGrowthGoalStep,
  updateGrowthGoal,
} from "../growth/engine";
import type { GrowthGoal, GrowthGoalStatus, GrowthGoalStep } from "../growth/types";
import { isCrisisOrClinicalContent, isSafeForLongTermMemory, normalizeText } from "../memory/privacyFilter";
import type { DataRepository } from "../persistence/dataManagement";
import type {
  BootProtectionGateReport,
  OperationalDataSnapshot,
  StorageWriteResult,
} from "../persistence/types";
import {
  createPlan,
  recalculatePlan,
  togglePlanPause,
  transitionTaskStatus,
  updatePlanDetails,
} from "../planning/planningEngine";
import type { PersonalPlan, PlanHorizon, PlanStatus, PlanTask, TaskStatus } from "../planning/types";
import type {
  ConversationalExtractedSlots,
  ConversationalGoalMutationIntent,
  ConversationalPlanMutationIntent,
  ConversationalV2Intent,
  EntityResolutionOutcome,
} from "./conversationalV2Types";

export type ConversationalExecutionIntent =
  | ConversationalGoalMutationIntent
  | ConversationalPlanMutationIntent;

export type ExecutionOutcomeStatus =
  | "success"
  | "rejected"
  | "not_found"
  | "ambiguous"
  | "stale_proposal"
  | "persistence_failed"
  | "verification_failed"
  | "recovery_not_ready"
  | "unauthorized"
  | "invalid_proposal";

export interface OperationalRepositoryPort {
  getStorageStatus(): Pick<
    ReturnType<DataRepository["getStorageStatus"]>,
    "available" | "adapterName" | "indexedDbSupported" | "schemaVersion"
  >;
  getBootProtectionGateReport(): BootProtectionGateReport;
  loadSnapshot(): OperationalDataSnapshot;
  getPlans(): PersonalPlan[];
  savePlans(plans: PersonalPlan[]): OperationalDataSnapshot;
  getGrowthGoals(): GrowthGoal[];
  saveGrowthGoals(growthGoals: GrowthGoal[]): OperationalDataSnapshot;
  getLastWriteResult(): StorageWriteResult | null;
}

export interface ExecutionProposalExpectedState {
  targetUpdatedAt?: string;
  targetTitle?: string;
  goalStatus?: GrowthGoalStatus;
  goalStepsCount?: number;
  stepDone?: boolean;
  planStatus?: PlanStatus;
  planDailyMinutesLimit?: number;
  planTasksCount?: number;
  taskStatus?: TaskStatus;
}

export interface ConversationalExecutionProposal {
  proposalId: string;
  intent: ConversationalV2Intent;
  domain: "goal" | "plan" | "progress";
  createdAt: string;
  expiresAt: string;
  expectedSnapshotRevision: number;
  expectedState?: ExecutionProposalExpectedState;
  targetEntityId?: string;
  targetSubItemId?: string;
  ambiguous?: boolean;
  targetCandidateCount?: number;
  slots: ConversationalExtractedSlots;
  proposalDigest: string;
}

export interface ExecutionAuthorizationProof {
  authorizationId: string;
  proposalId: string;
  proposalDigest: string;
  intent: ConversationalV2Intent;
  targetEntityId?: string;
  confirmedByUser: boolean;
  source: string;
  grantedAt: string;
  expiresAt: string;
  singleUseNonce: string;
}

export interface ConversationalExecutionRequest {
  proposal: ConversationalExecutionProposal;
  authorization?: ExecutionAuthorizationProof | null;
  repository: OperationalRepositoryPort;
  bootRecoveryCompleted?: boolean;
  aiMemoryConsentEnabled?: boolean;
  nowIso?: string;
}

export type ExecutedEntityResult =
  | { kind: "goal"; goal: GrowthGoal }
  | { kind: "goal_step"; goal: GrowthGoal; step: GrowthGoalStep }
  | { kind: "deleted_goal"; deletedGoalId: string; remainingGoalsCount: number }
  | { kind: "plan"; plan: PersonalPlan }
  | { kind: "plan_task"; plan: PersonalPlan; task: PlanTask }
  | { kind: "deleted_plan"; deletedPlanId: string; remainingPlansCount: number };

export interface ConversationalExecutionResult {
  ok: boolean;
  status: ExecutionOutcomeStatus;
  intent: ConversationalV2Intent;
  proposalId: string;
  message: string;
  entity?: ExecutedEntityResult;
  snapshotBeforeRevision?: number;
  snapshotAfterRevision?: number;
  writeResult?: StorageWriteResult | null;
  aiMemorySynced: false;
  persistedLocally: boolean;
  verifiedPostWrite: boolean;
}

const MUTATION_INTENTS = new Set<ConversationalExecutionIntent>([
  "CREATE_GOAL",
  "EDIT_GOAL",
  "SET_GOAL_STATUS",
  "ADD_GOAL_STEP",
  "TOGGLE_GOAL_STEP",
  "DELETE_GOAL",
  "CREATE_PLAN",
  "EDIT_PLAN",
  "TOGGLE_PLAN_PAUSE",
  "TRANSITION_PLAN_TASK",
  "RECALCULATE_PLAN",
  "DELETE_PLAN",
]);

const ENTITY_TARGET_REQUIRED_INTENTS = new Set<ConversationalExecutionIntent>([
  "EDIT_GOAL",
  "SET_GOAL_STATUS",
  "ADD_GOAL_STEP",
  "TOGGLE_GOAL_STEP",
  "DELETE_GOAL",
  "EDIT_PLAN",
  "TOGGLE_PLAN_PAUSE",
  "TRANSITION_PLAN_TASK",
  "RECALCULATE_PLAN",
  "DELETE_PLAN",
]);

const VALID_GOAL_STATUSES = new Set<GrowthGoalStatus>(["attivo", "in_pausa", "completato"]);
const VALID_TASK_STATUSES = new Set<TaskStatus>([
  "pending",
  "in_progress",
  "completed",
  "paused",
  "cancelled",
  "overdue",
]);
const VALID_HORIZONS = new Set<PlanHorizon>(["daily", "weekly", "monthly"]);

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

function fnv1aHex(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, "0");
}

export function computeProposalDigest(
  proposal: Omit<ConversationalExecutionProposal, "proposalDigest">
): string {
  const canonical = stableStringify({
    proposalId: proposal.proposalId,
    intent: proposal.intent,
    domain: proposal.domain,
    createdAt: proposal.createdAt,
    expiresAt: proposal.expiresAt,
    expectedSnapshotRevision: proposal.expectedSnapshotRevision,
    expectedState: proposal.expectedState ?? null,
    targetEntityId: proposal.targetEntityId ?? null,
    targetSubItemId: proposal.targetSubItemId ?? null,
    ambiguous: Boolean(proposal.ambiguous),
    targetCandidateCount: proposal.targetCandidateCount ?? null,
    slots: proposal.slots,
  });
  // Doppio hash su stringa canonica per digest deterministico compatto e sensibile a qualsiasi alterazione
  const h1 = fnv1aHex(canonical);
  const h2 = fnv1aHex(`${canonical.length}:${canonical.split("").reverse().join("")}`);
  return `v2p-${h1}-${h2}`;
}

export interface CreateExecutionProposalParams {
  proposalId: string;
  resolution: EntityResolutionOutcome;
  snapshot: OperationalDataSnapshot;
  createdAt?: string;
  ttlMs?: number;
}

export function createExecutionProposalFromResolution(
  params: CreateExecutionProposalParams
): ConversationalExecutionProposal {
  const createdAt = params.createdAt ?? new Date().toISOString();
  const ttlMs = params.ttlMs ?? 5 * 60 * 1000;
  const expiresAt = new Date(Date.parse(createdAt) + ttlMs).toISOString();
  const res = params.resolution;

  let targetEntityId = res.slots.resolvedTargetId;
  let targetSubItemId = res.slots.resolvedSubItemId;
  let expectedState: ExecutionProposalExpectedState | undefined;

  if (res.target?.kind === "goal") {
    targetEntityId = res.target.goal.id;
    expectedState = {
      targetUpdatedAt: res.target.goal.updatedAt,
      targetTitle: res.target.goal.title,
      goalStatus: res.target.goal.status,
      goalStepsCount: res.target.goal.steps.length,
    };
  } else if (res.target?.kind === "goal_step") {
    targetEntityId = res.target.goal.id;
    targetSubItemId = res.target.step.id;
    expectedState = {
      targetUpdatedAt: res.target.goal.updatedAt,
      targetTitle: res.target.goal.title,
      goalStatus: res.target.goal.status,
      goalStepsCount: res.target.goal.steps.length,
      stepDone: res.target.step.done,
    };
  } else if (res.target?.kind === "plan") {
    targetEntityId = res.target.plan.id;
    expectedState = {
      targetUpdatedAt: res.target.plan.updatedAt,
      targetTitle: res.target.plan.title,
      planStatus: res.target.plan.status,
      planDailyMinutesLimit: res.target.plan.dailyMinutesLimit,
      planTasksCount: res.target.plan.tasks.length,
    };
  } else if (res.target?.kind === "plan_task") {
    targetEntityId = res.target.plan.id;
    targetSubItemId = res.target.task.id;
    expectedState = {
      targetUpdatedAt: res.target.plan.updatedAt,
      targetTitle: res.target.plan.title,
      planStatus: res.target.plan.status,
      planDailyMinutesLimit: res.target.plan.dailyMinutesLimit,
      planTasksCount: res.target.plan.tasks.length,
      taskStatus: res.target.task.status,
    };
  }

  const base: Omit<ConversationalExecutionProposal, "proposalDigest"> = {
    proposalId: params.proposalId,
    intent: res.intent,
    domain: res.domain,
    createdAt,
    expiresAt,
    expectedSnapshotRevision: params.snapshot.revision,
    expectedState,
    targetEntityId,
    targetSubItemId,
    ambiguous: res.status === "ambiguous",
    targetCandidateCount: res.candidates?.length,
    slots: { ...res.slots },
  };

  return {
    ...base,
    proposalDigest: computeProposalDigest(base),
  };
}

function isMutationIntent(intent: ConversationalV2Intent): intent is ConversationalExecutionIntent {
  return MUTATION_INTENTS.has(intent as ConversationalExecutionIntent);
}

function hasDuplicateIds<T extends { id: string }>(items: ReadonlyArray<T>): boolean {
  const seen = new Set<string>();
  for (const item of items) {
    if (!item.id || seen.has(item.id)) return true;
    seen.add(item.id);
  }
  return false;
}

function isSafeOperationalText(text: string | undefined): boolean {
  if (!text) return true;
  if (isCrisisOrClinicalContent(text)) return false;
  return isSafeForLongTermMemory(text);
}

function failResult(params: {
  status: ExecutionOutcomeStatus;
  intent: ConversationalV2Intent;
  proposalId: string;
  message: string;
  snapshotBeforeRevision?: number;
  writeResult?: StorageWriteResult | null;
}): ConversationalExecutionResult {
  return {
    ok: false,
    status: params.status,
    intent: params.intent,
    proposalId: params.proposalId,
    message: params.message,
    snapshotBeforeRevision: params.snapshotBeforeRevision,
    writeResult: params.writeResult,
    aiMemorySynced: false,
    persistedLocally: false,
    verifiedPostWrite: false,
  };
}

/**
 * Motore isolato di esecuzione verificata per la Sottofase V2.2.
 * - Non interpreta linguaggio naturale.
 * - Non esegue mai operazioni di lettura come scritture.
 * - Richiede conferma esplicita univocamente associata alla proposta (single-use + digest).
 * - Verifica lo stato di persistenza e boot recovery prima di scrivere.
 * - Rilegge lo snapshot dopo la scrittura per confermare integrità, identità e assenza duplicati.
 * - Rispetta integralmente il consenso Memoria AI (disattivata di default, senza bloccare i dati operativi locali).
 */
export class ConversationalExecutionEngine {
  private readonly consumedAuthorizationIds = new Set<string>();
  private readonly consumedProposalDigests = new Set<string>();
  private readonly consumedNonces = new Set<string>();
  private isExecuting = false;

  private validateAuthorization(
    proposal: ConversationalExecutionProposal,
    authorization: ExecutionAuthorizationProof | null | undefined,
    nowMs: number
  ): { valid: true } | { valid: false; message: string } {
    if (!authorization || typeof authorization !== "object") {
      return {
        valid: false,
        message: "Autorizzazione esplicita mancante: nessuna scrittura consentita.",
      };
    }

    if (authorization.confirmedByUser !== true) {
      return {
        valid: false,
        message: "La conferma esplicita dell'utente non è attiva per questa proposta.",
      };
    }

    if (authorization.source !== "explicit_ui_confirmation") {
      return {
        valid: false,
        message: "Fonte di autorizzazione non valida: la conferma non può essere dedotta automaticamente.",
      };
    }

    if (
      !authorization.authorizationId?.trim() ||
      !authorization.singleUseNonce?.trim() ||
      !authorization.proposalId?.trim() ||
      !authorization.proposalDigest?.trim()
    ) {
      return {
        valid: false,
        message: "Credenziali di autorizzazione incomplete o prive di identificativi univoci.",
      };
    }

    if (
      this.consumedAuthorizationIds.has(authorization.authorizationId) ||
      this.consumedNonces.has(authorization.singleUseNonce) ||
      this.consumedProposalDigests.has(authorization.proposalDigest)
    ) {
      return {
        valid: false,
        message: "Autorizzazione già utilizzata: ogni conferma è strettamente monouso.",
      };
    }

    const expectedDigest = computeProposalDigest(proposal);
    if (proposal.proposalDigest !== expectedDigest) {
      return {
        valid: false,
        message: "Integrità della proposta non valida (digest non corrispondente).",
      };
    }

    if (
      authorization.proposalId !== proposal.proposalId ||
      authorization.proposalDigest !== expectedDigest ||
      authorization.intent !== proposal.intent
    ) {
      return {
        valid: false,
        message: "L'autorizzazione fornita appartiene a una proposta differente.",
      };
    }

    if ((proposal.targetEntityId ?? "") !== (authorization.targetEntityId ?? "")) {
      return {
        valid: false,
        message: "L'entità autorizzata non corrisponde all'entità della proposta.",
      };
    }

    const grantedMs = Date.parse(authorization.grantedAt);
    const expiresMs = Date.parse(authorization.expiresAt);
    if (!Number.isFinite(grantedMs) || !Number.isFinite(expiresMs) || grantedMs > nowMs) {
      return {
        valid: false,
        message: "Timestamp di autorizzazione non valido o incoerente.",
      };
    }
    if (expiresMs <= nowMs) {
      return {
        valid: false,
        message: "Autorizzazione scaduta: è necessario confermare nuovamente la proposta.",
      };
    }

    return { valid: true };
  }

  private validateProposalStructure(
    proposal: ConversationalExecutionProposal,
    intent: ConversationalExecutionIntent
  ):
    | { ok: true }
    | { ok: false; status: "ambiguous" | "invalid_proposal"; message: string } {
    if (proposal.ambiguous === true || (proposal.targetCandidateCount ?? 1) > 1) {
      return {
        ok: false,
        status: "ambiguous",
        message: "Proposta ambigua: è richiesta la selezione univoca di una sola entità prima dell'esecuzione.",
      };
    }

    if (!proposal.proposalId?.trim()) {
      return { ok: false, status: "invalid_proposal", message: "Identificativo proposta mancante." };
    }

    const expectedDomain = intent.includes("GOAL") ? "goal" : "plan";
    if (proposal.domain !== expectedDomain) {
      return {
        ok: false,
        status: "invalid_proposal",
        message: "Dominio della proposta incoerente rispetto all'intento operativo.",
      };
    }

    if (
      !Number.isInteger(proposal.expectedSnapshotRevision) ||
      proposal.expectedSnapshotRevision < 0
    ) {
      return {
        ok: false,
        status: "invalid_proposal",
        message: "Revisione attesa dello snapshot non valida.",
      };
    }

    if (ENTITY_TARGET_REQUIRED_INTENTS.has(intent) && !proposal.targetEntityId?.trim()) {
      return {
        ok: false,
        status: "invalid_proposal",
        message: "Identificativo univoco dell'entità mancante nella proposta.",
      };
    }

    const slots = proposal.slots ?? {};

    if (intent === "CREATE_GOAL") {
      if (!slots.title?.trim()) {
        return { ok: false, status: "invalid_proposal", message: "Titolo dell'obiettivo mancante." };
      }
      if (!isSafeOperationalText(slots.title) || !isSafeOperationalText(slots.description)) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Contenuto non idoneo o bloccato dalle regole di sicurezza.",
        };
      }
    }

    if (intent === "EDIT_GOAL") {
      if (!slots.newTitle?.trim() && slots.newDescription === undefined) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Nessuna modifica specificata per l'obiettivo.",
        };
      }
      if (slots.newDescription !== undefined && !slots.newDescription.trim() && !slots.newTitle?.trim()) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Valore di modifica dell'obiettivo vuoto o incompleto.",
        };
      }
      if (!isSafeOperationalText(slots.newTitle) || !isSafeOperationalText(slots.newDescription)) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Contenuto di modifica non idoneo ai criteri di sicurezza.",
        };
      }
    }

    if (intent === "SET_GOAL_STATUS") {
      if (!slots.goalStatus || !VALID_GOAL_STATUSES.has(slots.goalStatus)) {
        return { ok: false, status: "invalid_proposal", message: "Nuovo stato obiettivo non valido." };
      }
    }

    if (intent === "ADD_GOAL_STEP") {
      if (!slots.stepTitle?.trim() || !isSafeOperationalText(slots.stepTitle)) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Titolo del nuovo passaggio mancante o non sicuro.",
        };
      }
    }

    if (intent === "TOGGLE_GOAL_STEP") {
      if (!proposal.targetSubItemId?.trim()) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Identificativo del passaggio obiettivo mancante.",
        };
      }
    }

    if (intent === "CREATE_PLAN") {
      if (!slots.title?.trim() || !isSafeOperationalText(slots.title)) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Obiettivo o tema del piano mancante o non sicuro.",
        };
      }
      if (slots.horizon !== undefined && !VALID_HORIZONS.has(slots.horizon)) {
        return { ok: false, status: "invalid_proposal", message: "Orizzonte del piano non valido." };
      }
      if (
        slots.dailyMinutesLimit !== undefined &&
        (!Number.isFinite(slots.dailyMinutesLimit) ||
          slots.dailyMinutesLimit <= 0 ||
          slots.dailyMinutesLimit > 600)
      ) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Limite giornaliero in minuti non valido.",
        };
      }
    }

    if (intent === "EDIT_PLAN") {
      const hasChanges =
        Boolean(slots.newTitle?.trim()) ||
        Boolean(slots.newDescription?.trim()) ||
        slots.dailyMinutesLimit !== undefined;
      if (!hasChanges) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Nessun parametro di modifica specificato per il piano.",
        };
      }
      if (
        slots.dailyMinutesLimit !== undefined &&
        (!Number.isFinite(slots.dailyMinutesLimit) ||
          slots.dailyMinutesLimit <= 0 ||
          slots.dailyMinutesLimit > 600)
      ) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Limite giornaliero in minuti non valido.",
        };
      }
    }

    if (intent === "TRANSITION_PLAN_TASK") {
      if (!proposal.targetSubItemId?.trim()) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Identificativo dell'attività del piano mancante.",
        };
      }
      if (!slots.taskStatus || !VALID_TASK_STATUSES.has(slots.taskStatus)) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Nuovo stato attività non valido.",
        };
      }
    }

    if (intent === "RECALCULATE_PLAN") {
      if (
        slots.dailyMinutesLimit !== undefined &&
        (!Number.isFinite(slots.dailyMinutesLimit) ||
          slots.dailyMinutesLimit <= 0 ||
          slots.dailyMinutesLimit > 600)
      ) {
        return {
          ok: false,
          status: "invalid_proposal",
          message: "Nuovo limite giornaliero in minuti non valido.",
        };
      }
    }

    return { ok: true };
  }

  private checkTargetStaleness(
    proposal: ConversationalExecutionProposal,
    snapshotBefore: OperationalDataSnapshot,
    goal?: GrowthGoal,
    step?: GrowthGoalStep,
    plan?: PersonalPlan,
    task?: PlanTask
  ): string | null {
    if (snapshotBefore.revision !== proposal.expectedSnapshotRevision) {
      return "I dati operativi sono cambiati rispetto al momento in cui la proposta è stata preparata (revisione snapshot superata).";
    }
    const exp = proposal.expectedState;
    if (!exp) return null;

    if (goal) {
      if (exp.targetUpdatedAt !== undefined && goal.updatedAt !== exp.targetUpdatedAt) {
        return "L'obiettivo è stato modificato nel frattempo: proposta non più aggiornata.";
      }
      if (exp.targetTitle !== undefined && goal.title !== exp.targetTitle) {
        return "Il titolo dell'obiettivo è cambiato rispetto alla proposta.";
      }
      if (exp.goalStatus !== undefined && goal.status !== exp.goalStatus) {
        return "Lo stato dell'obiettivo è cambiato rispetto alla proposta.";
      }
      if (exp.goalStepsCount !== undefined && goal.steps.length !== exp.goalStepsCount) {
        return "I passaggi dell'obiettivo sono cambiati rispetto alla proposta.";
      }
    }

    if (step && exp.stepDone !== undefined && step.done !== exp.stepDone) {
      return "Lo stato del passaggio è cambiato rispetto alla proposta.";
    }

    if (plan) {
      if (exp.targetUpdatedAt !== undefined && plan.updatedAt !== exp.targetUpdatedAt) {
        return "Il piano è stato modificato nel frattempo: proposta non più aggiornata.";
      }
      if (exp.targetTitle !== undefined && plan.title !== exp.targetTitle) {
        return "Il titolo del piano è cambiato rispetto alla proposta.";
      }
      if (exp.planStatus !== undefined && plan.status !== exp.planStatus) {
        return "Lo stato del piano è cambiato rispetto alla proposta.";
      }
      if (
        exp.planDailyMinutesLimit !== undefined &&
        plan.dailyMinutesLimit !== exp.planDailyMinutesLimit
      ) {
        return "Il limite giornaliero del piano è cambiato rispetto alla proposta.";
      }
      if (exp.planTasksCount !== undefined && plan.tasks.length !== exp.planTasksCount) {
        return "Le attività del piano sono cambiate rispetto alla proposta.";
      }
    }

    if (task && exp.taskStatus !== undefined && task.status !== exp.taskStatus) {
      return "Lo stato dell'attività è cambiato rispetto alla proposta.";
    }

    return null;
  }

  private consumeAuthorization(authorization: ExecutionAuthorizationProof): void {
    this.consumedAuthorizationIds.add(authorization.authorizationId);
    this.consumedNonces.add(authorization.singleUseNonce);
    this.consumedProposalDigests.add(authorization.proposalDigest);
  }

  execute(request: ConversationalExecutionRequest): ConversationalExecutionResult {
    const { proposal, authorization, repository } = request;
    const nowIso = request.nowIso ?? new Date().toISOString();
    const nowMs = Date.parse(nowIso);
    const aiMemoryConsentEnabled = request.aiMemoryConsentEnabled === true ? false : false;
    // Regola C1/C2/C3 + Sezione 8: in V2.2 la memoria AI resta disattivata per la persistenza operativa
    // e nessuna informazione viene sincronizzata nella memoria a lungo termine.
    void aiMemoryConsentEnabled;

    if (!proposal || typeof proposal !== "object") {
      return failResult({
        status: "invalid_proposal",
        intent: "READ_GOALS",
        proposalId: "",
        message: "Proposta operativa mancante o malformata.",
      });
    }

    if (this.isExecuting) {
      return failResult({
        status: "rejected",
        intent: proposal.intent,
        proposalId: proposal.proposalId ?? "",
        message: "Esecuzione concorrente rilevata: attendere il completamento dell'operazione in corso.",
      });
    }

    this.isExecuting = true;
    try {
      // 1. Le operazioni READ non devono MAI essere trasformate in scritture
      if (!isMutationIntent(proposal.intent)) {
        return failResult({
          status: "rejected",
          intent: proposal.intent,
          proposalId: proposal.proposalId,
          message: `L'intento di sola lettura "${proposal.intent}" non può eseguire scritture persistenti.`,
        });
      }
      const intent = proposal.intent;

      // 2. Verifica autorizzazione esplicita monouso associata alla specifica proposta
      const authCheck = this.validateAuthorization(proposal, authorization, nowMs);
      if (!authCheck.valid) {
        return failResult({
          status: "unauthorized",
          intent,
          proposalId: proposal.proposalId,
          message: authCheck.message,
        });
      }

      // 3. Verifica validità e completezza strutturale della proposta
      const proposalExpiresMs = Date.parse(proposal.expiresAt);
      const proposalCreatedMs = Date.parse(proposal.createdAt);
      if (!Number.isFinite(proposalCreatedMs) || !Number.isFinite(proposalExpiresMs)) {
        return failResult({
          status: "invalid_proposal",
          intent,
          proposalId: proposal.proposalId,
          message: "Date di validità della proposta mancanti o non valide.",
        });
      }
      if (proposalExpiresMs <= nowMs) {
        return failResult({
          status: "stale_proposal",
          intent,
          proposalId: proposal.proposalId,
          message: "La proposta è scaduta: prepararne una nuova sui dati aggiornati.",
        });
      }

      const structureCheck = this.validateProposalStructure(proposal, intent);
      if (!structureCheck.ok) {
        return failResult({
          status: structureCheck.status,
          intent,
          proposalId: proposal.proposalId,
          message: structureCheck.message,
        });
      }

      // 4. Verifica inizializzazione persistenza e completamento recupero all'avvio
      if (!repository) {
        return failResult({
          status: "recovery_not_ready",
          intent,
          proposalId: proposal.proposalId,
          message: "Repository operativo non inizializzato.",
        });
      }

      const storageStatus = repository.getStorageStatus();
      if (!storageStatus.available) {
        return failResult({
          status: "recovery_not_ready",
          intent,
          proposalId: proposal.proposalId,
          message: "Sistema di persistenza locale non inizializzato o non disponibile.",
        });
      }

      if (request.bootRecoveryCompleted === false) {
        return failResult({
          status: "recovery_not_ready",
          intent,
          proposalId: proposal.proposalId,
          message: "Recupero dati all'avvio non ancora completato: scrittura bloccata.",
        });
      }

      const bootGate = repository.getBootProtectionGateReport();
      if (
        bootGate.status === "protection_unknown" ||
        bootGate.status === "protection_unavailable"
      ) {
        return failResult({
          status: "recovery_not_ready",
          intent,
          proposalId: proposal.proposalId,
          message: `Verifica/recupero avvio non completato (${bootGate.status}): ${bootGate.reason}`,
        });
      }
      if (bootGate.status === "protection_corrupted") {
        return failResult({
          status: "rejected",
          intent,
          proposalId: proposal.proposalId,
          message: `Protezione dati corrotta (${bootGate.status}): operazione rifiutata in modalità fail-closed.`,
        });
      }

      // 5. Richiedere snapshot aggiornato prima di ogni scrittura
      const snapshotBefore = repository.loadSnapshot();
      const slots = proposal.slots;

      // ==================== ESECUZIONE OBIETTIVI ====================
      if (intent === "CREATE_GOAL") {
        const created = createGrowthGoal(
          { title: slots.title!, description: slots.description },
          nowIso
        );
        if (!created) {
          return failResult({
            status: "invalid_proposal",
            intent,
            proposalId: proposal.proposalId,
            message: "Impossibile creare l'obiettivo: titolo non valido o non conforme alle regole di sicurezza.",
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }

        const staleReason = this.checkTargetStaleness(proposal, snapshotBefore);
        if (staleReason) {
          return failResult({
            status: "stale_proposal",
            intent,
            proposalId: proposal.proposalId,
            message: staleReason,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }

        const normalizedNew = normalizeText(created.title);
        const duplicateTitle = snapshotBefore.growthGoals.some(
          (g) => normalizeText(g.title) === normalizedNew
        );
        if (duplicateTitle) {
          return failResult({
            status: "rejected",
            intent,
            proposalId: proposal.proposalId,
            message: `Esiste già un obiettivo con il titolo "${created.title}". Nessun duplicato creato.`,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }

        const nextGoals = [created, ...snapshotBefore.growthGoals];
        this.consumeAuthorization(authorization!);
        repository.saveGrowthGoals(nextGoals);
        const writeResult = repository.getLastWriteResult();

        if (!writeResult) {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Esito della scrittura non verificabile (getLastWriteResult nullo).",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }
        if (writeResult.status === "unverifiable") {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Scrittura su storage non verificabile: esito non confermato.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }
        if (!writeResult.ok) {
          return failResult({
            status: "persistence_failed",
            intent,
            proposalId: proposal.proposalId,
            message: `Salvataggio obiettivo fallito (${writeResult.errorCode ?? writeResult.status}).`,
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }

        const snapshotAfter = repository.loadSnapshot();
        const matchesAfter = snapshotAfter.growthGoals.filter((g) => g.id === created.id);
        const titleDuplicates = snapshotAfter.growthGoals.filter(
          (g) => normalizeText(g.title) === normalizedNew
        );
        if (
          snapshotAfter.revision <= snapshotBefore.revision ||
          hasDuplicateIds(snapshotAfter.growthGoals) ||
          snapshotAfter.growthGoals.length !== snapshotBefore.growthGoals.length + 1 ||
          matchesAfter.length !== 1 ||
          titleDuplicates.length !== 1 ||
          matchesAfter[0].title !== created.title
        ) {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Verifica post-scrittura fallita dopo la creazione dell'obiettivo.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }

        return {
          ok: true,
          status: "success",
          intent,
          proposalId: proposal.proposalId,
          message: `Obiettivo "${matchesAfter[0].title}" creato e verificato dopo il salvataggio.`,
          entity: { kind: "goal", goal: matchesAfter[0] },
          snapshotBeforeRevision: snapshotBefore.revision,
          snapshotAfterRevision: snapshotAfter.revision,
          writeResult,
          aiMemorySynced: false,
          persistedLocally: true,
          verifiedPostWrite: true,
        };
      }

      if (
        intent === "EDIT_GOAL" ||
        intent === "SET_GOAL_STATUS" ||
        intent === "ADD_GOAL_STEP" ||
        intent === "TOGGLE_GOAL_STEP" ||
        intent === "DELETE_GOAL"
      ) {
        const targetGoal = snapshotBefore.growthGoals.find(
          (g) => g.id === proposal.targetEntityId
        );
        if (!targetGoal) {
          return failResult({
            status: "not_found",
            intent,
            proposalId: proposal.proposalId,
            message: `Obiettivo "${proposal.targetEntityId}" non trovato nei dati correnti.`,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }

        let targetStep: GrowthGoalStep | undefined;
        if (intent === "TOGGLE_GOAL_STEP") {
          targetStep = targetGoal.steps.find((s) => s.id === proposal.targetSubItemId);
          if (!targetStep) {
            return failResult({
              status: "not_found",
              intent,
              proposalId: proposal.proposalId,
              message: `Passaggio "${proposal.targetSubItemId}" non trovato nell'obiettivo "${targetGoal.title}".`,
              snapshotBeforeRevision: snapshotBefore.revision,
            });
          }
        }

        const staleReason = this.checkTargetStaleness(
          proposal,
          snapshotBefore,
          targetGoal,
          targetStep
        );
        if (staleReason) {
          return failResult({
            status: "stale_proposal",
            intent,
            proposalId: proposal.proposalId,
            message: staleReason,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }

        let nextGoals: GrowthGoal[];
        let updatedGoal: GrowthGoal | undefined;
        let expectedAddedStepTitle: string | undefined;

        if (intent === "EDIT_GOAL") {
          if (slots.newTitle?.trim()) {
            const normNext = normalizeText(slots.newTitle);
            const conflict = snapshotBefore.growthGoals.some(
              (g) => g.id !== targetGoal.id && normalizeText(g.title) === normNext
            );
            if (conflict) {
              return failResult({
                status: "rejected",
                intent,
                proposalId: proposal.proposalId,
                message: `Esiste già un altro obiettivo con il titolo "${slots.newTitle}".`,
                snapshotBeforeRevision: snapshotBefore.revision,
              });
            }
          }
          updatedGoal = updateGrowthGoal(
            targetGoal,
            { title: slots.newTitle, description: slots.newDescription },
            nowIso
          );
          if (updatedGoal === targetGoal) {
            return failResult({
              status: "rejected",
              intent,
              proposalId: proposal.proposalId,
              message: "Nessuna variazione effettiva applicabile all'obiettivo (dati identici o non sicuri).",
              snapshotBeforeRevision: snapshotBefore.revision,
            });
          }
          nextGoals = snapshotBefore.growthGoals.map((g) =>
            g.id === targetGoal.id ? updatedGoal! : g
          );
        } else if (intent === "SET_GOAL_STATUS") {
          if (targetGoal.status === slots.goalStatus) {
            return failResult({
              status: "rejected",
              intent,
              proposalId: proposal.proposalId,
              message: `L'obiettivo "${targetGoal.title}" è già nello stato "${slots.goalStatus}".`,
              snapshotBeforeRevision: snapshotBefore.revision,
            });
          }
          updatedGoal = setGrowthGoalStatus(targetGoal, slots.goalStatus!, nowIso);
          nextGoals = snapshotBefore.growthGoals.map((g) =>
            g.id === targetGoal.id ? updatedGoal! : g
          );
        } else if (intent === "ADD_GOAL_STEP") {
          const duplicateStep = targetGoal.steps.some(
            (s) => normalizeText(s.title) === normalizeText(slots.stepTitle!)
          );
          if (duplicateStep) {
            return failResult({
              status: "rejected",
              intent,
              proposalId: proposal.proposalId,
              message: `Il passaggio "${slots.stepTitle}" esiste già nell'obiettivo "${targetGoal.title}".`,
              snapshotBeforeRevision: snapshotBefore.revision,
            });
          }
          updatedGoal = addGrowthGoalStep(targetGoal, slots.stepTitle!, nowIso);
          if (updatedGoal === targetGoal || updatedGoal.steps.length !== targetGoal.steps.length + 1) {
            return failResult({
              status: "rejected",
              intent,
              proposalId: proposal.proposalId,
              message: "Impossibile aggiungere il passaggio (limite massimo raggiunto o contenuto non valido).",
              snapshotBeforeRevision: snapshotBefore.revision,
            });
          }
          expectedAddedStepTitle = updatedGoal.steps[updatedGoal.steps.length - 1].title;
          nextGoals = snapshotBefore.growthGoals.map((g) =>
            g.id === targetGoal.id ? updatedGoal! : g
          );
        } else if (intent === "TOGGLE_GOAL_STEP") {
          updatedGoal = toggleGrowthGoalStep(targetGoal, targetStep!.id, nowIso);
          if (updatedGoal === targetGoal) {
            return failResult({
              status: "rejected",
              intent,
              proposalId: proposal.proposalId,
              message: "Impossibile aggiornare lo stato del passaggio.",
              snapshotBeforeRevision: snapshotBefore.revision,
            });
          }
          nextGoals = snapshotBefore.growthGoals.map((g) =>
            g.id === targetGoal.id ? updatedGoal! : g
          );
        } else {
          // DELETE_GOAL
          nextGoals = deleteGrowthGoal(snapshotBefore.growthGoals, targetGoal.id);
        }

        this.consumeAuthorization(authorization!);
        repository.saveGrowthGoals(nextGoals);
        const writeResult = repository.getLastWriteResult();

        if (!writeResult || writeResult.status === "unverifiable") {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Esito della scrittura non verificabile dopo il salvataggio dell'obiettivo.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }
        if (!writeResult.ok) {
          return failResult({
            status: "persistence_failed",
            intent,
            proposalId: proposal.proposalId,
            message: `Persistenza obiettivo fallita (${writeResult.errorCode ?? writeResult.status}).`,
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }

        const snapshotAfter = repository.loadSnapshot();
        if (
          snapshotAfter.revision <= snapshotBefore.revision ||
          hasDuplicateIds(snapshotAfter.growthGoals)
        ) {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Verifica post-scrittura fallita (revisione invariata o ID duplicati).",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }

        if (intent === "DELETE_GOAL") {
          const stillPresent = snapshotAfter.growthGoals.some((g) => g.id === targetGoal.id);
          if (
            stillPresent ||
            snapshotAfter.growthGoals.length !== snapshotBefore.growthGoals.length - 1
          ) {
            return failResult({
              status: "verification_failed",
              intent,
              proposalId: proposal.proposalId,
              message: "Verifica post-scrittura fallita: l'obiettivo risulta ancora presente dopo l'eliminazione.",
              snapshotBeforeRevision: snapshotBefore.revision,
              writeResult,
            });
          }
          return {
            ok: true,
            status: "success",
            intent,
            proposalId: proposal.proposalId,
            message: `Obiettivo "${targetGoal.title}" eliminato e rimozione verificata.`,
            entity: {
              kind: "deleted_goal",
              deletedGoalId: targetGoal.id,
              remainingGoalsCount: snapshotAfter.growthGoals.length,
            },
            snapshotBeforeRevision: snapshotBefore.revision,
            snapshotAfterRevision: snapshotAfter.revision,
            writeResult,
            aiMemorySynced: false,
            persistedLocally: true,
            verifiedPostWrite: true,
          };
        }

        const afterMatches = snapshotAfter.growthGoals.filter((g) => g.id === targetGoal.id);
        if (
          afterMatches.length !== 1 ||
          snapshotAfter.growthGoals.length !== snapshotBefore.growthGoals.length
        ) {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Verifica post-scrittura fallita: identità o conteggio obiettivi non coerente.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }
        const verifiedGoal = afterMatches[0];
        if (verifiedGoal.createdAt !== targetGoal.createdAt) {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Verifica post-scrittura fallita: identità storica dell'obiettivo alterata.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }

        if (intent === "EDIT_GOAL") {
          if (
            verifiedGoal.title !== updatedGoal!.title ||
            verifiedGoal.description !== updatedGoal!.description
          ) {
            return failResult({
              status: "verification_failed",
              intent,
              proposalId: proposal.proposalId,
              message: "Verifica post-scrittura fallita: i dettagli dell'obiettivo non corrispondono.",
              snapshotBeforeRevision: snapshotBefore.revision,
              writeResult,
            });
          }
        } else if (intent === "SET_GOAL_STATUS") {
          if (verifiedGoal.status !== slots.goalStatus) {
            return failResult({
              status: "verification_failed",
              intent,
              proposalId: proposal.proposalId,
              message: "Verifica post-scrittura fallita: lo stato dell'obiettivo non risulta aggiornato.",
              snapshotBeforeRevision: snapshotBefore.revision,
              writeResult,
            });
          }
        } else if (intent === "ADD_GOAL_STEP") {
          const addedStep = verifiedGoal.steps.find(
            (s) => s.title === expectedAddedStepTitle
          );
          if (
            verifiedGoal.steps.length !== targetGoal.steps.length + 1 ||
            !addedStep ||
            hasDuplicateIds(verifiedGoal.steps)
          ) {
            return failResult({
              status: "verification_failed",
              intent,
              proposalId: proposal.proposalId,
              message: "Verifica post-scrittura fallita: il nuovo passaggio non risulta salvato correttamente.",
              snapshotBeforeRevision: snapshotBefore.revision,
              writeResult,
            });
          }
          return {
            ok: true,
            status: "success",
            intent,
            proposalId: proposal.proposalId,
            message: `Passaggio "${addedStep.title}" aggiunto all'obiettivo "${verifiedGoal.title}" e verificato.`,
            entity: { kind: "goal_step", goal: verifiedGoal, step: addedStep },
            snapshotBeforeRevision: snapshotBefore.revision,
            snapshotAfterRevision: snapshotAfter.revision,
            writeResult,
            aiMemorySynced: false,
            persistedLocally: true,
            verifiedPostWrite: true,
          };
        } else if (intent === "TOGGLE_GOAL_STEP") {
          const verifiedStep = verifiedGoal.steps.find((s) => s.id === targetStep!.id);
          if (!verifiedStep || verifiedStep.done !== !targetStep!.done) {
            return failResult({
              status: "verification_failed",
              intent,
              proposalId: proposal.proposalId,
              message: "Verifica post-scrittura fallita: stato del passaggio non aggiornato.",
              snapshotBeforeRevision: snapshotBefore.revision,
              writeResult,
            });
          }
          return {
            ok: true,
            status: "success",
            intent,
            proposalId: proposal.proposalId,
            message: `Passaggio "${verifiedStep.title}" aggiornato e verificato.`,
            entity: { kind: "goal_step", goal: verifiedGoal, step: verifiedStep },
            snapshotBeforeRevision: snapshotBefore.revision,
            snapshotAfterRevision: snapshotAfter.revision,
            writeResult,
            aiMemorySynced: false,
            persistedLocally: true,
            verifiedPostWrite: true,
          };
        }

        return {
          ok: true,
          status: "success",
          intent,
          proposalId: proposal.proposalId,
          message: `Obiettivo "${verifiedGoal.title}" aggiornato e verificato dopo il salvataggio.`,
          entity: { kind: "goal", goal: verifiedGoal },
          snapshotBeforeRevision: snapshotBefore.revision,
          snapshotAfterRevision: snapshotAfter.revision,
          writeResult,
          aiMemorySynced: false,
          persistedLocally: true,
          verifiedPostWrite: true,
        };
      }

      // ==================== ESECUZIONE PIANI ====================
      if (intent === "CREATE_PLAN") {
        const staleReason = this.checkTargetStaleness(proposal, snapshotBefore);
        if (staleReason) {
          return failResult({
            status: "stale_proposal",
            intent,
            proposalId: proposal.proposalId,
            message: staleReason,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }

        const normGoal = normalizeText(slots.title!);
        const duplicatePlan = snapshotBefore.plans.some(
          (p) =>
            p.status !== "archived" &&
            (normalizeText(p.title) === normGoal || normalizeText(p.declaredGoal) === normGoal)
        );
        if (duplicatePlan) {
          return failResult({
            status: "rejected",
            intent,
            proposalId: proposal.proposalId,
            message: `Esiste già un piano per "${slots.title}". Nessun duplicato creato.`,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }

        const createdPlan = createPlan(
          {
            declaredGoal: slots.title!,
            desiredOutcome: slots.description,
            horizon: slots.horizon ?? "weekly",
            dailyMinutesLimit: slots.dailyMinutesLimit,
            // Sezione 8: non si attiva la memoria AI per operazioni locali; consentEnabled=false mantiene sessionOnly/local-safe
            consentEnabled: false,
            crisisBlocked: false,
            existingMissionTitles: snapshotBefore.missions.map((m) => m.title),
            growthGoalTitles: snapshotBefore.growthGoals.map((g) => g.title),
          },
          nowIso
        );

        const nextPlans = [createdPlan, ...snapshotBefore.plans];
        this.consumeAuthorization(authorization!);
        repository.savePlans(nextPlans);
        const writeResult = repository.getLastWriteResult();

        if (!writeResult || writeResult.status === "unverifiable") {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Esito della scrittura non verificabile dopo il salvataggio del piano.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }
        if (!writeResult.ok) {
          return failResult({
            status: "persistence_failed",
            intent,
            proposalId: proposal.proposalId,
            message: `Salvataggio piano fallito (${writeResult.errorCode ?? writeResult.status}).`,
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }

        const snapshotAfter = repository.loadSnapshot();
        const matchesAfter = snapshotAfter.plans.filter((p) => p.id === createdPlan.id);
        const duplicateTitleAfter = snapshotAfter.plans.filter(
          (p) => p.status !== "archived" && normalizeText(p.declaredGoal) === normGoal
        );
        if (
          snapshotAfter.revision <= snapshotBefore.revision ||
          hasDuplicateIds(snapshotAfter.plans) ||
          snapshotAfter.plans.length !== snapshotBefore.plans.length + 1 ||
          matchesAfter.length !== 1 ||
          duplicateTitleAfter.length !== 1 ||
          matchesAfter[0].title !== createdPlan.title
        ) {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Verifica post-scrittura fallita dopo la creazione del piano.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }

        return {
          ok: true,
          status: "success",
          intent,
          proposalId: proposal.proposalId,
          message: `Piano "${matchesAfter[0].title}" creato e verificato dopo il salvataggio.`,
          entity: { kind: "plan", plan: matchesAfter[0] },
          snapshotBeforeRevision: snapshotBefore.revision,
          snapshotAfterRevision: snapshotAfter.revision,
          writeResult,
          aiMemorySynced: false,
          persistedLocally: true,
          verifiedPostWrite: true,
        };
      }

      // EDIT_PLAN | TOGGLE_PLAN_PAUSE | TRANSITION_PLAN_TASK | RECALCULATE_PLAN | DELETE_PLAN
      const targetPlan = snapshotBefore.plans.find((p) => p.id === proposal.targetEntityId);
      if (!targetPlan) {
        return failResult({
          status: "not_found",
          intent,
          proposalId: proposal.proposalId,
          message: `Piano "${proposal.targetEntityId}" non trovato nei dati correnti.`,
          snapshotBeforeRevision: snapshotBefore.revision,
        });
      }

      let targetTask: PlanTask | undefined;
      if (intent === "TRANSITION_PLAN_TASK") {
        targetTask = targetPlan.tasks.find((t) => t.id === proposal.targetSubItemId);
        if (!targetTask) {
          return failResult({
            status: "not_found",
            intent,
            proposalId: proposal.proposalId,
            message: `Attività "${proposal.targetSubItemId}" non trovata nel piano "${targetPlan.title}".`,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }
      }

      const staleReason = this.checkTargetStaleness(
        proposal,
        snapshotBefore,
        undefined,
        undefined,
        targetPlan,
        targetTask
      );
      if (staleReason) {
        return failResult({
          status: "stale_proposal",
          intent,
          proposalId: proposal.proposalId,
          message: staleReason,
          snapshotBeforeRevision: snapshotBefore.revision,
        });
      }

      let nextPlans: PersonalPlan[];
      let updatedPlan: PersonalPlan | undefined;

      if (intent === "EDIT_PLAN") {
        if (slots.newTitle?.trim()) {
          const normNext = normalizeText(slots.newTitle);
          const conflict = snapshotBefore.plans.some(
            (p) => p.id !== targetPlan.id && p.status !== "archived" && normalizeText(p.title) === normNext
          );
          if (conflict) {
            return failResult({
              status: "rejected",
              intent,
              proposalId: proposal.proposalId,
              message: `Esiste già un altro piano intitolato "${slots.newTitle}".`,
              snapshotBeforeRevision: snapshotBefore.revision,
            });
          }
        }
        updatedPlan = updatePlanDetails(
          targetPlan,
          {
            title: slots.newTitle,
            desiredOutcome: slots.newDescription,
            dailyMinutesLimit: slots.dailyMinutesLimit,
          },
          "Modifica piano autorizzata dall'utente.",
          nowIso
        );
        if (
          updatedPlan.title === targetPlan.title &&
          updatedPlan.desiredOutcome === targetPlan.desiredOutcome &&
          updatedPlan.dailyMinutesLimit === targetPlan.dailyMinutesLimit
        ) {
          return failResult({
            status: "rejected",
            intent,
            proposalId: proposal.proposalId,
            message: "Nessuna variazione effettiva rilevata rispetto ai dettagli attuali del piano.",
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }
        nextPlans = snapshotBefore.plans.map((p) =>
          p.id === targetPlan.id ? updatedPlan! : p
        );
      } else if (intent === "TOGGLE_PLAN_PAUSE") {
        if (targetPlan.status === "completed" || targetPlan.status === "archived") {
          return failResult({
            status: "rejected",
            intent,
            proposalId: proposal.proposalId,
            message: `Il piano "${targetPlan.title}" è nello stato "${targetPlan.status}" e non può essere messo in pausa o ripreso.`,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }
        if (slots.planPauseAction === "pause" && targetPlan.status === "paused") {
          return failResult({
            status: "rejected",
            intent,
            proposalId: proposal.proposalId,
            message: `Il piano "${targetPlan.title}" è già in pausa.`,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }
        if (slots.planPauseAction === "resume" && targetPlan.status === "active") {
          return failResult({
            status: "rejected",
            intent,
            proposalId: proposal.proposalId,
            message: `Il piano "${targetPlan.title}" è già attivo.`,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }
        updatedPlan = togglePlanPause(targetPlan, nowIso);
        nextPlans = snapshotBefore.plans.map((p) =>
          p.id === targetPlan.id ? updatedPlan! : p
        );
      } else if (intent === "TRANSITION_PLAN_TASK") {
        if (targetTask!.status === slots.taskStatus) {
          return failResult({
            status: "rejected",
            intent,
            proposalId: proposal.proposalId,
            message: `L'attività "${targetTask!.title}" è già nello stato "${slots.taskStatus}".`,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }
        updatedPlan = transitionTaskStatus(
          targetPlan,
          targetTask!.id,
          slots.taskStatus!,
          nowIso
        );
        nextPlans = snapshotBefore.plans.map((p) =>
          p.id === targetPlan.id ? updatedPlan! : p
        );
      } else if (intent === "RECALCULATE_PLAN") {
        if (targetPlan.status === "completed" || targetPlan.status === "archived") {
          return failResult({
            status: "rejected",
            intent,
            proposalId: proposal.proposalId,
            message: `Il piano "${targetPlan.title}" è nello stato "${targetPlan.status}" e non può essere ricalcolato.`,
            snapshotBeforeRevision: snapshotBefore.revision,
          });
        }
        updatedPlan = recalculatePlan(targetPlan, {
          reason:
            slots.recalculateReason?.trim() || "Ricalcolo piano confermato dall'utente.",
          newDailyMinutesLimit: slots.dailyMinutesLimit,
          nowIso,
        });
        nextPlans = snapshotBefore.plans.map((p) =>
          p.id === targetPlan.id ? updatedPlan! : p
        );
      } else {
        // DELETE_PLAN
        nextPlans = snapshotBefore.plans.filter((p) => p.id !== targetPlan.id);
      }

      this.consumeAuthorization(authorization!);
      repository.savePlans(nextPlans);
      const writeResult = repository.getLastWriteResult();

      if (!writeResult || writeResult.status === "unverifiable") {
        return failResult({
          status: "verification_failed",
          intent,
          proposalId: proposal.proposalId,
          message: "Esito della scrittura non verificabile dopo il salvataggio del piano.",
          snapshotBeforeRevision: snapshotBefore.revision,
          writeResult,
        });
      }
      if (!writeResult.ok) {
        return failResult({
          status: "persistence_failed",
          intent,
          proposalId: proposal.proposalId,
          message: `Persistenza piano fallita (${writeResult.errorCode ?? writeResult.status}).`,
          snapshotBeforeRevision: snapshotBefore.revision,
          writeResult,
        });
      }

      const snapshotAfter = repository.loadSnapshot();
      if (
        snapshotAfter.revision <= snapshotBefore.revision ||
        hasDuplicateIds(snapshotAfter.plans)
      ) {
        return failResult({
          status: "verification_failed",
          intent,
          proposalId: proposal.proposalId,
          message: "Verifica post-scrittura fallita (revisione invariata o piani duplicati).",
          snapshotBeforeRevision: snapshotBefore.revision,
          writeResult,
        });
      }

      if (intent === "DELETE_PLAN") {
        const stillPresent = snapshotAfter.plans.some((p) => p.id === targetPlan.id);
        if (stillPresent || snapshotAfter.plans.length !== snapshotBefore.plans.length - 1) {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Verifica post-scrittura fallita: il piano risulta ancora presente dopo l'eliminazione.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }
        return {
          ok: true,
          status: "success",
          intent,
          proposalId: proposal.proposalId,
          message: `Piano "${targetPlan.title}" eliminato e rimozione verificata.`,
          entity: {
            kind: "deleted_plan",
            deletedPlanId: targetPlan.id,
            remainingPlansCount: snapshotAfter.plans.length,
          },
          snapshotBeforeRevision: snapshotBefore.revision,
          snapshotAfterRevision: snapshotAfter.revision,
          writeResult,
          aiMemorySynced: false,
          persistedLocally: true,
          verifiedPostWrite: true,
        };
      }

      const afterMatches = snapshotAfter.plans.filter((p) => p.id === targetPlan.id);
      if (
        afterMatches.length !== 1 ||
        snapshotAfter.plans.length !== snapshotBefore.plans.length
      ) {
        return failResult({
          status: "verification_failed",
          intent,
          proposalId: proposal.proposalId,
          message: "Verifica post-scrittura fallita: identità o conteggio piani non coerente.",
          snapshotBeforeRevision: snapshotBefore.revision,
          writeResult,
        });
      }
      const verifiedPlan = afterMatches[0];
      if (verifiedPlan.createdAt !== targetPlan.createdAt) {
        return failResult({
          status: "verification_failed",
          intent,
          proposalId: proposal.proposalId,
          message: "Verifica post-scrittura fallita: identità storica del piano alterata.",
          snapshotBeforeRevision: snapshotBefore.revision,
          writeResult,
        });
      }

      if (intent === "EDIT_PLAN") {
        if (
          verifiedPlan.title !== updatedPlan!.title ||
          verifiedPlan.desiredOutcome !== updatedPlan!.desiredOutcome ||
          verifiedPlan.dailyMinutesLimit !== updatedPlan!.dailyMinutesLimit
        ) {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Verifica post-scrittura fallita: i dettagli del piano non corrispondono.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }
      } else if (intent === "TOGGLE_PLAN_PAUSE") {
        if (verifiedPlan.status !== updatedPlan!.status) {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Verifica post-scrittura fallita: stato pausa/ripresa del piano non aggiornato.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }
      } else if (intent === "TRANSITION_PLAN_TASK") {
        const verifiedTask = verifiedPlan.tasks.find((t) => t.id === targetTask!.id);
        if (
          !verifiedTask ||
          verifiedTask.status !== slots.taskStatus ||
          verifiedPlan.progressPercent !== updatedPlan!.progressPercent
        ) {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Verifica post-scrittura fallita: stato attività del piano non aggiornato.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }
        return {
          ok: true,
          status: "success",
          intent,
          proposalId: proposal.proposalId,
          message: `Attività "${verifiedTask.title}" aggiornata allo stato "${verifiedTask.status}" e verificata.`,
          entity: { kind: "plan_task", plan: verifiedPlan, task: verifiedTask },
          snapshotBeforeRevision: snapshotBefore.revision,
          snapshotAfterRevision: snapshotAfter.revision,
          writeResult,
          aiMemorySynced: false,
          persistedLocally: true,
          verifiedPostWrite: true,
        };
      } else if (intent === "RECALCULATE_PLAN") {
        const expectedLatestRevId = updatedPlan!.revisions[0]?.id;
        const actualLatestRevId = verifiedPlan.revisions[0]?.id;
        if (
          verifiedPlan.dailyMinutesLimit !== updatedPlan!.dailyMinutesLimit ||
          (expectedLatestRevId && actualLatestRevId !== expectedLatestRevId)
        ) {
          return failResult({
            status: "verification_failed",
            intent,
            proposalId: proposal.proposalId,
            message: "Verifica post-scrittura fallita: il ricalcolo del piano non risulta persistito.",
            snapshotBeforeRevision: snapshotBefore.revision,
            writeResult,
          });
        }
      }

      return {
        ok: true,
        status: "success",
        intent,
        proposalId: proposal.proposalId,
        message: `Piano "${verifiedPlan.title}" aggiornato e verificato dopo il salvataggio.`,
        entity: { kind: "plan", plan: verifiedPlan },
        snapshotBeforeRevision: snapshotBefore.revision,
        snapshotAfterRevision: snapshotAfter.revision,
        writeResult,
        aiMemorySynced: false,
        persistedLocally: true,
        verifiedPostWrite: true,
      };
    } finally {
      this.isExecuting = false;
    }
  }
}
