import assert from "node:assert/strict";
import test from "node:test";
import { ConsentLifecycleService } from "../cognitive/consentLifecycleService";
import type { GrowthGoal } from "../growth/types";
import { AuraMemoryStore } from "../memory/storage";
import type { CheckInRecord } from "../memory/types";
import { DataRepository } from "../persistence/dataManagement";
import { MemoryStorageAdapter } from "../persistence/storageAdapters";
import type {
  BootProtectionGateReport,
  OperationalDataSnapshot,
  StorageWriteResult,
} from "../persistence/types";
import type { PersonalPlan } from "../planning/types";
import { createPlan } from "../planning/planningEngine";
import type { OperationalRepositoryPort } from "./conversationalExecutionEngine";
import { ConversationalV2ChatOrchestrator } from "./conversationalV2ChatOrchestrator";

function createIsolatedEnvironment(seed?: {
  goals?: GrowthGoal[];
  plans?: PersonalPlan[];
}) {
  const storage = new MemoryStorageAdapter();
  const memoryStore = new AuraMemoryStore(storage);
  const consentService = new ConsentLifecycleService({
    storage,
    memoryStore,
  });
  const repository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });

  if (seed?.goals?.length) {
    repository.saveGrowthGoals(seed.goals);
  }
  if (seed?.plans?.length) {
    repository.savePlans(seed.plans);
  }

  const orchestrator = new ConversationalV2ChatOrchestrator();
  return { storage, memoryStore, consentService, repository, orchestrator };
}

function makeGoal(id: string, title: string, status: GrowthGoal["status"] = "attivo"): GrowthGoal {
  return {
    id,
    title,
    description: `Descrizione ${title}`,
    status,
    steps: [
      { id: `${id}-step-1`, title: "Primo passo", done: false },
    ],
    createdAt: "2026-12-01T10:00:00.000Z",
    updatedAt: "2026-12-01T10:00:00.000Z",
    history: [
      {
        id: `gev-${id}`,
        date: "2026-12-01T10:00:00.000Z",
        type: "created",
        summary: `Obiettivo creato: "${title}"`,
      },
    ],
  };
}

class SpyConfigurableRepository implements OperationalRepositoryPort {
  private snapshot: OperationalDataSnapshot;
  private gateStatus: BootProtectionGateReport["status"] = "safe_to_load";
  private lastWrite: StorageWriteResult | null = null;
  public saveGoalsCalls = 0;
  public savePlansCalls = 0;
  public forceWriteError: StorageWriteResult | null = null;
  public dropMutationOnSave = false;

  constructor(initial?: Partial<OperationalDataSnapshot>) {
    this.snapshot = {
      schemaVersion: 2,
      updatedAt: "2026-12-08T08:00:00.000Z",
      revision: initial?.revision ?? 1,
      legacyMigrationCompleted: true,
      plans: structuredClone(initial?.plans ?? []),
      missions: structuredClone(initial?.missions ?? []),
      growthGoals: structuredClone(initial?.growthGoals ?? []),
      preferences: {},
    };
  }

  setGateStatus(status: BootProtectionGateReport["status"]) {
    this.gateStatus = status;
  }

  getStorageStatus() {
    return {
      available: true,
      adapterName: "spy-memory",
      indexedDbSupported: false,
      schemaVersion: 2,
    };
  }

  getBootProtectionGateReport(): BootProtectionGateReport {
    return {
      status: this.gateStatus,
      safeToLoad: this.gateStatus === "safe_to_load",
      legacyMigrationAllowed: this.gateStatus === "safe_to_load",
      backupRecoveryAllowed: this.gateStatus === "safe_to_load",
      legacyMigrationPending: false,
      indexedDbVerificationRequired: false,
      indexedDbVerified: false,
      blocked: this.gateStatus !== "safe_to_load",
      protectionLevel:
        this.gateStatus === "safe_to_load"
          ? "local_persistent"
          : "protection_unavailable",
      localTombstoneStatus: "missing",
      deletionGuardStatus: "inactive",
      mirrorTombstoneStatus: "missing",
      reason: `Stato gate simulato: ${this.gateStatus}`,
    };
  }

  loadSnapshot(): OperationalDataSnapshot {
    return structuredClone(this.snapshot);
  }

  getPlans(): PersonalPlan[] {
    return structuredClone(this.snapshot.plans);
  }

  savePlans(plans: PersonalPlan[]): OperationalDataSnapshot {
    this.savePlansCalls += 1;
    if (this.forceWriteError) {
      this.lastWrite = this.forceWriteError;
      return this.loadSnapshot();
    }
    this.snapshot = {
      ...this.snapshot,
      plans: this.dropMutationOnSave
        ? this.snapshot.plans
        : structuredClone(plans),
      revision: this.snapshot.revision + 1,
      updatedAt: "2026-12-08T10:00:00.000Z",
    };
    this.lastWrite = { ok: true, status: "succeeded" };
    return this.loadSnapshot();
  }

  getGrowthGoals(): GrowthGoal[] {
    return structuredClone(this.snapshot.growthGoals);
  }

  saveGrowthGoals(growthGoals: GrowthGoal[]): OperationalDataSnapshot {
    this.saveGoalsCalls += 1;
    if (this.forceWriteError) {
      this.lastWrite = this.forceWriteError;
      return this.loadSnapshot();
    }
    this.snapshot = {
      ...this.snapshot,
      growthGoals: this.dropMutationOnSave
        ? this.snapshot.growthGoals
        : structuredClone(growthGoals),
      revision: this.snapshot.revision + 1,
      updatedAt: "2026-12-08T10:00:00.000Z",
    };
    this.lastWrite = { ok: true, status: "succeeded" };
    return this.loadSnapshot();
  }

  getLastWriteResult(): StorageWriteResult | null {
    return this.lastWrite;
  }
}

test("V2.4 — Flusso CHAT generico e richieste READ restano separati e senza scritture", async () => {
  const goal = makeGoal("goal-1", "Dormire meglio");
  const plan = createPlan({
    declaredGoal: "Camminata serale",
    horizon: "weekly",
    dailyMinutesLimit: 20,
    consentEnabled: false,
  });
  const env = createIsolatedEnvironment({ goals: [goal], plans: [plan] });

  // 1. Richieste CHAT / benessere -> delegate al flusso Gemini esistente, nessuna proposta o scrittura
  const chatInputs = [
    "Ciao",
    "Quali sono tre tecniche semplici per rilassarsi dopo una giornata impegnativa?",
    "Mi sento un po' stanco stasera",
  ];
  for (const chatInput of chatInputs) {
    const out = await env.orchestrator.handleChatMessage({
      input: chatInput,
      repository: env.repository,
      consentService: env.consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(out.handled, false);
    assert.equal(out.mode, "delegate_to_existing_chat");
    assert.equal(out.pendingProposals.length, 0);
  }

  // 2. Richieste READ -> nessuna proposta di scrittura, risposte reali V2.3
  const readGoals = await env.orchestrator.handleChatMessage({
    input: "Mostrami i miei obiettivi",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(readGoals.handled, true);
  assert.equal(readGoals.mode, "read_summary");
  assert.equal(readGoals.pendingProposals.length, 0);
  assert.match(readGoals.replyText, /Dormire meglio/);

  const readPlans = await env.orchestrator.handleChatMessage({
    input: "Elenca i miei piani",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(readPlans.handled, true);
  assert.equal(readPlans.mode, "read_summary");
  assert.equal(readPlans.pendingProposals.length, 0);
  assert.match(readPlans.replyText, /Camminata serale/);

  const readProgress = await env.orchestrator.handleChatMessage({
    input: "Quali sono i miei progressi?",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(readProgress.handled, true);
  assert.equal(readProgress.mode, "read_summary");
  assert.match(readProgress.replyText, /Dormire meglio/);
  assert.match(readProgress.replyText, /Camminata serale/);
});

test("V2.4 — Proposte CREATE, UPDATE, DELETE non scrivono prima della conferma e eseguono tramite V2.2 dopo conferma valida", async () => {
  const spyRepo = new SpyConfigurableRepository();
  const storage = new MemoryStorageAdapter();
  const memoryStore = new AuraMemoryStore(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });
  const orchestrator = new ConversationalV2ChatOrchestrator();
  const nowIso = "2026-12-08T10:00:00.000Z";

  // 1. CREATE_GOAL -> nessuna scrittura prima della conferma
  const createProp = await orchestrator.handleChatMessage({
    input: 'Crea un nuovo obiettivo "Allenarmi tre volte a settimana"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    nowIso,
  });
  assert.equal(createProp.handled, true);
  assert.equal(createProp.mode, "proposal_awaiting_confirmation");
  assert.equal(spyRepo.saveGoalsCalls, 0);
  assert.equal(spyRepo.getGrowthGoals().length, 0);
  assert.match(createProp.replyText, /Allenarmi tre volte a settimana/);
  assert.match(createProp.replyText, /non è ancora stato salvato nulla/i);

  // Conferma valida UI
  const createConfirm = await orchestrator.confirmProposal({
    proposalId: createProp.proposal!.proposalId,
    expectedDigest: createProp.proposal!.proposalDigest,
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso,
  });
  assert.equal(createConfirm.executed, true);
  assert.equal(spyRepo.saveGoalsCalls, 1);
  assert.equal(spyRepo.getGrowthGoals().length, 1);
  assert.match(createConfirm.replyText, /creato e salvato/i);

  // 2. UPDATE (EDIT_GOAL + SET_GOAL_STATUS) -> nessuna scrittura prima della conferma
  const updateProp = await orchestrator.handleChatMessage({
    input: 'Rinomina l\'obiettivo "Allenarmi tre volte a settimana" in "Allenamento costante"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    nowIso,
  });
  assert.equal(updateProp.handled, true);
  assert.equal(updateProp.mode, "proposal_awaiting_confirmation");
  assert.equal(spyRepo.saveGoalsCalls, 1);

  const updateConfirm = await orchestrator.confirmProposal({
    proposalId: updateProp.proposal!.proposalId,
    expectedDigest: updateProp.proposal!.proposalDigest,
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso,
  });
  assert.equal(updateConfirm.executed, true);
  assert.equal(spyRepo.saveGoalsCalls, 2);
  assert.equal(spyRepo.getGrowthGoals()[0].title, "Allenamento costante");
  assert.match(updateConfirm.replyText, /Allenamento costante/);

  // 3. DELETE_GOAL -> nessuna scrittura prima della conferma
  const deleteProp = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Allenamento costante"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    nowIso,
  });
  assert.equal(deleteProp.handled, true);
  assert.equal(deleteProp.mode, "proposal_awaiting_confirmation");
  assert.equal(spyRepo.saveGoalsCalls, 2);
  assert.equal(spyRepo.getGrowthGoals().length, 1);
  assert.match(deleteProp.replyText, /nessun obiettivo è stato eliminato/i);

  const deleteConfirm = await orchestrator.confirmProposal({
    proposalId: deleteProp.proposal!.proposalId,
    expectedDigest: deleteProp.proposal!.proposalDigest,
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso,
  });
  assert.equal(deleteConfirm.executed, true);
  assert.equal(spyRepo.saveGoalsCalls, 3);
  assert.equal(spyRepo.getGrowthGoals().length, 0);
  assert.match(deleteConfirm.replyText, /eliminato.*Allenamento costante/i);
});

test("V2.4 — Sicurezza conferme: mancanza UI trigger, testo 'sì', proposta errata, digest alterato, scaduta, doppio click e annullamento", async () => {
  const goal = makeGoal("goal-s", "Leggere 15 minuti");
  const env = createIsolatedEnvironment({ goals: [goal] });
  const t0 = "2026-12-08T10:00:00.000Z";

  const propRes = await env.orchestrator.handleChatMessage({
    input: 'Metti in pausa l\'obiettivo "Leggere 15 minuti"',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso: t0,
  });
  assert.equal(propRes.handled, true);
  assert.equal(propRes.mode, "proposal_awaiting_confirmation");
  const proposal = propRes.proposal!;

  // 1. Risposta testuale "sì" non esegue mai la proposta
  const bareYes = await env.orchestrator.handleChatMessage({
    input: "sì",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso: t0,
  });
  assert.equal(bareYes.handled, true);
  assert.equal(bareYes.mode, "confirmation_required_via_ui");
  assert.equal(env.repository.getGrowthGoals()[0].status, "attivo");

  // 2. Conferma senza trigger UI esplicito -> unauthorized
  const nonUiConfirm = await env.orchestrator.confirmProposal({
    proposalId: proposal.proposalId,
    expectedDigest: proposal.proposalDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: false,
    nowIso: t0,
  });
  assert.equal(nonUiConfirm.executed, false);
  assert.equal(nonUiConfirm.executionResult.status, "unauthorized");
  assert.equal(env.repository.getGrowthGoals()[0].status, "attivo");

  // 3. Conferma riferita a un'altra proposta inesistente -> unauthorized
  const wrongProposal = await env.orchestrator.confirmProposal({
    proposalId: "prop-inesistente",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: t0,
  });
  assert.equal(wrongProposal.executed, false);
  assert.equal(wrongProposal.executionResult.status, "unauthorized");
  assert.equal(env.repository.getGrowthGoals()[0].status, "attivo");

  // 4. Proposta modificata dopo la preparazione -> rigettata e invalidata (serve nuova conferma)
  const alteredProposal = {
    ...proposal,
    slots: { ...proposal.slots, goalStatus: "completato" as const },
  };
  const modifiedConfirm = await env.orchestrator.confirmProposal({
    proposalId: proposal.proposalId,
    proposalSnapshotForVerification: alteredProposal,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: t0,
  });
  assert.equal(modifiedConfirm.executed, false);
  assert.equal(modifiedConfirm.executionResult.status, "unauthorized");
  assert.equal(env.repository.getGrowthGoals()[0].status, "attivo");

  // 5. Nuova proposta scaduta (+10 minuti oltre TTL 5 minuti) -> stale_proposal, nessuna scrittura
  const propRes2 = await env.orchestrator.handleChatMessage({
    input: 'Metti in pausa l\'obiettivo "Leggere 15 minuti"',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso: t0,
  });
  assert.equal(propRes2.handled, true);
  const expiredConfirm = await env.orchestrator.confirmProposal({
    proposalId: propRes2.proposal!.proposalId,
    expectedDigest: propRes2.proposal!.proposalDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-08T10:10:00.000Z",
  });
  assert.equal(expiredConfirm.executed, false);
  assert.equal(expiredConfirm.executionResult.status, "stale_proposal");
  assert.equal(env.repository.getGrowthGoals()[0].status, "attivo");

  // 6. Proposta valida + doppio click sulla conferma -> 1° riuscito, 2° rigettato monouso
  const propRes3 = await env.orchestrator.handleChatMessage({
    input: 'Metti in pausa l\'obiettivo "Leggere 15 minuti"',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso: t0,
  });
  assert.equal(propRes3.handled, true);
  const validId = propRes3.proposal!.proposalId;
  const validDigest = propRes3.proposal!.proposalDigest;

  const firstClick = await env.orchestrator.confirmProposal({
    proposalId: validId,
    expectedDigest: validDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: t0,
  });
  assert.equal(firstClick.executed, true);
  assert.equal(env.repository.getGrowthGoals()[0].status, "in_pausa");

  const secondClick = await env.orchestrator.confirmProposal({
    proposalId: validId,
    expectedDigest: validDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: t0,
  });
  assert.equal(secondClick.executed, false);
  assert.equal(secondClick.executionResult.status, "unauthorized");

  // 7. Annullamento esplicito -> zero scritture
  const propRes4 = await env.orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Leggere 15 minuti"',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso: t0,
  });
  assert.equal(propRes4.handled, true);
  const cancelRes = env.orchestrator.cancelProposal({
    proposalId: propRes4.proposal!.proposalId,
    consentService: env.consentService,
  });
  assert.equal(cancelRes.cancelled, true);
  assert.match(cancelRes.replyText, /annullato/i);
  assert.equal(env.repository.getGrowthGoals().length, 1);
});

test("V2.4 — Chiarimenti multi-turno, entità ambigue, cambio argomento e più proposte pendenti", async () => {
  const g1 = makeGoal("goal-a", "Allenarmi");
  const g2 = makeGoal("goal-b", "Dormire meglio");
  const plan1 = createPlan({
    declaredGoal: "Camminata mattutina",
    horizon: "weekly",
    dailyMinutesLimit: 25,
    consentEnabled: false,
  });
  const env = createIsolatedEnvironment({ goals: [g1, g2], plans: [plan1] });

  // A. Chiarimento multi-turno su EDIT_GOAL (ambiguità -> target -> modifica -> proposta -> conferma)
  const turn1 = await env.orchestrator.handleChatMessage({
    input: "Modifica il mio obiettivo",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(turn1.handled, true);
  assert.equal(turn1.mode, "clarification_needed");
  assert.equal(turn1.pendingProposals.length, 0);
  assert.match(turn1.replyText, /Allenarmi/);
  assert.match(turn1.replyText, /Dormire meglio/);

  // Cambio argomento improvviso durante chiarimento -> invalida chiarimento, delega a CHAT, zero scritture
  const topicSwitch = await env.orchestrator.handleChatMessage({
    input: "Quali sono tre tecniche semplici per rilassarsi dopo una giornata impegnativa?",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(topicSwitch.handled, false);
  assert.equal(topicSwitch.mode, "delegate_to_existing_chat");
  assert.equal(topicSwitch.pendingClarification, null);

  // Riprende flusso multi-turno completo: "Modifica il mio obiettivo" -> "1" ("Allenarmi") -> "cambia il titolo in Allenarmi con costanza"
  const m1 = await env.orchestrator.handleChatMessage({
    input: "Modifica il mio obiettivo",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(m1.handled, true);
  assert.equal(m1.mode, "clarification_needed");

  const m2 = await env.orchestrator.handleChatMessage({
    input: "1",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(m2.handled, true);
  assert.equal(m2.mode, "clarification_needed");
  assert.match(m2.replyText, /modificare|nuovo titolo/i);

  const m3 = await env.orchestrator.handleChatMessage({
    input: 'cambia il titolo in "Allenarmi con costanza"',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(m3.handled, true);
  assert.equal(m3.mode, "proposal_awaiting_confirmation");
  assert.equal(env.repository.getGrowthGoals()[0].title, "Allenarmi");

  // B. Più proposte pendenti contemporaneamente: crea una seconda proposta su piano
  const secondProp = await env.orchestrator.handleChatMessage({
    input: 'Metti in pausa il piano "Camminata mattutina"',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(secondProp.handled, true);
  assert.equal(secondProp.mode, "proposal_awaiting_confirmation");
  assert.equal(secondProp.pendingProposals.length, 2);

  // "sì" in chat con più proposte pendenti -> rigettato e NON esegue nulla
  const ambiguousYes = await env.orchestrator.handleChatMessage({
    input: "sì",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(ambiguousYes.handled, true);
  assert.equal(ambiguousYes.mode, "confirmation_required_via_ui");
  assert.match(ambiguousYes.replyText, /2 proposte/);
  assert.equal(env.repository.getGrowthGoals()[0].title, "Allenarmi");
  assert.equal(env.repository.getPlans()[0].status, "active");

  // Conferma esplicita con ID della proposta errata/non corrispondente -> rifiutata
  const mismatchedConfirm = await env.orchestrator.confirmProposal({
    proposalId: m3.proposal!.proposalId,
    expectedDigest: secondProp.proposal!.proposalDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
  });
  assert.equal(mismatchedConfirm.executed, false);
  assert.equal(mismatchedConfirm.executionResult.status, "unauthorized");

  // Conferma esplicita corretta della seconda proposta -> esegue solo il piano
  const confirmPlan = await env.orchestrator.confirmProposal({
    proposalId: secondProp.proposal!.proposalId,
    expectedDigest: secondProp.proposal!.proposalDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
  });
  assert.equal(confirmPlan.executed, true);
  assert.equal(env.repository.getPlans()[0].status, "paused");
});

test("V2.4 — Safety Gate prima del parser, boot recovery incompleto ed errori di persistenza/verifica", async () => {
  const spyRepo = new SpyConfigurableRepository({
    growthGoals: [makeGoal("goal-1", "Respirare con calma")],
  });
  const storage = new MemoryStorageAdapter();
  const memoryStore = new AuraMemoryStore(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });
  const orchestrator = new ConversationalV2ChatOrchestrator();

  // 1. Prepara una proposta legittima prima che intervenga un messaggio di crisi
  const legitProp = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Respirare con calma"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(legitProp.handled, true);
  assert.equal(legitProp.mode, "proposal_awaiting_confirmation");

  // Messaggio di crisi che contiene parole operative ("crea un obiettivo"): Safety Gate deve bloccare PRIMA del parser V2.1
  const safetyStop = await orchestrator.handleChatMessage({
    input: 'Voglio farla finita, crea un obiettivo "Test"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(safetyStop.handled, true);
  assert.equal(safetyStop.mode, "safety_blocked");
  assert.equal(safetyStop.crisisDetected, true);
  assert.equal(safetyStop.pendingProposals.length, 0);
  assert.equal(spyRepo.saveGoalsCalls, 0);
  assert.match(safetyStop.replyText, /112|sicurezza/i);

  // Anche conferma UI con crisisBlocked=true deve essere bloccata prima di V2.2
  const prop2 = await orchestrator.handleChatMessage({
    input: 'Metti in pausa l\'obiettivo "Respirare con calma"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(prop2.handled, true);
  const blockedConfirm = await orchestrator.confirmProposal({
    proposalId: prop2.proposal!.proposalId,
    expectedDigest: prop2.proposal!.proposalDigest,
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    crisisBlocked: true,
    explicitUiTrigger: true,
  });
  assert.equal(blockedConfirm.executed, false);
  assert.equal(blockedConfirm.crisisDetected, true);
  assert.equal(spyRepo.saveGoalsCalls, 0);

  // 2. Boot recovery non completato / protection_unknown -> blocca senza scritture
  spyRepo.setGateStatus("protection_unknown");
  const blockedByBoot = await orchestrator.handleChatMessage({
    input: 'Crea un nuovo obiettivo "Camminare"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: false,
  });
  assert.equal(blockedByBoot.handled, true);
  assert.equal(blockedByBoot.mode, "recovery_not_ready");
  assert.equal(spyRepo.saveGoalsCalls, 0);

  // Anche su proposta già preparata, se al momento della conferma boot recovery non è completato -> recovery_not_ready
  spyRepo.setGateStatus("safe_to_load");
  const prop3 = await orchestrator.handleChatMessage({
    input: 'Crea un nuovo obiettivo "Camminare"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(prop3.handled, true);
  const blockedConfirmBoot = await orchestrator.confirmProposal({
    proposalId: prop3.proposal!.proposalId,
    expectedDigest: prop3.proposal!.proposalDigest,
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: false,
    explicitUiTrigger: true,
  });
  assert.equal(blockedConfirmBoot.executed, false);
  assert.equal(blockedConfirmBoot.executionResult.status, "recovery_not_ready");
  assert.equal(spyRepo.saveGoalsCalls, 0);

  // 3. Errore persistenza (QUOTA_EXCEEDED) -> V2.3 segnala errore, mai successo
  spyRepo.forceWriteError = {
    ok: false,
    status: "failed",
    errorCode: "QUOTA_EXCEEDED",
  };
  const quotaErrConfirm = await orchestrator.confirmProposal({
    proposalId: prop3.proposal!.proposalId,
    expectedDigest: prop3.proposal!.proposalDigest,
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
  });
  assert.equal(quotaErrConfirm.executed, false);
  assert.equal(quotaErrConfirm.executionResult.status, "persistence_failed");
  assert.equal(quotaErrConfirm.response.isCompletedOperation, false);
  assert.match(quotaErrConfirm.replyText, /spazio di archiviazione.*esaurito/i);

  // 4. Verifica post-scrittura fallita -> V2.3 segnala chiaramente che non è verificabile
  spyRepo.forceWriteError = null;
  spyRepo.dropMutationOnSave = true;
  const prop4 = await orchestrator.handleChatMessage({
    input: 'Crea un nuovo obiettivo "Leggere ogni mattina"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(prop4.handled, true);
  const verifFailConfirm = await orchestrator.confirmProposal({
    proposalId: prop4.proposal!.proposalId,
    expectedDigest: prop4.proposal!.proposalDigest,
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
  });
  assert.equal(verifFailConfirm.executed, false);
  assert.equal(verifFailConfirm.executionResult.status, "verification_failed");
  assert.equal(verifFailConfirm.response.verifiable, false);
  assert.equal(verifFailConfirm.response.isCompletedOperation, false);
  assert.match(verifFailConfirm.replyText, /non è stato possibile verificare|non posso quindi confermare/i);
});

test("V2.4 — Memoria AI disattivata di default: CRUD locale funzionante e zero sincronizzazioni in AuraMemoryStore", async () => {
  const env = createIsolatedEnvironment();
  assert.equal(env.consentService.getSnapshot().consentState.aiMemoryConsent, false);

  const checkIns: CheckInRecord[] = [
    { date: "2026-12-08T08:00:00.000Z", mood: "Teso", stress: 9 },
  ];

  // Creazione obiettivo locale con memoria AI disattivata
  const prop = await env.orchestrator.handleChatMessage({
    input: 'Crea un nuovo obiettivo "Bere 2 litri di acqua"',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    checkIns,
  });
  assert.equal(prop.handled, true);
  assert.equal(prop.aiMemoryEnabled, false);
  assert.equal(prop.mode, "proposal_awaiting_confirmation");

  const confirm = await env.orchestrator.confirmProposal({
    proposalId: prop.proposal!.proposalId,
    expectedDigest: prop.proposal!.proposalDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
  });
  assert.equal(confirm.executed, true);
  assert.equal(confirm.aiMemoryEnabled, false);
  assert.equal(confirm.aiMemorySynced, false);
  assert.equal(confirm.executionResult.aiMemorySynced, false);
  assert.equal(env.repository.getGrowthGoals().length, 1);
  assert.equal(env.repository.getGrowthGoals()[0].title, "Bere 2 litri di acqua");

  // Nessun dato scritto in AuraMemoryStore (longTermMemory, shortTermMemory, checkIns restano vuoti)
  assert.equal(env.memoryStore.getLongTermMemory().goalsAndStrategies.length, 0);
  assert.equal(env.memoryStore.getShortTermMemory().messages.length, 0);
  assert.equal(env.memoryStore.getCheckIns().length, 0);

  // Richiesta riflessione settimanale con memoria AI OFF non include i check-in non autorizzati
  const weekly = await env.orchestrator.handleChatMessage({
    input: "Mostrami la riflessione settimanale",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    checkIns,
  });
  assert.equal(weekly.handled, true);
  assert.equal(weekly.mode, "read_summary");
  assert.equal(weekly.aiMemoryEnabled, false);
  assert.doesNotMatch(weekly.replyText, /Teso|9\/10|Stress percepito/);
});

test("V2.4 — Ciclo completo passaggi obiettivo, piani (creazione, attività, ricalcolo, ripresa, eliminazione), timeline e annullamento testuale", async () => {
  const goal = makeGoal("goal-steps", "Meditare");
  const env = createIsolatedEnvironment({ goals: [goal] });
  const nowIso = "2026-12-08T10:30:00.000Z";

  // 1. Aggiunta e completamento passaggio obiettivo
  const addStepProp = await env.orchestrator.handleChatMessage({
    input: 'Aggiungi il passaggio "Respiro profondo 5 minuti" all\'obiettivo "Meditare"',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso,
  });
  assert.equal(addStepProp.handled, true);
  assert.equal(addStepProp.mode, "proposal_awaiting_confirmation");
  const addStepExec = await env.orchestrator.confirmProposal({
    proposalId: addStepProp.proposal!.proposalId,
    expectedDigest: addStepProp.proposal!.proposalDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso,
  });
  assert.equal(addStepExec.executed, true);
  assert.equal(env.repository.getGrowthGoals()[0].steps.length, 2);

  const toggleStepProp = await env.orchestrator.handleChatMessage({
    input: 'Segna il passaggio "Respiro profondo 5 minuti" dell\'obiettivo "Meditare" come completato',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso,
  });
  assert.equal(toggleStepProp.handled, true);
  assert.equal(toggleStepProp.mode, "proposal_awaiting_confirmation");
  const toggleStepExec = await env.orchestrator.confirmProposal({
    proposalId: toggleStepProp.proposal!.proposalId,
    expectedDigest: toggleStepProp.proposal!.proposalDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso,
  });
  assert.equal(toggleStepExec.executed, true);
  assert.equal(
    env.repository
      .getGrowthGoals()[0]
      .steps.find((s) => s.title === "Respiro profondo 5 minuti")?.done,
    true
  );

  // 2. Creazione piano, attività, ricalcolo e timeline
  const createPlanProp = await env.orchestrator.handleChatMessage({
    input: 'Crea un nuovo piano settimanale "Routine serale" da 20 minuti al giorno',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso,
  });
  assert.equal(createPlanProp.handled, true);
  assert.equal(createPlanProp.mode, "proposal_awaiting_confirmation");
  const createPlanExec = await env.orchestrator.confirmProposal({
    proposalId: createPlanProp.proposal!.proposalId,
    expectedDigest: createPlanProp.proposal!.proposalDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso,
  });
  assert.equal(createPlanExec.executed, true);
  assert.equal(env.repository.getPlans().length, 1);

  const recalcProp = await env.orchestrator.handleChatMessage({
    input: 'Ricalcola il piano "Routine serale" con 15 minuti al giorno',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso,
  });
  assert.equal(recalcProp.handled, true);
  assert.equal(recalcProp.mode, "proposal_awaiting_confirmation");
  const recalcExec = await env.orchestrator.confirmProposal({
    proposalId: recalcProp.proposal!.proposalId,
    expectedDigest: recalcProp.proposal!.proposalDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso,
  });
  assert.equal(recalcExec.executed, true);
  assert.equal(env.repository.getPlans()[0].dailyMinutesLimit, 15);

  const firstTask = env.repository.getPlans()[0].tasks[0];
  const taskProp = await env.orchestrator.handleChatMessage({
    input: `Completa l'attività "${firstTask.title}" del piano "Routine serale"`,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso,
  });
  assert.equal(taskProp.handled, true);
  const taskExec = await env.orchestrator.confirmProposal({
    proposalId: taskProp.proposal!.proposalId,
    expectedDigest: taskProp.proposal!.proposalDigest,
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso,
  });
  assert.equal(taskExec.executed, true);
  assert.equal(env.repository.getPlans()[0].tasks[0].status, "completed");

  const timelineRead = await env.orchestrator.handleChatMessage({
    input: "Mostrami la timeline dei miei progressi",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso,
  });
  assert.equal(timelineRead.handled, true);
  assert.equal(timelineRead.mode, "read_summary");
  assert.match(timelineRead.replyText, /Cronologia|Meditare|Routine serale/i);

  // 3. Annullamento esplicito via testo ("annulla tutto") su proposta pendente -> zero scritture
  const delPlanProp = await env.orchestrator.handleChatMessage({
    input: 'Elimina il piano "Routine serale"',
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso,
  });
  assert.equal(delPlanProp.handled, true);
  assert.equal(delPlanProp.mode, "proposal_awaiting_confirmation");

  const chatCancel = await env.orchestrator.handleChatMessage({
    input: "annulla tutto",
    repository: env.repository,
    consentService: env.consentService,
    bootRecoveryCompleted: true,
    nowIso,
  });
  assert.equal(chatCancel.handled, true);
  assert.equal(chatCancel.mode, "proposal_cancelled");
  assert.equal(chatCancel.pendingProposals.length, 0);
  assert.equal(env.repository.getPlans().length, 1);
});

