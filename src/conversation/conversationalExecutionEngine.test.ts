import assert from "node:assert/strict";
import test from "node:test";
import { ConsentLifecycleService } from "../cognitive/consentLifecycleService";
import { createGrowthGoal } from "../growth/engine";
import type { GrowthGoal } from "../growth/types";
import { MEMORY_STORAGE_KEYS } from "../memory/storage";
import { DataRepository } from "../persistence/dataManagement";
import { MemoryStorageAdapter } from "../persistence/storageAdapters";
import type {
  BootProtectionGateReport,
  IndexedDbMirrorPort,
  OperationalDataSnapshot,
  StorageWriteResult,
} from "../persistence/types";
import { createPlan } from "../planning/planningEngine";
import type { PersonalPlan } from "../planning/types";
import { parseConversationalIntentV2 } from "./conversationalIntentParser";
import { resolveConversationalEntities } from "./conversationalEntityResolver";
import {
  computeProposalDigest,
  ConversationalExecutionEngine,
  createExecutionProposalFromResolution,
  type ConversationalExecutionProposal,
  type ExecutionAuthorizationProof,
  type OperationalRepositoryPort,
} from "./conversationalExecutionEngine";

const BASE_NOW = "2026-12-08T10:00:00.000Z";
const LATER_NOW = "2026-12-08T10:01:00.000Z";

function createIsolatedRepository(): {
  repo: DataRepository;
  adapter: MemoryStorageAdapter;
} {
  const adapter = new MemoryStorageAdapter();
  const repo = new DataRepository(adapter, { disableIndexedDb: true });
  return { repo, adapter };
}

function makeAuthProof(
  proposal: ConversationalExecutionProposal,
  overrides?: Partial<ExecutionAuthorizationProof>
): ExecutionAuthorizationProof {
  const idx = `${proposal.proposalId}-${Math.random().toString(36).slice(2, 7)}`;
  return {
    authorizationId: `auth-${idx}`,
    proposalId: proposal.proposalId,
    proposalDigest: proposal.proposalDigest,
    intent: proposal.intent,
    targetEntityId: proposal.targetEntityId,
    confirmedByUser: true,
    source: "explicit_ui_confirmation",
    grantedAt: BASE_NOW,
    expiresAt: "2026-12-08T10:15:00.000Z",
    singleUseNonce: `nonce-${idx}`,
    ...overrides,
  };
}

function buildSafeGateReport(
  overrides?: Partial<BootProtectionGateReport>
): BootProtectionGateReport {
  return {
    status: "safe_to_load",
    safeToLoad: true,
    legacyMigrationAllowed: true,
    backupRecoveryAllowed: true,
    legacyMigrationPending: false,
    indexedDbVerificationRequired: false,
    indexedDbVerified: true,
    blocked: false,
    protectionLevel: "none",
    localTombstoneStatus: "missing",
    deletionGuardStatus: "inactive",
    mirrorTombstoneStatus: "unavailable",
    reason: "Protezione verificata per test.",
    ...overrides,
  };
}

function makeProposalFromPhrase(params: {
  proposalId: string;
  phrase: string;
  repo: OperationalRepositoryPort;
  nowIso?: string;
  ttlMs?: number;
}): ConversationalExecutionProposal {
  const snapshot = params.repo.loadSnapshot();
  const parsed = parseConversationalIntentV2(params.phrase);
  assert.equal(parsed.matched, true, `Atteso match per frase di test "${params.phrase}"`);
  const resolution = resolveConversationalEntities({
    parsed,
    goals: snapshot.growthGoals,
    plans: snapshot.plans,
    nowIso: params.nowIso ?? BASE_NOW,
  });
  return createExecutionProposalFromResolution({
    proposalId: params.proposalId,
    resolution,
    snapshot,
    createdAt: params.nowIso ?? BASE_NOW,
    ttlMs: params.ttlMs,
  });
}

test("V2.2 - Tutte le 6 operazioni CRUD sugli obiettivi con verifica pre e post scrittura", () => {
  const { repo } = createIsolatedRepository();
  const engine = new ConversationalExecutionEngine();

  // 1. CREATE_GOAL
  const pCreate = makeProposalFromPhrase({
    proposalId: "prop-g-create",
    phrase: "Crea un nuovo obiettivo: Dormire meglio con descrizione Riposo regolare",
    repo,
  });
  const resCreate = engine.execute({
    proposal: pCreate,
    authorization: makeAuthProof(pCreate),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resCreate.ok, true);
  assert.equal(resCreate.status, "success");
  assert.equal(resCreate.verifiedPostWrite, true);
  assert.equal(resCreate.persistedLocally, true);
  assert.equal(resCreate.aiMemorySynced, false);
  assert.equal(resCreate.entity?.kind, "goal");
  const goalId = resCreate.entity?.kind === "goal" ? resCreate.entity.goal.id : "";
  const createdAt = resCreate.entity?.kind === "goal" ? resCreate.entity.goal.createdAt : "";
  assert.ok(goalId);
  assert.equal(repo.getGrowthGoals().length, 1);

  // 2. EDIT_GOAL
  const pEdit = makeProposalFromPhrase({
    proposalId: "prop-g-edit",
    phrase: "Rinomina l'obiettivo 'Dormire meglio' in 'Sonno profondo'",
    repo,
  });
  const resEdit = engine.execute({
    proposal: pEdit,
    authorization: makeAuthProof(pEdit),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resEdit.ok, true);
  assert.equal(resEdit.status, "success");
  assert.equal(resEdit.entity?.kind, "goal");
  if (resEdit.entity?.kind === "goal") {
    assert.equal(resEdit.entity.goal.id, goalId);
    assert.equal(resEdit.entity.goal.createdAt, createdAt);
    assert.equal(resEdit.entity.goal.title, "Sonno profondo");
  }

  // 3. ADD_GOAL_STEP
  const pAddStep = makeProposalFromPhrase({
    proposalId: "prop-g-add-step",
    phrase: "Aggiungi il passaggio 'Spegnere gli schermi alle 22' all'obiettivo 'Sonno profondo'",
    repo,
  });
  const resAddStep = engine.execute({
    proposal: pAddStep,
    authorization: makeAuthProof(pAddStep),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resAddStep.ok, true);
  assert.equal(resAddStep.status, "success");
  assert.equal(resAddStep.entity?.kind, "goal_step");
  const stepId = resAddStep.entity?.kind === "goal_step" ? resAddStep.entity.step.id : "";
  assert.ok(stepId);
  assert.equal(repo.getGrowthGoals()[0].steps.length, 1);

  // 4. TOGGLE_GOAL_STEP
  const pToggleStep = makeProposalFromPhrase({
    proposalId: "prop-g-toggle-step",
    phrase: "Ho completato il passaggio 'Spegnere gli schermi alle 22'",
    repo,
  });
  const resToggleStep = engine.execute({
    proposal: pToggleStep,
    authorization: makeAuthProof(pToggleStep),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resToggleStep.ok, true);
  assert.equal(resToggleStep.status, "success");
  assert.equal(repo.getGrowthGoals()[0].steps[0].done, true);

  // 5. SET_GOAL_STATUS (in_pausa e completato)
  const pPause = makeProposalFromPhrase({
    proposalId: "prop-g-pause",
    phrase: "Metti in pausa l'obiettivo 'Sonno profondo'",
    repo,
  });
  const resPause = engine.execute({
    proposal: pPause,
    authorization: makeAuthProof(pPause),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resPause.ok, true);
  assert.equal(resPause.status, "success");
  assert.equal(repo.getGrowthGoals()[0].status, "in_pausa");

  const pComplete = makeProposalFromPhrase({
    proposalId: "prop-g-complete",
    phrase: "Segna come completato l'obiettivo 'Sonno profondo'",
    repo,
  });
  const resComplete = engine.execute({
    proposal: pComplete,
    authorization: makeAuthProof(pComplete),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resComplete.ok, true);
  assert.equal(repo.getGrowthGoals()[0].status, "completato");

  // 6. DELETE_GOAL
  const pDelete = makeProposalFromPhrase({
    proposalId: "prop-g-delete",
    phrase: "Elimina l'obiettivo 'Sonno profondo'",
    repo,
  });
  const resDelete = engine.execute({
    proposal: pDelete,
    authorization: makeAuthProof(pDelete),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resDelete.ok, true);
  assert.equal(resDelete.status, "success");
  assert.equal(resDelete.entity?.kind, "deleted_goal");
  assert.equal(repo.getGrowthGoals().length, 0);
});

test("V2.2 - Tutte le 6 operazioni CRUD sui piani personali con verifica pre e post scrittura", () => {
  const { repo } = createIsolatedRepository();
  const engine = new ConversationalExecutionEngine();

  // 1. CREATE_PLAN
  const pCreate = makeProposalFromPhrase({
    proposalId: "prop-p-create",
    phrase: "Crea un nuovo piano settimanale per imparare il francese con 25 minuti al giorno",
    repo,
  });
  const resCreate = engine.execute({
    proposal: pCreate,
    authorization: makeAuthProof(pCreate),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resCreate.ok, true);
  assert.equal(resCreate.status, "success");
  assert.equal(resCreate.entity?.kind, "plan");
  const planId = resCreate.entity?.kind === "plan" ? resCreate.entity.plan.id : "";
  const createdAt = resCreate.entity?.kind === "plan" ? resCreate.entity.plan.createdAt : "";
  assert.ok(planId);
  assert.equal(repo.getPlans().length, 1);

  // 2. EDIT_PLAN
  const pEdit = makeProposalFromPhrase({
    proposalId: "prop-p-edit",
    phrase: "Modifica il piano 'imparare il francese' a 40 minuti al giorno",
    repo,
  });
  const resEdit = engine.execute({
    proposal: pEdit,
    authorization: makeAuthProof(pEdit),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resEdit.ok, true);
  assert.equal(repo.getPlans()[0].id, planId);
  assert.equal(repo.getPlans()[0].createdAt, createdAt);
  assert.equal(repo.getPlans()[0].dailyMinutesLimit, 40);

  // 3. TOGGLE_PLAN_PAUSE (pausa e ripresa)
  const pPause = makeProposalFromPhrase({
    proposalId: "prop-p-pause",
    phrase: "Metti in pausa il piano 'imparare il francese'",
    repo,
  });
  const resPause = engine.execute({
    proposal: pPause,
    authorization: makeAuthProof(pPause),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resPause.ok, true);
  assert.equal(repo.getPlans()[0].status, "paused");

  const pResume = makeProposalFromPhrase({
    proposalId: "prop-p-resume",
    phrase: "Riprendi il piano 'imparare il francese'",
    repo,
  });
  const resResume = engine.execute({
    proposal: pResume,
    authorization: makeAuthProof(pResume),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resResume.ok, true);
  assert.equal(repo.getPlans()[0].status, "active");

  // 4. TRANSITION_PLAN_TASK
  const pTask = makeProposalFromPhrase({
    proposalId: "prop-p-task",
    phrase: "Ho completato la prima attività del piano 'imparare il francese'",
    repo,
  });
  const resTask = engine.execute({
    proposal: pTask,
    authorization: makeAuthProof(pTask),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resTask.ok, true);
  assert.equal(resTask.entity?.kind, "plan_task");
  assert.equal(repo.getPlans()[0].tasks[0].status, "completed");

  // 5. RECALCULATE_PLAN
  const pRecalc = makeProposalFromPhrase({
    proposalId: "prop-p-recalc",
    phrase: "Ricalcola il piano 'imparare il francese' con 20 minuti al giorno",
    repo,
  });
  const revCountBefore = repo.getPlans()[0].revisions.length;
  const resRecalc = engine.execute({
    proposal: pRecalc,
    authorization: makeAuthProof(pRecalc),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resRecalc.ok, true);
  assert.equal(repo.getPlans()[0].dailyMinutesLimit, 20);
  assert.equal(repo.getPlans()[0].revisions.length, revCountBefore + 1);

  // 6. DELETE_PLAN
  const pDelete = makeProposalFromPhrase({
    proposalId: "prop-p-delete",
    phrase: "Elimina il piano 'imparare il francese'",
    repo,
  });
  const resDelete = engine.execute({
    proposal: pDelete,
    authorization: makeAuthProof(pDelete),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resDelete.ok, true);
  assert.equal(resDelete.entity?.kind, "deleted_plan");
  assert.equal(repo.getPlans().length, 0);
});

test("V2.2 - Conferma mancante, non valida, associata a proposta diversa, riutilizzata o su READ", () => {
  const { repo } = createIsolatedRepository();
  const engine = new ConversationalExecutionEngine();

  const p1 = makeProposalFromPhrase({
    proposalId: "prop-auth-1",
    phrase: "Crea un nuovo obiettivo: Leggere ogni sera",
    repo,
  });
  const p2 = makeProposalFromPhrase({
    proposalId: "prop-auth-2",
    phrase: "Crea un nuovo obiettivo: Bere più acqua",
    repo,
  });

  // Conferma mancante
  const missingAuth = engine.execute({
    proposal: p1,
    authorization: null,
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(missingAuth.ok, false);
  assert.equal(missingAuth.status, "unauthorized");
  assert.equal(repo.getGrowthGoals().length, 0);

  // Conferma non attiva o dedotta dal linguaggio naturale
  const nlInferredAuth = engine.execute({
    proposal: p1,
    authorization: makeAuthProof(p1, { source: "natural_language" }),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(nlInferredAuth.status, "unauthorized");
  assert.equal(repo.getGrowthGoals().length, 0);

  const unconfirmed = engine.execute({
    proposal: p1,
    authorization: makeAuthProof(p1, { confirmedByUser: false }),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(unconfirmed.status, "unauthorized");

  // Conferma scaduta
  const expiredAuth = engine.execute({
    proposal: p1,
    authorization: makeAuthProof(p1, { expiresAt: "2026-12-08T09:59:00.000Z" }),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(expiredAuth.status, "unauthorized");

  // Conferma associata a una proposta differente
  const wrongProposalAuth = engine.execute({
    proposal: p1,
    authorization: makeAuthProof(p2),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(wrongProposalAuth.status, "unauthorized");
  assert.equal(repo.getGrowthGoals().length, 0);

  // Esecuzione valida consuma la conferma -> riutilizzo vietato
  const validAuth = makeAuthProof(p1);
  const okExec = engine.execute({
    proposal: p1,
    authorization: validAuth,
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(okExec.status, "success");
  assert.equal(repo.getGrowthGoals().length, 1);

  const replayAttempt = engine.execute({
    proposal: p1,
    authorization: validAuth,
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(replayAttempt.ok, false);
  assert.equal(replayAttempt.status, "unauthorized");
  assert.equal(repo.getGrowthGoals().length, 1);

  // Le operazioni READ non devono MAI essere trasformate in scritture
  const pRead = makeProposalFromPhrase({
    proposalId: "prop-read-only",
    phrase: "Quali sono i miei obiettivi salvati?",
    repo,
  });
  const readExec = engine.execute({
    proposal: pRead,
    authorization: makeAuthProof(pRead),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(readExec.ok, false);
  assert.equal(readExec.status, "rejected");
  assert.equal(repo.getGrowthGoals().length, 1);
});

test("V2.2 - Proposta incompleta, scaduta, ambigua, entità inesistente e proposta non più aggiornata", () => {
  const { repo } = createIsolatedRepository();
  const engine = new ConversationalExecutionEngine();

  const g1 = createGrowthGoal({ title: "Meditare la mattina" }, BASE_NOW)!;
  const g2 = createGrowthGoal({ title: "Meditare la sera" }, BASE_NOW)!;
  repo.saveGrowthGoals([g1, g2]);
  const revBefore = repo.loadSnapshot().revision;

  // 1. Proposta incompleta (manca titolo o targetEntityId)
  const incompleteBase: Omit<ConversationalExecutionProposal, "proposalDigest"> = {
    proposalId: "prop-inc",
    intent: "CREATE_GOAL",
    domain: "goal",
    createdAt: BASE_NOW,
    expiresAt: "2026-12-08T10:15:00.000Z",
    expectedSnapshotRevision: revBefore,
    slots: {},
  };
  const incompleteProp: ConversationalExecutionProposal = {
    ...incompleteBase,
    proposalDigest: computeProposalDigest(incompleteBase),
  };
  const resIncomplete = engine.execute({
    proposal: incompleteProp,
    authorization: makeAuthProof(incompleteProp),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resIncomplete.status, "invalid_proposal");
  assert.equal(repo.loadSnapshot().revision, revBefore);

  // 2. Proposta scaduta -> stale_proposal
  const expiredProp = makeProposalFromPhrase({
    proposalId: "prop-exp",
    phrase: "Crea un nuovo obiettivo: Camminare 30 minuti",
    repo,
    nowIso: BASE_NOW,
    ttlMs: 1000,
  });
  const resExpired = engine.execute({
    proposal: expiredProp,
    authorization: makeAuthProof(expiredProp),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resExpired.status, "stale_proposal");

  // 3. Entità ambigua -> ambiguous (nessuna modifica)
  const ambProp = makeProposalFromPhrase({
    proposalId: "prop-amb",
    phrase: "Segna come completato l'obiettivo Meditare",
    repo,
  });
  const resAmb = engine.execute({
    proposal: ambProp,
    authorization: makeAuthProof(ambProp),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resAmb.status, "ambiguous");
  assert.equal(repo.loadSnapshot().revision, revBefore);

  // 4a. Proposta con entity ID non verificato -> invalid_proposal
  const unverifiedEntityProp = makeProposalFromPhrase({
    proposalId: "prop-unverified-entity",
    phrase: "Elimina l'obiettivo 'Viaggio su Marte'",
    repo,
  });
  const resUnverifiedEntity = engine.execute({
    proposal: unverifiedEntityProp,
    authorization: makeAuthProof(unverifiedEntityProp),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resUnverifiedEntity.status, "invalid_proposal");

  // 4b. Entità inesistente nei dati correnti (eliminata o non presente al momento dell'esecuzione) -> not_found
  const missingEntityBase: Omit<ConversationalExecutionProposal, "proposalDigest"> = {
    proposalId: "prop-nf-entity",
    intent: "DELETE_GOAL",
    domain: "goal",
    createdAt: BASE_NOW,
    expiresAt: "2026-12-08T10:15:00.000Z",
    expectedSnapshotRevision: revBefore,
    targetEntityId: "goal-inesistente-xyz",
    slots: { resolvedTargetId: "goal-inesistente-xyz" },
  };
  const notFoundProp: ConversationalExecutionProposal = {
    ...missingEntityBase,
    proposalDigest: computeProposalDigest(missingEntityBase),
  };
  const resNotFound = engine.execute({
    proposal: notFoundProp,
    authorization: makeAuthProof(notFoundProp),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resNotFound.status, "not_found");

  // 5. Proposta non più aggiornata (stato modificato dopo la preparazione della proposta) -> stale_proposal
  const editG1 = makeProposalFromPhrase({
    proposalId: "prop-stale-g1",
    phrase: "Rinomina l'obiettivo 'Meditare la mattina' in 'Respirazione guidata'",
    repo,
  });
  // Simuliamo una scrittura concorrente esterna prima della conferma
  const updatedExternal = { ...g1, title: "Meditare subito", updatedAt: "2026-12-08T10:00:30.000Z" };
  repo.saveGrowthGoals([updatedExternal, g2]);
  const revAfterExternal = repo.loadSnapshot().revision;

  const resStale = engine.execute({
    proposal: editG1,
    authorization: makeAuthProof(editG1),
    repository: repo,
    nowIso: LATER_NOW,
  });
  assert.equal(resStale.status, "stale_proposal");
  assert.equal(repo.loadSnapshot().revision, revAfterExternal);
  assert.equal(repo.getGrowthGoals()[0].title, "Meditare subito");
});

test("V2.2 - Recupero dati non completato, errore di persistenza, errore verifica post-scrittura e prevenzione duplicati", () => {
  const engine = new ConversationalExecutionEngine();

  // A. Recupero boot IndexedDB non ancora completato -> recovery_not_ready, nessuna scrittura
  const unverifiedMirror: IndexedDbMirrorPort = {
    getDbName: () => "test-db",
    getLastResult: () => null,
    isSupported: () => true,
    get: async () => ({
      ok: true,
      operation: "get",
      key: "aura_operational_data_v1",
      status: "not_found",
      found: false,
      value: null,
    }),
    put: async () => ({
      ok: true,
      operation: "put",
      key: "aura_operational_data_v1",
      status: "succeeded",
    }),
    delete: async () => ({
      ok: true,
      operation: "delete",
      key: "aura_operational_data_v1",
      status: "succeeded",
    }),
  };
  const adapterPending = new MemoryStorageAdapter();
  const repoUnverified = new DataRepository(adapterPending, { idbMirror: unverifiedMirror });
  const propPending = makeProposalFromPhrase({
    proposalId: "prop-pending-recovery",
    phrase: "Crea un nuovo obiettivo: Scrivere il diario",
    repo: repoUnverified,
  });
  const resRecoveryNotReady = engine.execute({
    proposal: propPending,
    authorization: makeAuthProof(propPending),
    repository: repoUnverified,
    nowIso: LATER_NOW,
  });
  assert.equal(resRecoveryNotReady.ok, false);
  assert.equal(resRecoveryNotReady.status, "recovery_not_ready");
  assert.equal(adapterPending.keys().length, 0);

  // Flag esplicito bootRecoveryCompleted: false su repo locale
  const { repo: localRepo, adapter: localAdapter } = createIsolatedRepository();
  const propFlagBlocked = makeProposalFromPhrase({
    proposalId: "prop-flag-recovery",
    phrase: "Crea un nuovo obiettivo: Bere acqua",
    repo: localRepo,
  });
  const resFlagBlocked = engine.execute({
    proposal: propFlagBlocked,
    authorization: makeAuthProof(propFlagBlocked),
    repository: localRepo,
    bootRecoveryCompleted: false,
    nowIso: LATER_NOW,
  });
  assert.equal(resFlagBlocked.status, "recovery_not_ready");
  assert.equal(localAdapter.keys().length, 0);

  // B. Errore di persistenza -> persistence_failed (nessun falso successo)
  const { repo: cleanRepo } = createIsolatedRepository();
  const initialSnap = cleanRepo.loadSnapshot();
  const propFailWrite = makeProposalFromPhrase({
    proposalId: "prop-fail-write",
    phrase: "Crea un nuovo obiettivo: Fare stretching",
    repo: cleanRepo,
  });
  const failingWriteRepo: OperationalRepositoryPort = {
    getStorageStatus: () => ({
      available: true,
      adapterName: "MockFailingAdapter",
      indexedDbSupported: false,
      schemaVersion: 2,
    }),
    getBootProtectionGateReport: () => buildSafeGateReport(),
    loadSnapshot: () => initialSnap,
    getPlans: () => initialSnap.plans,
    savePlans: () => initialSnap,
    getGrowthGoals: () => initialSnap.growthGoals,
    saveGrowthGoals: () => initialSnap,
    getLastWriteResult: () => ({
      ok: false,
      status: "failed",
      errorCode: "QUOTA_EXCEEDED",
      message: "Spazio di archiviazione esaurito.",
    }),
  };
  const resWriteFail = engine.execute({
    proposal: propFailWrite,
    authorization: makeAuthProof(propFailWrite),
    repository: failingWriteRepo,
    nowIso: LATER_NOW,
  });
  assert.equal(resWriteFail.ok, false);
  assert.equal(resWriteFail.status, "persistence_failed");
  assert.equal(resWriteFail.verifiedPostWrite, false);

  // C. Errore di verifica post-scrittura -> verification_failed (lastWrite ok ma rilettura incoerente/duplicata)
  let savedSnapshotWithSilentDrop = initialSnap;
  const propSilentDrop = makeProposalFromPhrase({
    proposalId: "prop-silent-drop",
    phrase: "Crea un nuovo obiettivo: Camminata serale",
    repo: cleanRepo,
  });
  const silentDropRepo: OperationalRepositoryPort = {
    getStorageStatus: () => ({
      available: true,
      adapterName: "MockSilentDropAdapter",
      indexedDbSupported: false,
      schemaVersion: 2,
    }),
    getBootProtectionGateReport: () => buildSafeGateReport(),
    loadSnapshot: () => savedSnapshotWithSilentDrop,
    getPlans: () => savedSnapshotWithSilentDrop.plans,
    savePlans: () => savedSnapshotWithSilentDrop,
    getGrowthGoals: () => savedSnapshotWithSilentDrop.growthGoals,
    saveGrowthGoals: (_goals) => {
      // Simula aumento revisione senza salvare realmente il record richiesto
      savedSnapshotWithSilentDrop = {
        ...savedSnapshotWithSilentDrop,
        revision: savedSnapshotWithSilentDrop.revision + 1,
        growthGoals: [],
      };
      return savedSnapshotWithSilentDrop;
    },
    getLastWriteResult: () => ({ ok: true, status: "succeeded" }),
  };
  const resVerifyFail = engine.execute({
    proposal: propSilentDrop,
    authorization: makeAuthProof(propSilentDrop),
    repository: silentDropRepo,
    nowIso: LATER_NOW,
  });
  assert.equal(resVerifyFail.ok, false);
  assert.equal(resVerifyFail.status, "verification_failed");
  assert.equal(resVerifyFail.verifiedPostWrite, false);

  // D. Prevenzione dei duplicati su obiettivi e piani già esistenti
  const { repo: dupRepo } = createIsolatedRepository();
  const existingGoal = createGrowthGoal({ title: "Leggere 15 minuti" }, BASE_NOW)!;
  const existingPlan = createPlan(
    { declaredGoal: "Corsa leggera", horizon: "weekly", consentEnabled: false },
    BASE_NOW
  );
  dupRepo.saveGrowthGoals([existingGoal]);
  dupRepo.savePlans([existingPlan]);

  const dupGoalProp = makeProposalFromPhrase({
    proposalId: "prop-dup-goal",
    phrase: "Crea un nuovo obiettivo: Leggere 15 minuti",
    repo: dupRepo,
  });
  const resDupGoal = engine.execute({
    proposal: dupGoalProp,
    authorization: makeAuthProof(dupGoalProp),
    repository: dupRepo,
    nowIso: LATER_NOW,
  });
  assert.equal(resDupGoal.ok, false);
  assert.equal(resDupGoal.status, "rejected");
  assert.equal(dupRepo.getGrowthGoals().length, 1);

  const dupPlanProp = makeProposalFromPhrase({
    proposalId: "prop-dup-plan",
    phrase: "Crea un piano: Corsa leggera",
    repo: dupRepo,
  });
  const resDupPlan = engine.execute({
    proposal: dupPlanProp,
    authorization: makeAuthProof(dupPlanProp),
    repository: dupRepo,
    nowIso: LATER_NOW,
  });
  assert.equal(resDupPlan.ok, false);
  assert.equal(resDupPlan.status, "rejected");
  assert.equal(dupRepo.getPlans().length, 1);
});

test("V2.2 - Memoria AI disattivata di default (C1/C2/C3): operazioni locali consentite senza scrivere memoria AI", () => {
  const adapter = new MemoryStorageAdapter();
  const consentService = new ConsentLifecycleService({ storage: adapter });
  // Verifica prerequisito: consenso AI disattivato per impostazione predefinita
  assert.equal(consentService.getSnapshot().consentState.aiMemoryConsent, false);

  const repo = new DataRepository(adapter, { disableIndexedDb: true });
  const engine = new ConversationalExecutionEngine();

  const pGoal = makeProposalFromPhrase({
    proposalId: "prop-c-goal",
    phrase: "Crea un nuovo obiettivo: Respirazione consapevole",
    repo,
  });
  const resGoal = engine.execute({
    proposal: pGoal,
    authorization: makeAuthProof(pGoal),
    repository: repo,
    aiMemoryConsentEnabled: consentService.getSnapshot().consentState.aiMemoryConsent,
    nowIso: LATER_NOW,
  });
  assert.equal(resGoal.ok, true);
  assert.equal(resGoal.status, "success");
  assert.equal(resGoal.aiMemorySynced, false);

  const pPlan = makeProposalFromPhrase({
    proposalId: "prop-c-plan",
    phrase: "Crea un piano settimanale per respirazione quotidiana con 15 minuti al giorno",
    repo,
  });
  const resPlan = engine.execute({
    proposal: pPlan,
    authorization: makeAuthProof(pPlan),
    repository: repo,
    aiMemoryConsentEnabled: consentService.getSnapshot().consentState.aiMemoryConsent,
    nowIso: LATER_NOW,
  });
  assert.equal(resPlan.ok, true);
  assert.equal(resPlan.status, "success");
  assert.equal(resPlan.aiMemorySynced, false);
  assert.equal(resPlan.entity?.kind, "plan");
  if (resPlan.entity?.kind === "plan") {
    assert.equal(resPlan.entity.plan.sessionOnly, true);
  }

  // Consenso AI resta disattivato e nessuna chiave della memoria a lungo termine è stata toccata
  assert.equal(consentService.getSnapshot().consentState.aiMemoryConsent, false);
  for (const memoryKey of Object.values(MEMORY_STORAGE_KEYS)) {
    assert.equal(adapter.getItem(memoryKey), null);
  }
});
