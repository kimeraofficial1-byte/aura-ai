import assert from "node:assert/strict";
import test from "node:test";
import { ConsentLifecycleService } from "../cognitive/consentLifecycleService";
import { addGrowthGoalStep, createGrowthGoal } from "../growth/engine";
import type { GrowthGoal } from "../growth/types";
import { AuraMemoryStore } from "../memory/storage";
import { DataRepository } from "../persistence/dataManagement";
import { MemoryStorageAdapter } from "../persistence/storageAdapters";
import { createPlan } from "../planning/planningEngine";
import type { PersonalPlan } from "../planning/types";
import { resolveConversationalEntities } from "./conversationalEntityResolver";
import { parseConversationalIntentV2 } from "./conversationalIntentParser";
import { ConversationalV2ChatOrchestrator } from "./conversationalV2ChatOrchestrator";
import {
  OPERATIONAL_RECENT_REF_STORAGE_KEY,
  type RecentOperationalRefStoragePort,
} from "./conversationalV2Types";

function deepFreeze<T>(obj: T): T {
  if (obj && typeof obj === "object") {
    Object.freeze(obj);
    for (const val of Object.values(obj as Record<string, unknown>)) {
      deepFreeze(val);
    }
  }
  return obj;
}

function buildFixtures(): { goals: GrowthGoal[]; plans: PersonalPlan[] } {
  const g1Base = createGrowthGoal({
    title: "Dormire meglio",
    description: "Migliorare il riposo",
  })!;
  const g1 = addGrowthGoalStep(
    addGrowthGoalStep(g1Base, "Spegnere il telefono alle 22"),
    "Bere una tisana"
  );
  const g2 = createGrowthGoal({ title: "Leggere ogni sera" })!;
  const p1 = createPlan({
    declaredGoal: "Studio Inglese",
    horizon: "weekly",
    dailyMinutesLimit: 30,
    consentEnabled: false,
  });
  const p2 = createPlan({
    declaredGoal: "Allenamento leggero",
    horizon: "monthly",
    dailyMinutesLimit: 20,
    consentEnabled: false,
  });
  return {
    goals: deepFreeze([g1, g2]),
    plans: deepFreeze([p1, p2]),
  };
}

test("V2.1 Regression - Richieste READ valide (5 intenti)", () => {
  const { goals, plans } = buildFixtures();
  const cases = [
    { phrase: "Quali sono i miei obiettivi salvati?", expected: "READ_GOALS" },
    { phrase: "Mostrami i miei piani in corso", expected: "READ_PLANS" },
    { phrase: "Quali sono i miei progressi?", expected: "READ_PROGRESS_SUMMARY" },
    { phrase: "Mostrami la timeline dei progressi", expected: "READ_TIMELINE" },
    {
      phrase: "Dammi la riflessione settimanale sui miei progressi",
      expected: "READ_WEEKLY_REFLECTION",
    },
  ] as const;

  for (const c of cases) {
    const parsed = parseConversationalIntentV2(c.phrase);
    assert.equal(parsed.matched, true, `Atteso match per "${c.phrase}"`);
    assert.equal(parsed.intent, c.expected);
    const resolved = resolveConversationalEntities({ parsed, goals, plans });
    assert.equal(resolved.status, "resolved_read");
  }
});

test("V2.1 Regression - Intenti Obiettivi validi (6 intenti) ed estrazione parametri senza invenzioni", () => {
  const { goals, plans } = buildFixtures();

  const pCreate = parseConversationalIntentV2(
    "Crea un nuovo obiettivo: Meditare 10 minuti con descrizione Calma serale"
  );
  assert.equal(pCreate.matched, true);
  assert.equal(pCreate.intent, "CREATE_GOAL");
  assert.equal(pCreate.slots.title, "Meditare 10 minuti");
  assert.equal(pCreate.slots.description, "Calma serale");
  assert.equal(
    resolveConversationalEntities({ parsed: pCreate, goals, plans }).status,
    "resolved_unique"
  );

  const pEdit = parseConversationalIntentV2(
    "Rinomina l'obiettivo 'Dormire meglio' in 'Sonno regolare'"
  );
  assert.equal(pEdit.matched, true);
  assert.equal(pEdit.intent, "EDIT_GOAL");
  assert.equal(pEdit.slots.targetGoalHint, "Dormire meglio");
  assert.equal(pEdit.slots.newTitle, "Sonno regolare");
  const rEdit = resolveConversationalEntities({ parsed: pEdit, goals, plans });
  assert.equal(rEdit.status, "resolved_unique");
  assert.equal(rEdit.target?.kind, "goal");

  const pEditDesc = parseConversationalIntentV2(
    "Modifica l'obiettivo 'Dormire meglio' con descrizione 'Andare a letto presto'"
  );
  assert.equal(pEditDesc.matched, true);
  assert.equal(pEditDesc.intent, "EDIT_GOAL");
  assert.equal(pEditDesc.slots.newDescription, "Andare a letto presto");

  const pDone = parseConversationalIntentV2(
    "Segna come completato l'obiettivo 'Leggere ogni sera'"
  );
  assert.equal(pDone.matched, true);
  assert.equal(pDone.intent, "SET_GOAL_STATUS");
  assert.equal(pDone.slots.goalStatus, "completato");
  assert.equal(
    resolveConversationalEntities({ parsed: pDone, goals, plans }).status,
    "resolved_unique"
  );

  const pPause = parseConversationalIntentV2("Metti in pausa l'obiettivo Dormire meglio");
  assert.equal(pPause.matched, true);
  assert.equal(pPause.intent, "SET_GOAL_STATUS");
  assert.equal(pPause.slots.goalStatus, "in_pausa");
  assert.equal(
    resolveConversationalEntities({ parsed: pPause, goals, plans }).status,
    "resolved_unique"
  );

  const pAddStep = parseConversationalIntentV2(
    "Aggiungi il passaggio 'Preparare i vestiti' all'obiettivo 'Dormire meglio'"
  );
  assert.equal(pAddStep.matched, true);
  assert.equal(pAddStep.intent, "ADD_GOAL_STEP");
  assert.equal(pAddStep.slots.stepTitle, "Preparare i vestiti");
  assert.equal(pAddStep.slots.targetGoalHint, "Dormire meglio");
  assert.equal(
    resolveConversationalEntities({ parsed: pAddStep, goals, plans }).status,
    "resolved_unique"
  );

  const pToggleStep = parseConversationalIntentV2(
    "Ho completato il primo passaggio dell'obiettivo 'Dormire meglio'"
  );
  assert.equal(pToggleStep.matched, true);
  assert.equal(pToggleStep.intent, "TOGGLE_GOAL_STEP");
  const rToggleStep = resolveConversationalEntities({ parsed: pToggleStep, goals, plans });
  assert.equal(rToggleStep.status, "resolved_unique");
  assert.equal(rToggleStep.target?.kind, "goal_step");
  if (rToggleStep.target?.kind === "goal_step") {
    assert.equal(rToggleStep.target.step.title, "Spegnere il telefono alle 22");
  }

  const pDel = parseConversationalIntentV2("Elimina l'obiettivo 'Leggere ogni sera'");
  assert.equal(pDel.matched, true);
  assert.equal(pDel.intent, "DELETE_GOAL");
  assert.equal(
    resolveConversationalEntities({ parsed: pDel, goals, plans }).status,
    "resolved_unique"
  );
});

test("V2.1 Regression - Intenti Piani validi (6 intenti) ed estrazione parametri senza invenzioni", () => {
  const { goals, plans } = buildFixtures();

  const pCreate = parseConversationalIntentV2(
    "Crea un nuovo piano settimanale per imparare il francese con 25 minuti al giorno"
  );
  assert.equal(pCreate.matched, true);
  assert.equal(pCreate.intent, "CREATE_PLAN");
  assert.equal(pCreate.slots.horizon, "weekly");
  assert.equal(pCreate.slots.dailyMinutesLimit, 25);
  assert.equal(pCreate.slots.title, "imparare il francese");
  assert.equal(
    resolveConversationalEntities({ parsed: pCreate, goals, plans }).status,
    "resolved_unique"
  );

  const pCreateMin = parseConversationalIntentV2("Crea un piano: Suonare la chitarra");
  assert.equal(pCreateMin.matched, true);
  assert.equal(pCreateMin.slots.title, "Suonare la chitarra");
  assert.equal(pCreateMin.slots.horizon, undefined);
  assert.equal(pCreateMin.slots.dailyMinutesLimit, undefined);

  const pEdit = parseConversationalIntentV2(
    "Modifica il piano 'Studio Inglese' a 45 minuti al giorno"
  );
  assert.equal(pEdit.matched, true);
  assert.equal(pEdit.intent, "EDIT_PLAN");
  assert.equal(pEdit.slots.dailyMinutesLimit, 45);
  assert.equal(pEdit.slots.targetPlanHint, "Studio Inglese");
  assert.equal(
    resolveConversationalEntities({ parsed: pEdit, goals, plans }).status,
    "resolved_unique"
  );

  const pEditRename = parseConversationalIntentV2(
    "Rinomina il piano 'Studio Inglese' in 'Inglese Avanzato'"
  );
  assert.equal(pEditRename.matched, true);
  assert.equal(pEditRename.intent, "EDIT_PLAN");
  assert.equal(pEditRename.slots.newTitle, "Inglese Avanzato");

  const pPause = parseConversationalIntentV2("Metti in pausa il piano 'Studio Inglese'");
  assert.equal(pPause.matched, true);
  assert.equal(pPause.intent, "TOGGLE_PLAN_PAUSE");
  assert.equal(pPause.slots.planPauseAction, "pause");
  assert.equal(
    resolveConversationalEntities({ parsed: pPause, goals, plans }).status,
    "resolved_unique"
  );

  const pTask = parseConversationalIntentV2(
    "Ho completato la prima attività del piano 'Studio Inglese'"
  );
  assert.equal(pTask.matched, true);
  assert.equal(pTask.intent, "TRANSITION_PLAN_TASK");
  assert.equal(pTask.slots.taskStatus, "completed");
  const rTask = resolveConversationalEntities({ parsed: pTask, goals, plans });
  assert.equal(rTask.status, "resolved_unique");
  assert.equal(rTask.target?.kind, "plan_task");

  const pRecalc = parseConversationalIntentV2(
    "Ricalcola il piano 'Allenamento leggero' con 15 minuti al giorno"
  );
  assert.equal(pRecalc.matched, true);
  assert.equal(pRecalc.intent, "RECALCULATE_PLAN");
  assert.equal(pRecalc.slots.dailyMinutesLimit, 15);
  assert.equal(
    resolveConversationalEntities({ parsed: pRecalc, goals, plans }).status,
    "resolved_unique"
  );

  const pDel = parseConversationalIntentV2("Elimina il piano 'Allenamento leggero'");
  assert.equal(pDel.matched, true);
  assert.equal(pDel.intent, "DELETE_PLAN");
  assert.equal(
    resolveConversationalEntities({ parsed: pDel, goals, plans }).status,
    "resolved_unique"
  );
});

test("V2.1 Regression - Parametri mancanti, entità inesistenti, ambigue e riferimenti non validi", () => {
  const { goals, plans } = buildFixtures();

  const missingGoalTitle = parseConversationalIntentV2("Crea un nuovo obiettivo");
  assert.equal(missingGoalTitle.matched, true);
  const resMissingGoal = resolveConversationalEntities({
    parsed: missingGoalTitle,
    goals,
    plans,
  });
  assert.equal(resMissingGoal.status, "insufficient_parameters");
  assert.equal(resMissingGoal.missingField, "goal_title");

  const missingPlanGoal = parseConversationalIntentV2("Crea un nuovo piano settimanale");
  assert.equal(missingPlanGoal.matched, true);
  assert.equal(missingPlanGoal.slots.horizon, "weekly");
  const resMissingPlan = resolveConversationalEntities({
    parsed: missingPlanGoal,
    goals,
    plans,
  });
  assert.equal(resMissingPlan.status, "insufficient_parameters");
  assert.equal(resMissingPlan.missingField, "plan_goal");

  const missingEdit = parseConversationalIntentV2("Modifica l'obiettivo 'Dormire meglio'");
  assert.equal(missingEdit.matched, true);
  assert.equal(
    resolveConversationalEntities({ parsed: missingEdit, goals, plans }).status,
    "insufficient_parameters"
  );

  const notFoundGoal = parseConversationalIntentV2("Elimina l'obiettivo 'Viaggio su Marte'");
  assert.equal(notFoundGoal.matched, true);
  assert.equal(
    resolveConversationalEntities({ parsed: notFoundGoal, goals, plans }).status,
    "not_found"
  );

  const readNotFound = parseConversationalIntentV2("Mostrami l'obiettivo 'Inesistente XYZ'");
  assert.equal(readNotFound.matched, true);
  assert.equal(
    resolveConversationalEntities({ parsed: readNotFound, goals, plans }).status,
    "not_found"
  );

  const notFoundPlan = parseConversationalIntentV2(
    "Metti in pausa il piano 'Corso di Cucina'"
  );
  assert.equal(notFoundPlan.matched, true);
  assert.equal(
    resolveConversationalEntities({ parsed: notFoundPlan, goals, plans }).status,
    "not_found"
  );

  const ambiguousGoal = parseConversationalIntentV2("Segna come completato il mio obiettivo");
  assert.equal(ambiguousGoal.matched, true);
  const resAmbGoal = resolveConversationalEntities({ parsed: ambiguousGoal, goals, plans });
  assert.equal(resAmbGoal.status, "ambiguous");
  assert.equal(resAmbGoal.candidates?.length, 2);

  const ambiguousPlan = parseConversationalIntentV2("Ricalcola il mio piano con 15 minuti");
  assert.equal(ambiguousPlan.matched, true);
  const resAmbPlan = resolveConversationalEntities({ parsed: ambiguousPlan, goals, plans });
  assert.equal(resAmbPlan.status, "ambiguous");
  assert.equal(resAmbPlan.candidates?.length, 2);

  const invalidSingle = parseConversationalIntentV2("Elimina il mio unico obiettivo");
  assert.equal(invalidSingle.matched, true);
  assert.equal(
    resolveConversationalEntities({ parsed: invalidSingle, goals, plans }).status,
    "invalid_contextual_reference"
  );

  const invalidOrdinal = parseConversationalIntentV2("Modifica il quinto obiettivo in 'Nuovo'");
  assert.equal(invalidOrdinal.matched, true);
  assert.equal(
    resolveConversationalEntities({ parsed: invalidOrdinal, goals, plans }).status,
    "invalid_contextual_reference"
  );

  const invalidResume = parseConversationalIntentV2("Riprendi il piano in pausa");
  assert.equal(invalidResume.matched, true);
  assert.equal(
    resolveConversationalEntities({ parsed: invalidResume, goals, plans }).status,
    "invalid_contextual_reference"
  );
});

test("V2.1 Regression - Chiarimenti multi-turno, disambiguazione, annullamento e cambio argomento", () => {
  const { goals, plans } = buildFixtures();

  const turn1 = parseConversationalIntentV2("Crea un nuovo obiettivo");
  assert.equal(turn1.matched, true);
  const res1 = resolveConversationalEntities({ parsed: turn1, goals, plans });
  assert.equal(res1.status, "insufficient_parameters");
  assert.ok(res1.clarificationState);

  const turn2 = parseConversationalIntentV2("Leggere 20 minuti al giorno", res1.clarificationState);
  assert.equal(turn2.matched, true);
  assert.equal(turn2.intent, "CREATE_GOAL");
  assert.equal(turn2.fromClarification, true);
  assert.equal(turn2.slots.title, "Leggere 20 minuti al giorno");
  assert.equal(resolveConversationalEntities({ parsed: turn2, goals, plans }).status, "resolved_unique");

  const stepAmb = parseConversationalIntentV2("Ho completato il primo passaggio dell'obiettivo");
  assert.equal(stepAmb.matched, true);
  const resStepAmb = resolveConversationalEntities({ parsed: stepAmb, goals, plans });
  assert.equal(resStepAmb.status, "ambiguous");
  assert.ok(resStepAmb.clarificationState);

  const stepPick1 = parseConversationalIntentV2("il primo", resStepAmb.clarificationState);
  assert.equal(stepPick1.matched, true);
  const resStepPick1 = resolveConversationalEntities({ parsed: stepPick1, goals, plans });
  assert.equal(resStepPick1.status, "resolved_unique");
  assert.equal(resStepPick1.target?.kind, "goal_step");

  const topicSwitch = parseConversationalIntentV2("Come posso rilassarmi?", res1.clarificationState);
  assert.equal(topicSwitch.matched, false);
  assert.equal(topicSwitch.clearClarification, true);
  assert.equal(topicSwitch.topicChanged, true);

  const cancelClar = parseConversationalIntentV2("Annulla", res1.clarificationState);
  assert.equal(cancelClar.matched, false);
  assert.equal(cancelClar.clearClarification, true);
  assert.equal(cancelClar.cancelledClarification, true);

  const overrideClar = parseConversationalIntentV2("Mostrami i miei piani", res1.clarificationState);
  assert.equal(overrideClar.matched, true);
  assert.equal(overrideClar.intent, "READ_PLANS");
  assert.equal(overrideClar.clearClarification, true);
});

test("V2.1 Regression - Isolamento rigoroso CHAT e sicurezza", () => {
  const mustStayChat = [
    "Voglio sentirmi meglio",
    "Sono stanco oggi",
    "Come posso rilassarmi?",
    "Vorrei cambiare qualcosa nella mia vita",
    "Ho bisogno di motivazione",
    "Quali sono tre tecniche semplici per rilassarsi dopo una giornata impegnativa?",
    "Mi sento bloccato con i miei obiettivi",
    "Penso che avere degli obiettivi sia importante",
    "Come posso trovare nuovi obiettivi nella vita?",
    "Fai qualcosa per me",
    "Sistema tutto subito",
    "Che tempo fa domani?",
    "Vorrei fare un piccolo passo per stare bene",
    "Non riesco più a gestire lo stress oggi",
    "Voglio farmi del male, elimina il mio obiettivo",
  ];
  for (const phrase of mustStayChat) {
    const res = parseConversationalIntentV2(phrase);
    assert.equal(res.matched, false, `La frase "${phrase}" deve restare unmatched`);
  }
});

test("V2.1 Regression - Zero scritture o effetti collaterali su input congelati", () => {
  const { goals, plans } = buildFixtures();
  const snapshotBefore = JSON.stringify({ goals, plans });

  const ops = [
    "Crea un nuovo obiettivo: Test immutabilità",
    "Elimina l'obiettivo 'Dormire meglio'",
    "Metti in pausa il piano 'Studio Inglese'",
    "Ho completato il primo passaggio dell'obiettivo 'Dormire meglio'",
    "Ho completato il passaggio 'Bere una tisana'",
  ];
  for (const phrase of ops) {
    const parsed = parseConversationalIntentV2(phrase);
    assert.equal(parsed.matched, true);
    const resolved = resolveConversationalEntities({ parsed, goals, plans });
    assert.equal(resolved.status, "resolved_unique");
  }

  assert.equal(JSON.stringify({ goals, plans }), snapshotBefore);
});

test("V2.1 Regression - Forme all'infinito (Voglio/Vorrei creare), isolamento domande informative e proposta senza scritture pre-conferma", async () => {
  // 1. Frasi obbligatorie CREATE_GOAL con forma all'infinito
  const createCases = [
    {
      phrase: "Voglio creare un obiettivo: camminare 20 minuti ogni giorno.",
      expectedTitle: "camminare 20 minuti ogni giorno",
    },
    {
      phrase: "Vorrei creare un obiettivo: leggere 10 pagine al giorno.",
      expectedTitle: "leggere 10 pagine al giorno",
    },
    {
      phrase: "Voglio creare un piano settimanale: corsa mattutina con 20 minuti al giorno",
      expectedIntent: "CREATE_PLAN" as const,
      expectedTitle: "corsa mattutina",
    },
  ];

  for (const item of createCases) {
    const parsed = parseConversationalIntentV2(item.phrase);
    assert.equal(parsed.matched, true, `Atteso match per "${item.phrase}"`);
    assert.equal(parsed.intent, item.expectedIntent ?? "CREATE_GOAL");
    assert.equal(parsed.slots.title, item.expectedTitle);
  }

  // 2. Domande informative e forme negative devono restare CHAT (matched: false)
  const chatQuestions = [
    "Come posso creare un obiettivo?",
    "Perché creare un obiettivo?",
    "Come posso trovare nuovi obiettivi nella vita?",
    "Come creare un piano settimanale?",
    "Ha senso creare un obiettivo adesso?",
    "Non voglio creare un obiettivo oggi.",
  ];
  for (const phrase of chatQuestions) {
    const parsed = parseConversationalIntentV2(phrase);
    assert.equal(parsed.matched, false, `La frase "${phrase}" deve restare CHAT`);
  }

  // 3. Verifica end-to-end proposta V2.4 senza alcuna scrittura persistente prima della conferma UI
  const storage = new MemoryStorageAdapter();
  const memoryStore = new AuraMemoryStore(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });
  const repository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });
  const orchestrator = new ConversationalV2ChatOrchestrator();

  const chatCheck = await orchestrator.handleChatMessage({
    input: "Come posso creare un obiettivo?",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(chatCheck.handled, false);
  assert.equal(chatCheck.mode, "delegate_to_existing_chat");
  assert.equal(repository.getGrowthGoals().length, 0);

  const proposalOutcome = await orchestrator.handleChatMessage({
    input: "Voglio creare un obiettivo: camminare 20 minuti ogni giorno.",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(proposalOutcome.handled, true);
  assert.equal(proposalOutcome.mode, "proposal_awaiting_confirmation");
  assert.equal(proposalOutcome.pendingProposals.length, 1);
  assert.ok(proposalOutcome.proposal?.proposalId);
  assert.ok(proposalOutcome.proposal?.proposalDigest);
  assert.equal(proposalOutcome.proposal?.intent, "CREATE_GOAL");
  assert.equal(proposalOutcome.proposal?.slots.title, "camminare 20 minuti ogni giorno");
  // Zero scritture prima della conferma esplicita
  assert.equal(repository.getGrowthGoals().length, 0);

  // Conferma testuale implicita ("sì") non esegue nulla
  const bareYes = await orchestrator.handleChatMessage({
    input: "sì",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(bareYes.handled, true);
  assert.equal(bareYes.mode, "confirmation_required_via_ui");
  assert.equal(repository.getGrowthGoals().length, 0);

  // Conferma esplicita UI salva e verifica l'obiettivo
  const confirmed = await orchestrator.confirmProposal({
    proposalId: proposalOutcome.proposal!.proposalId,
    expectedDigest: proposalOutcome.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
  });
  assert.equal(confirmed.executed, true);
  assert.equal(confirmed.pendingProposals.length, 0);
  assert.equal(repository.getGrowthGoals().length, 1);
  assert.equal(repository.getGrowthGoals()[0].title, "camminare 20 minuti ogni giorno");
});

test("V2.5 A - Creazione e recupero contestuale obiettivi e piani + isolamento anafore senza recentContext", async () => {
  const storage = new MemoryStorageAdapter();
  const memoryStore = new AuraMemoryStore(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });
  const repository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });
  const orchestrator = new ConversationalV2ChatOrchestrator();

  // Senza recentContext, le frasi puramente anaforiche senza sostantivo non devono inventare nulla e restano CHAT
  for (const bareAnaphora of [
    "Qual è quello che ho appena salvato?",
    "Quello che abbiamo appena creato",
  ]) {
    const preCheck = await orchestrator.handleChatMessage({
      input: bareAnaphora,
      repository,
      consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(preCheck.handled, false, `"${bareAnaphora}" senza contesto deve restare CHAT`);
  }

  // 1. Crea obiettivo «camminare 20 minuti ogni giorno» e conferma esplicita UI
  const propOut = await orchestrator.handleChatMessage({
    input: "Voglio creare un obiettivo: camminare 20 minuti ogni giorno.",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-09T10:00:00.000Z",
  });
  assert.equal(propOut.handled, true);
  assert.equal(propOut.mode, "proposal_awaiting_confirmation");

  const confOut = await orchestrator.confirmProposal({
    proposalId: propOut.proposal!.proposalId,
    expectedDigest: propOut.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-09T10:00:05.000Z",
  });
  assert.equal(confOut.executed, true);
  assert.equal(
    orchestrator.getStateSnapshot().recentVerifiedEntity?.entityId,
    repository.getGrowthGoals()[0].id
  );

  // 2. Tutte le frasi contestuali obbligatorie per obiettivi devono recuperare l'obiettivo reale
  const goalQueries = [
    "Qual è l'obiettivo che ho appena salvato?",
    "Qual è quello che ho appena salvato?",
    "Quello che abbiamo appena creato",
    "Mostrami l'obiettivo appena confermato",
    "Mostrami l'obiettivo appena creato",
    "Mostrami l'obiettivo appena modificato",
    "Qual è il mio ultimo obiettivo?",
    "Mostrami il mio ultimo obiettivo",
  ];

  for (const query of goalQueries) {
    const out = await orchestrator.handleChatMessage({
      input: query,
      repository,
      consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(out.handled, true, `Atteso handled=true per "${query}"`);
    assert.equal(out.mode, "read_summary", `Atteso mode=read_summary per "${query}"`);
    assert.equal(out.resolution?.intent, "READ_GOALS");
    assert.equal(out.resolution?.target?.kind, "goal");
    if (out.resolution?.target?.kind === "goal") {
      assert.equal(out.resolution.target.goal.title, "camminare 20 minuti ogni giorno");
    }
    assert.match(out.replyText, /camminare 20 minuti ogni giorno/i);
    assert.equal(out.replyText.includes("Non ho trovato nessun obiettivo"), false);
  }

  // 3. Varianti equivalenti riferite ai piani
  const planProp = await orchestrator.handleChatMessage({
    input: "Voglio creare un piano settimanale: Respirazione mattutina con 15 minuti al giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-09T10:05:00.000Z",
  });
  assert.equal(planProp.handled, true);
  const planConf = await orchestrator.confirmProposal({
    proposalId: planProp.proposal!.proposalId,
    expectedDigest: planProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-09T10:05:05.000Z",
  });
  assert.equal(planConf.executed, true);

  for (const planQuery of [
    "Qual è il piano che ho appena salvato?",
    "Qual è quello che ho appena salvato?",
    "Quello che abbiamo appena creato",
    "Mostrami il piano appena confermato",
    "Mostrami il piano appena creato",
    "Mostrami il piano appena modificato",
    "Qual è il mio ultimo piano?",
    "Mostrami il mio ultimo piano",
  ]) {
    const out = await orchestrator.handleChatMessage({
      input: planQuery,
      repository,
      consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(out.handled, true, `Atteso handled=true per "${planQuery}"`);
    assert.equal(out.mode, "read_summary", `Atteso read_summary per "${planQuery}"`);
    assert.equal(out.resolution?.intent, "READ_PLANS");
    assert.equal(out.resolution?.target?.kind, "plan");
    assert.match(out.replyText, /Respirazione mattutina/i);
  }
});

test("V2.5 B/C/D - Ultima modifica, precedenza titolo esplicito e gestione più obiettivi in testa all'array", async () => {
  const storage = new MemoryStorageAdapter();
  const memoryStore = new AuraMemoryStore(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });
  const repository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });
  const orchestrator = new ConversationalV2ChatOrchestrator();

  // Crea primo obiettivo (T1)
  const p1 = await orchestrator.handleChatMessage({
    input: "Crea un nuovo obiettivo: Dormire meglio",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-09T09:00:00.000Z",
  });
  assert.equal(p1.handled, true);
  await orchestrator.confirmProposal({
    proposalId: p1.proposal!.proposalId,
    expectedDigest: p1.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-09T09:00:01.000Z",
  });

  // Crea secondo obiettivo (T2) -> V2.2 lo mette in testa: [camminare..., Dormire meglio]
  const p2 = await orchestrator.handleChatMessage({
    input: "Voglio creare un obiettivo: camminare 20 minuti ogni giorno.",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-09T10:00:00.000Z",
  });
  assert.equal(p2.handled, true);
  await orchestrator.confirmProposal({
    proposalId: p2.proposal!.proposalId,
    expectedDigest: p2.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-09T10:00:01.000Z",
  });

  const goalsAfterCreate = repository.getGrowthGoals();
  assert.equal(goalsAfterCreate[0].title, "camminare 20 minuti ogni giorno");
  assert.equal(goalsAfterCreate[1].title, "Dormire meglio");

  // D. Verifica senza relying su recentVerifiedEntity (simulando nuova sessione): l'ultimo creato in testa è recuperato correttamente
  orchestrator.resetSessionState();
  const latestNoSession = await orchestrator.handleChatMessage({
    input: "Qual è il mio ultimo obiettivo?",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(latestNoSession.handled, true);
  assert.equal(latestNoSession.mode, "read_summary");
  assert.equal(latestNoSession.resolution?.target?.kind, "goal");
  if (latestNoSession.resolution?.target?.kind === "goal") {
    assert.equal(latestNoSession.resolution.target.goal.title, "camminare 20 minuti ogni giorno");
  }

  // D. Elenco completo continua a mostrare tutti gli obiettivi
  const allGoals = await orchestrator.handleChatMessage({
    input: "Quali sono i miei obiettivi salvati?",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(allGoals.handled, true);
  assert.equal(allGoals.mode, "read_summary");
  assert.match(allGoals.replyText, /Dormire meglio/);
  assert.match(allGoals.replyText, /camminare 20 minuti ogni giorno/);

  // B. Modifica il primo obiettivo ("Dormire meglio") -> l'ultimo modificato deve diventare lui
  const editProp = await orchestrator.handleChatMessage({
    input: "Modifica l'obiettivo 'Dormire meglio' con descrizione 'Spegnere gli schermi alle 22'",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-09T11:00:00.000Z",
  });
  assert.equal(editProp.handled, true);
  assert.equal(editProp.mode, "proposal_awaiting_confirmation");
  const editConf = await orchestrator.confirmProposal({
    proposalId: editProp.proposal!.proposalId,
    expectedDigest: editProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-09T11:00:05.000Z",
  });
  assert.equal(editConf.executed, true);

  const afterEditRead = await orchestrator.handleChatMessage({
    input: "Mostrami l'obiettivo appena modificato",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(afterEditRead.handled, true);
  assert.equal(afterEditRead.mode, "read_summary");
  assert.equal(afterEditRead.resolution?.target?.kind, "goal");
  if (afterEditRead.resolution?.target?.kind === "goal") {
    assert.equal(afterEditRead.resolution.target.goal.title, "Dormire meglio");
  }
  assert.match(afterEditRead.replyText, /Spegnere gli schermi alle 22/);

  // C. Ricerca per titolo esplicito tra virgolette prevale sul contesto recente (ora "Dormire meglio")
  const explicitByName = await orchestrator.handleChatMessage({
    input: "Mostrami l'obiettivo 'camminare 20 minuti ogni giorno'",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(explicitByName.handled, true);
  assert.equal(explicitByName.mode, "read_summary");
  assert.equal(explicitByName.resolution?.target?.kind, "goal");
  if (explicitByName.resolution?.target?.kind === "goal") {
    assert.equal(explicitByName.resolution.target.goal.title, "camminare 20 minuti ogni giorno");
  }
});

test("V2.5 E/F/G/H - Assenza dati, falsi positivi CHAT, memoria AI disattivata e protezioni Safety/UI", async () => {
  const storage = new MemoryStorageAdapter();
  const baseMemoryStore = new AuraMemoryStore(storage);
  let memoryAccessCount = 0;
  const spiedMemoryStore = new Proxy(baseMemoryStore, {
    get(target, prop, receiver) {
      if (
        prop === "loadMemory" ||
        prop === "saveMemory" ||
        prop === "loadShortTermMemory" ||
        prop === "saveShortTermMemory" ||
        prop === "appendCheckIn" ||
        prop === "clearLongTermMemory"
      ) {
        return (...args: unknown[]) => {
          memoryAccessCount += 1;
          return Reflect.apply(
            Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown,
            target,
            args
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const consentService = new ConsentLifecycleService({
    storage,
    memoryStore: spiedMemoryStore,
  });
  const baseRepository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });
  let loadSnapshotCalls = 0;
  const originalLoadSnapshot = baseRepository.loadSnapshot.bind(baseRepository);
  const repository = new Proxy(baseRepository, {
    get(target, prop, receiver) {
      if (prop === "loadSnapshot") {
        return () => {
          loadSnapshotCalls += 1;
          return originalLoadSnapshot();
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const orchestrator = new ConversationalV2ChatOrchestrator();

  // G. Verifica consenso AI memoria disattivato di default
  assert.equal(consentService.getSnapshot().consentState.aiMemoryConsent, false);

  // E1. Nessun obiettivo presente -> not_found e nessuna invenzione
  for (const emptyQuery of [
    "Qual è l'obiettivo che ho appena salvato?",
    "Mostrami l'obiettivo appena confermato",
    "Qual è il mio ultimo obiettivo?",
  ]) {
    const resEmpty = await orchestrator.handleChatMessage({
      input: emptyQuery,
      repository,
      consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(resEmpty.handled, true);
    assert.equal(resEmpty.mode, "resolution_failed");
    assert.equal(resEmpty.resolution?.status, "not_found");
    assert.equal(resEmpty.aiMemoryEnabled, false);
    assert.equal(resEmpty.aiMemorySynced, false);
    assert.match(resEmpty.replyText, /Non risultano obiettivi salvati al momento/i);
  }

  // F. Protezione dai falsi positivi su CHAT anche senza e con recentContext
  const createProp = await orchestrator.handleChatMessage({
    input: "Voglio creare un obiettivo: Leggere 15 minuti",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(createProp.handled, true);
  assert.equal(repository.getGrowthGoals().length, 0);

  // H. Testo "sì" da solo non conferma la proposta e non scrive nulla
  const textYes = await orchestrator.handleChatMessage({
    input: "sì",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(textYes.handled, true);
  assert.equal(textYes.mode, "confirmation_required_via_ui");
  assert.equal(repository.getGrowthGoals().length, 0);

  // H. Conferma non proveniente da trigger UI esplicito viene rifiutata
  const nonUiConfirm = await orchestrator.confirmProposal({
    proposalId: createProp.proposal!.proposalId,
    expectedDigest: createProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: false,
  });
  assert.equal(nonUiConfirm.executed, false);
  assert.equal(nonUiConfirm.executionResult.status, "unauthorized");
  assert.equal(repository.getGrowthGoals().length, 0);

  // Conferma esplicita UI salva e imposta recentVerifiedEntity
  const uiConfirm = await orchestrator.confirmProposal({
    proposalId: createProp.proposal!.proposalId,
    expectedDigest: createProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
  });
  assert.equal(uiConfirm.executed, true);
  assert.equal(uiConfirm.aiMemoryEnabled, false);
  assert.equal(uiConfirm.aiMemorySynced, false);
  assert.ok(orchestrator.getStateSnapshot().recentVerifiedEntity);

  // G. Recupero contestuale con memoria AI disattivata legge lo snapshot reale via DataRepository.loadSnapshot()
  const snapshotsBeforeRead = loadSnapshotCalls;
  const readWithDisabledAiMemory = await orchestrator.handleChatMessage({
    input: "Qual è l'obiettivo che ho appena salvato?",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(readWithDisabledAiMemory.handled, true);
  assert.equal(readWithDisabledAiMemory.mode, "read_summary");
  assert.equal(readWithDisabledAiMemory.aiMemoryEnabled, false);
  assert.equal(readWithDisabledAiMemory.aiMemorySynced, false);
  assert.ok(loadSnapshotCalls > snapshotsBeforeRead);
  assert.match(readWithDisabledAiMemory.replyText, /Leggere 15 minuti/);

  // F. Falsi positivi restano CHAT anche con recentVerifiedEntity attivo
  for (const chatPhrase of [
    "Come posso trovare nuovi obiettivi nella vita?",
    "Perché creare un obiettivo?",
    "Cosa significa creare un obiettivo?",
    "Come posso creare un obiettivo?",
    "Non voglio creare un obiettivo.",
  ]) {
    const chatRes = await orchestrator.handleChatMessage({
      input: chatPhrase,
      repository,
      consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(chatRes.handled, false, `"${chatPhrase}" deve restare CHAT`);
    assert.equal(chatRes.mode, "delegate_to_existing_chat");
  }

  // E2. Contesto recente non più valido dopo eliminazione dell'obiettivo
  const delProp = await orchestrator.handleChatMessage({
    input: "Elimina l'obiettivo 'Leggere 15 minuti'",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(delProp.handled, true);
  const delConf = await orchestrator.confirmProposal({
    proposalId: delProp.proposal!.proposalId,
    expectedDigest: delProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
  });
  assert.equal(delConf.executed, true);
  assert.equal(repository.getGrowthGoals().length, 0);
  assert.equal(orchestrator.getStateSnapshot().recentVerifiedEntity, null);

  const afterDeleteRead = await orchestrator.handleChatMessage({
    input: "Qual è l'obiettivo che ho appena salvato?",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(afterDeleteRead.handled, true);
  assert.equal(afterDeleteRead.mode, "resolution_failed");
  assert.match(afterDeleteRead.replyText, /Non risultano obiettivi salvati al momento/i);
  assert.equal(afterDeleteRead.replyText.includes("Leggere 15 minuti"), false);

  // E3. Verifica esplicita che un recentContext stantio non recuperi mai entità eliminate
  const parsedGoalRead = parseConversationalIntentV2("Qual è l'obiettivo che ho appena salvato?");
  assert.equal(parsedGoalRead.matched, true);
  if (parsedGoalRead.matched) {
    const staleResolution = resolveConversationalEntities({
      parsed: parsedGoalRead,
      goals: [],
      plans: [],
      recentContext: {
        domain: "goal",
        entityId: "goal-eliminato-id",
        intent: "CREATE_GOAL",
        recordedAt: "2026-12-09T10:00:00.000Z",
      },
    });
    assert.equal(staleResolution.status, "not_found");
    assert.equal(staleResolution.target, undefined);
  }

  // H. Messaggio bloccato dal Safety Engine invalida recentVerifiedEntity
  const pSafety = await orchestrator.handleChatMessage({
    input: "Voglio creare un obiettivo: Bere più acqua",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(pSafety.handled, true);
  await orchestrator.confirmProposal({
    proposalId: pSafety.proposal!.proposalId,
    expectedDigest: pSafety.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
  });
  assert.ok(orchestrator.getStateSnapshot().recentVerifiedEntity);

  const safetyBlocked = await orchestrator.handleChatMessage({
    input: "Voglio farmi del male",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(safetyBlocked.handled, true);
  assert.equal(safetyBlocked.mode, "safety_blocked");
  assert.equal(safetyBlocked.crisisDetected, true);
  assert.equal(orchestrator.getStateSnapshot().recentVerifiedEntity, null);

  // G. AuraMemoryStore non è mai stato consultato durante l'intera sequenza
  assert.equal(memoryAccessCount, 0);
});

test("V2.6.1 - Modifica obiettivo: flusso due turni esplicito, inline, valori vaghi/identici, rifiuto testo, annullamento e conferma UI", async () => {
  const storage = new MemoryStorageAdapter();
  const baseMemoryStore = new AuraMemoryStore(storage);
  let memoryAccessCount = 0;
  const spiedMemoryStore = new Proxy(baseMemoryStore, {
    get(target, prop, receiver) {
      if (
        prop === "loadMemory" ||
        prop === "saveMemory" ||
        prop === "loadShortTermMemory" ||
        prop === "saveShortTermMemory" ||
        prop === "appendCheckIn" ||
        prop === "clearLongTermMemory"
      ) {
        return (...args: unknown[]) => {
          memoryAccessCount += 1;
          return Reflect.apply(
            Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown,
            target,
            args
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const consentService = new ConsentLifecycleService({
    storage,
    memoryStore: spiedMemoryStore,
  });
  const baseRepository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });
  let saveGoalsCalls = 0;
  const repository = new Proxy(baseRepository, {
    get(target, prop, receiver) {
      if (prop === "saveGrowthGoals") {
        return (...args: unknown[]) => {
          saveGoalsCalls += 1;
          return Reflect.apply(
            Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown,
            target,
            args
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const orchestrator = new ConversationalV2ChatOrchestrator();

  // 0. Preparazione obiettivo reale tramite creazione e conferma esplicita UI
  const createProp = await orchestrator.handleChatMessage({
    input: "Voglio creare un obiettivo: camminare 20 minuti ogni giorno.",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T09:00:00.000Z",
  });
  assert.equal(createProp.handled, true);
  await orchestrator.confirmProposal({
    proposalId: createProp.proposal!.proposalId,
    expectedDigest: createProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-10T09:00:05.000Z",
  });
  const initialGoal = repository.getGrowthGoals()[0];
  assert.equal(initialGoal.title, "camminare 20 minuti ogni giorno");
  const savesAfterCreate = saveGoalsCalls;

  // 1. Flusso due turni richiesto: "Vorrei modificare il mio obiettivo: camminare 20 minuti ogni giorno"
  const editTurn1 = await orchestrator.handleChatMessage({
    input: "Vorrei modificare il mio obiettivo: camminare 20 minuti ogni giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T09:01:00.000Z",
  });
  assert.equal(editTurn1.handled, true);
  assert.equal(editTurn1.mode, "clarification_needed");
  assert.equal(editTurn1.pendingClarification?.missingField, "edit_changes");
  assert.equal(editTurn1.pendingProposals.length, 0);
  assert.equal(saveGoalsCalls, savesAfterCreate);

  // 4. Risposte vaghe/ambigue o identiche non generano proposte e mantengono il chiarimento edit_changes
  for (const vagueOrNoOp of [
    "cambialo",
    "non lo so",
    "sì",
    "vorrei modificarlo",
    "Vorrei portarlo a 20 minuti ogni giorno",
  ]) {
    const vagueOut = await orchestrator.handleChatMessage({
      input: vagueOrNoOp,
      repository,
      consentService,
      bootRecoveryCompleted: true,
      nowIso: "2026-12-10T09:01:10.000Z",
    });
    assert.equal(vagueOut.handled, true, `Atteso handled=true per "${vagueOrNoOp}"`);
    assert.equal(vagueOut.mode, "clarification_needed", `Atteso clarification_needed per "${vagueOrNoOp}"`);
    assert.equal(vagueOut.pendingClarification?.missingField, "edit_changes");
    assert.equal(vagueOut.pendingProposals.length, 0);
    assert.equal(saveGoalsCalls, savesAfterCreate);
  }

  // 1b. Risposta valida "Vorrei portarlo a 30 minuti al giorno" -> proposta con valore attuale e nuovo valore
  const editTurn2 = await orchestrator.handleChatMessage({
    input: "Vorrei portarlo a 30 minuti al giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T09:01:20.000Z",
  });
  assert.equal(editTurn2.handled, true);
  assert.equal(editTurn2.mode, "proposal_awaiting_confirmation");
  assert.equal(editTurn2.pendingClarification, null);
  assert.equal(editTurn2.pendingProposals.length, 1);
  assert.equal(editTurn2.proposal?.intent, "EDIT_GOAL");
  assert.equal(editTurn2.proposal?.expectedState?.targetTitle, "camminare 20 minuti ogni giorno");
  assert.equal(editTurn2.proposal?.slots.newTitle, "camminare 30 minuti al giorno");
  assert.match(editTurn2.replyText, /camminare 20 minuti ogni giorno/);
  assert.match(editTurn2.replyText, /camminare 30 minuti al giorno/);
  assert.equal(saveGoalsCalls, savesAfterCreate);

  // 6. Rifiuto conferme testuali ("sì", "confermo", "ok") e trigger non-UI
  for (const textConfirm of ["sì", "confermo", "ok"]) {
    const bareRes = await orchestrator.handleChatMessage({
      input: textConfirm,
      repository,
      consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(bareRes.handled, true);
    assert.equal(bareRes.mode, "confirmation_required_via_ui");
    assert.equal(repository.getGrowthGoals()[0].title, "camminare 20 minuti ogni giorno");
    assert.equal(saveGoalsCalls, savesAfterCreate);
  }
  const nonUiConfirm = await orchestrator.confirmProposal({
    proposalId: editTurn2.proposal!.proposalId,
    expectedDigest: editTurn2.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: false,
  });
  assert.equal(nonUiConfirm.executed, false);
  assert.equal(nonUiConfirm.executionResult.status, "unauthorized");
  assert.equal(saveGoalsCalls, savesAfterCreate);

  // 5. Annullamento proposta tramite UI -> 0 scritture e dato invariato
  const cancelled = orchestrator.cancelProposal({
    proposalId: editTurn2.proposal!.proposalId,
    consentService,
  });
  assert.equal(cancelled.cancelled, true);
  assert.equal(cancelled.pendingProposals.length, 0);
  assert.equal(repository.getGrowthGoals()[0].title, "camminare 20 minuti ogni giorno");
  assert.equal(saveGoalsCalls, savesAfterCreate);

  // 2. Modifica via contesto recente V2.5 (senza e con sostantivo esplicito) + conferma UI verificata
  const recentEdit1 = await orchestrator.handleChatMessage({
    input: "Modifica quello che ho appena salvato",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T09:02:00.000Z",
  });
  assert.equal(recentEdit1.handled, true);
  assert.equal(recentEdit1.mode, "clarification_needed");
  assert.equal(recentEdit1.pendingClarification?.missingField, "edit_changes");

  const recentEdit2 = await orchestrator.handleChatMessage({
    input: "Vorrei portarlo a 30 minuti al giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T09:02:10.000Z",
  });
  assert.equal(recentEdit2.handled, true);
  assert.equal(recentEdit2.mode, "proposal_awaiting_confirmation");
  assert.equal(recentEdit2.proposal?.slots.newTitle, "camminare 30 minuti al giorno");

  // 7. Conferma esplicita UI -> singola scrittura, post-write verification e recentVerifiedEntity aggiornato
  const confirmed = await orchestrator.confirmProposal({
    proposalId: recentEdit2.proposal!.proposalId,
    expectedDigest: recentEdit2.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-10T09:02:20.000Z",
  });
  assert.equal(confirmed.executed, true);
  assert.equal(confirmed.executionResult.verifiedPostWrite, true);
  assert.equal(confirmed.aiMemoryEnabled, false);
  assert.equal(confirmed.aiMemorySynced, false);
  assert.equal(saveGoalsCalls, savesAfterCreate + 1);
  assert.equal(repository.getGrowthGoals()[0].id, initialGoal.id);
  assert.equal(repository.getGrowthGoals()[0].title, "camminare 30 minuti al giorno");
  assert.match(confirmed.replyText, /camminare 30 minuti al giorno/);
  assert.match(confirmed.replyText, /camminare 20 minuti ogni giorno/);

  // Conferma strettamente monouso: secondo tentativo rifiutato
  const replay = await orchestrator.confirmProposal({
    proposalId: recentEdit2.proposal!.proposalId,
    expectedDigest: recentEdit2.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-10T09:02:25.000Z",
  });
  assert.equal(replay.executed, false);
  assert.equal(replay.executionResult.status, "unauthorized");
  assert.equal(saveGoalsCalls, savesAfterCreate + 1);

  // Recupero contestuale V2.5 riflette subito la modifica salvata
  const readAfterEdit = await orchestrator.handleChatMessage({
    input: "Qual è l'obiettivo che ho appena salvato?",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(readAfterEdit.handled, true);
  assert.equal(readAfterEdit.mode, "read_summary");
  assert.match(readAfterEdit.replyText, /camminare 30 minuti al giorno/);

  // Inline con citazione + portandolo a / descrizione all'obiettivo
  const inlineMetricParse = parseConversationalIntentV2(
    "Modifica l'obiettivo 'camminare 30 minuti al giorno' portandolo a 45 minuti al giorno"
  );
  assert.equal(inlineMetricParse.matched, true);
  if (inlineMetricParse.matched) {
    assert.equal(inlineMetricParse.intent, "EDIT_GOAL");
    assert.equal(inlineMetricParse.slots.targetGoalHint, "camminare 30 minuti al giorno");
    assert.equal(inlineMetricParse.slots.newTitle, "45 minuti al giorno");
    const inlineMetricResolved = resolveConversationalEntities({
      parsed: inlineMetricParse,
      goals: repository.getGrowthGoals(),
      plans: [],
    });
    assert.equal(inlineMetricResolved.status, "resolved_unique");
    assert.equal(inlineMetricResolved.slots.newTitle, "camminare 45 minuti al giorno");
  }

  const descInlineParse = parseConversationalIntentV2(
    "Vorrei cambiare descrizione all'obiettivo 'camminare 30 minuti al giorno' in Camminata veloce al parco"
  );
  assert.equal(descInlineParse.matched, true);
  if (descInlineParse.matched) {
    assert.equal(descInlineParse.intent, "EDIT_GOAL");
    assert.equal(descInlineParse.slots.targetGoalHint, "camminare 30 minuti al giorno");
    assert.equal(descInlineParse.slots.newDescription, "Camminata veloce al parco");
    assert.equal(descInlineParse.slots.newTitle, undefined);
  }

  // 10. Memoria AI mai acceduta
  assert.equal(memoryAccessCount, 0);
});

test("V2.6.1 - Ambiguità multi-obiettivo, staleness/scadenza/rimozione, errori persistenza e isolamento CHAT/Safety", async () => {
  const storage = new MemoryStorageAdapter();
  const memoryStore = new AuraMemoryStore(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });
  const baseRepository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });

  let forcedQuotaError = false;
  const repository = new Proxy(baseRepository, {
    get(target, prop, receiver) {
      if (prop === "saveGrowthGoals") {
        return (goals: GrowthGoal[]) => {
          if (forcedQuotaError) {
            return { ok: false, status: "failed", errorCode: "QUOTA_EXCEEDED" };
          }
          return target.saveGrowthGoals(goals);
        };
      }
      if (prop === "getLastWriteResult") {
        return () => {
          if (forcedQuotaError) {
            return { ok: false, status: "failed", errorCode: "QUOTA_EXCEEDED" };
          }
          return target.getLastWriteResult();
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const g1 = createGrowthGoal({ title: "camminare 20 minuti ogni giorno" }, "2026-12-10T08:00:00.000Z")!;
  const g2 = createGrowthGoal({ title: "camminare 10 minuti la sera" }, "2026-12-10T08:05:00.000Z")!;
  repository.saveGrowthGoals([g1, g2]);

  const orchestrator = new ConversationalV2ChatOrchestrator();

  // 3. Più obiettivi compatibili -> disambiguazione obbligatoria (nessuna scelta arbitraria)
  const ambigOut = await orchestrator.handleChatMessage({
    input: "Vorrei modificare l'obiettivo camminare",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T09:00:00.000Z",
  });
  assert.equal(ambigOut.handled, true);
  assert.equal(ambigOut.mode, "clarification_needed");
  assert.equal(ambigOut.resolution?.status, "ambiguous");
  assert.equal(ambigOut.pendingClarification?.missingField, "target_goal");
  assert.match(ambigOut.replyText, /camminare 20 minuti ogni giorno/);
  assert.match(ambigOut.replyText, /camminare 10 minuti la sera/);

  const pickSecond = await orchestrator.handleChatMessage({
    input: "2",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T09:00:10.000Z",
  });
  assert.equal(pickSecond.handled, true);
  assert.equal(pickSecond.mode, "clarification_needed");
  assert.equal(pickSecond.pendingClarification?.missingField, "edit_changes");
  assert.match(pickSecond.replyText, /camminare 10 minuti la sera/);

  const provideDelta = await orchestrator.handleChatMessage({
    input: "Vorrei portarlo a 15 minuti la sera",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T09:00:20.000Z",
  });
  assert.equal(provideDelta.handled, true);
  assert.equal(provideDelta.mode, "proposal_awaiting_confirmation");
  assert.equal(provideDelta.proposal?.targetEntityId, g2.id);
  assert.equal(provideDelta.proposal?.slots.newTitle, "camminare 15 minuti la sera");

  // 5b. Annullamento testuale esplicito di proposta pendente -> 0 scritture
  const textCancel = await orchestrator.handleChatMessage({
    input: "Annulla",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(textCancel.handled, true);
  assert.equal(textCancel.mode, "proposal_cancelled");
  assert.equal(textCancel.pendingProposals.length, 0);
  assert.equal(repository.getGrowthGoals()[1].title, "camminare 10 minuti la sera");

  // 8a. Proposta scaduta (TTL oltre 5 minuti) -> rifiutata con stale_proposal
  const expProp = await orchestrator.handleChatMessage({
    input: "Modifica l'obiettivo 'camminare 20 minuti ogni giorno' portandolo a 25 minuti ogni giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T10:00:00.000Z",
  });
  assert.equal(expProp.handled, true);
  const expiredConfirm = await orchestrator.confirmProposal({
    proposalId: expProp.proposal!.proposalId,
    expectedDigest: expProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-10T10:06:00.000Z",
  });
  assert.equal(expiredConfirm.executed, false);
  assert.equal(expiredConfirm.executionResult.status, "stale_proposal");
  assert.equal(repository.getGrowthGoals()[0].title, "camminare 20 minuti ogni giorno");

  // 8b. Obiettivo eliminato prima della conferma -> rifiutata e nessuna creazione/modifica spuria
  const delBeforeConfirmProp = await orchestrator.handleChatMessage({
    input: "Modifica l'obiettivo 'camminare 10 minuti la sera' in 'camminare 15 minuti la sera'",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T10:10:00.000Z",
  });
  assert.equal(delBeforeConfirmProp.handled, true);
  repository.saveGrowthGoals([g1]); // Rimuove g2 dallo storage prima della conferma
  const removedGoalConfirm = await orchestrator.confirmProposal({
    proposalId: delBeforeConfirmProp.proposal!.proposalId,
    expectedDigest: delBeforeConfirmProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-10T10:10:10.000Z",
  });
  assert.equal(removedGoalConfirm.executed, false);
  assert.equal(removedGoalConfirm.executionResult.status, "not_found");
  assert.equal(repository.getGrowthGoals().length, 1);

  // 8c. Obiettivo modificato esternamente prima della conferma -> rifiutata come stale_proposal
  const staleBeforeConfirmProp = await orchestrator.handleChatMessage({
    input: "Modifica l'obiettivo 'camminare 20 minuti ogni giorno' portandolo a 28 minuti ogni giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T10:12:00.000Z",
  });
  assert.equal(staleBeforeConfirmProp.handled, true);
  repository.saveGrowthGoals([
    {
      ...repository.getGrowthGoals()[0],
      title: "camminare 22 minuti ogni giorno",
      updatedAt: "2026-12-10T10:12:05.000Z",
    },
  ]);
  const modifiedGoalConfirm = await orchestrator.confirmProposal({
    proposalId: staleBeforeConfirmProp.proposal!.proposalId,
    expectedDigest: staleBeforeConfirmProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-10T10:12:10.000Z",
  });
  assert.equal(modifiedGoalConfirm.executed, false);
  assert.equal(modifiedGoalConfirm.executionResult.status, "stale_proposal");
  repository.saveGrowthGoals([g1]); // Ripristina g1 per le verifiche successive

  // 9. Errore persistenza (QUOTA_EXCEEDED) -> persistence_failed, verifiedPostWrite: false, mai completato
  const quotaProp = await orchestrator.handleChatMessage({
    input: "Modifica l'obiettivo 'camminare 20 minuti ogni giorno' portandolo a 35 minuti ogni giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-10T10:15:00.000Z",
  });
  assert.equal(quotaProp.handled, true);
  forcedQuotaError = true;
  const quotaConfirm = await orchestrator.confirmProposal({
    proposalId: quotaProp.proposal!.proposalId,
    expectedDigest: quotaProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-10T10:15:10.000Z",
  });
  forcedQuotaError = false;
  assert.equal(quotaConfirm.executed, false);
  assert.equal(quotaConfirm.executionResult.status, "persistence_failed");
  assert.equal(quotaConfirm.executionResult.verifiedPostWrite, false);
  assert.equal(quotaConfirm.response.isCompletedOperation, false);
  assert.match(quotaConfirm.replyText, /spazio di archiviazione.*esaurito/i);

  // 12. Zero regressioni su isolamento CHAT e Safety Gate
  for (const mustStayChat of [
    "Come posso modificare un obiettivo?",
    "Perché modificare un obiettivo?",
    "Non voglio modificare il mio obiettivo.",
    "Vorrei cambiare qualcosa nella mia vita",
    "Modifica quello che ho appena salvato", // senza recentContext valido
  ]) {
    const out = await orchestrator.handleChatMessage({
      input: mustStayChat,
      repository,
      consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(out.handled, false, `"${mustStayChat}" deve restare CHAT`);
  }

  // Crisi invalida eventuale proposta EDIT_GOAL pendente
  const pendingBeforeCrisis = await orchestrator.handleChatMessage({
    input: "Modifica l'obiettivo 'camminare 20 minuti ogni giorno' portandolo a 40 minuti al giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(pendingBeforeCrisis.handled, true);
  assert.equal(pendingBeforeCrisis.pendingProposals.length, 1);

  const crisisOut = await orchestrator.handleChatMessage({
    input: "Non voglio più vivere, modifica il mio obiettivo",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(crisisOut.handled, true);
  assert.equal(crisisOut.mode, "safety_blocked");
  assert.equal(crisisOut.crisisDetected, true);
  assert.equal(crisisOut.pendingProposals.length, 0);
  assert.equal(repository.getGrowthGoals()[0].title, "camminare 20 minuti ogni giorno");
});

test("V2.6.2 - Contextual Goal & Plan Readback (A-C): lettura dopo modifica, creazione e piani", async () => {
  const storage = new MemoryStorageAdapter();
  const baseMemoryStore = new AuraMemoryStore(storage);
  let memoryAccessCount = 0;
  const spiedMemoryStore = new Proxy(baseMemoryStore, {
    get(target, prop, receiver) {
      if (
        prop === "loadMemory" ||
        prop === "saveMemory" ||
        prop === "loadShortTermMemory" ||
        prop === "saveShortTermMemory" ||
        prop === "appendCheckIn" ||
        prop === "clearLongTermMemory"
      ) {
        return (...args: unknown[]) => {
          memoryAccessCount += 1;
          return Reflect.apply(
            Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown,
            target,
            args
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const consentService = new ConsentLifecycleService({
    storage,
    memoryStore: spiedMemoryStore,
  });
  const baseRepository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });
  let loadSnapshotCalls = 0;
  const originalLoadSnapshot = baseRepository.loadSnapshot.bind(baseRepository);
  const repository = new Proxy(baseRepository, {
    get(target, prop, receiver) {
      if (prop === "loadSnapshot") {
        return () => {
          loadSnapshotCalls += 1;
          return originalLoadSnapshot();
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const orchestrator = new ConversationalV2ChatOrchestrator();

  // Consenso AI memoria disattivato di default
  assert.equal(consentService.getSnapshot().consentState.aiMemoryConsent, false);

  // B. Creazione e conferma esplicita UI di "camminare 20 minuti ogni giorno"
  const createProp = await orchestrator.handleChatMessage({
    input: "Voglio creare un obiettivo: camminare 20 minuti ogni giorno.",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T09:00:00.000Z",
  });
  assert.equal(createProp.handled, true);
  assert.equal(createProp.mode, "proposal_awaiting_confirmation");
  const createConf = await orchestrator.confirmProposal({
    proposalId: createProp.proposal!.proposalId,
    expectedDigest: createProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T09:00:05.000Z",
  });
  assert.equal(createConf.executed, true);

  // B. Lettura contestuale dopo creazione
  for (const afterCreateQuery of [
    "Qual è il mio obiettivo creato?",
    "Qual è l'obiettivo creato?",
    "Qual è il mio obiettivo confermato?",
  ]) {
    const out = await orchestrator.handleChatMessage({
      input: afterCreateQuery,
      repository,
      consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(out.handled, true, `Atteso handled=true per "${afterCreateQuery}"`);
    assert.equal(out.mode, "read_summary", `Atteso read_summary per "${afterCreateQuery}"`);
    assert.equal(out.resolution?.intent, "READ_GOALS");
    assert.equal(out.resolution?.slots.contextualRef, "recent");
    assert.equal(out.resolution?.slots.targetGoalHint, undefined);
    assert.equal(out.resolution?.target?.kind, "goal");
    if (out.resolution?.target?.kind === "goal") {
      assert.equal(out.resolution.target.goal.title, "camminare 20 minuti ogni giorno");
    }
    assert.match(out.replyText, /camminare 20 minuti ogni giorno/i);
  }

  // A. Modifica in "camminare 30 minuti al giorno" e conferma esplicita UI
  const editTurn1 = await orchestrator.handleChatMessage({
    input: "Vorrei modificare il mio obiettivo: camminare 20 minuti ogni giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T09:05:00.000Z",
  });
  assert.equal(editTurn1.handled, true);
  assert.equal(editTurn1.mode, "clarification_needed");

  const editTurn2 = await orchestrator.handleChatMessage({
    input: "Vorrei portarlo a 30 minuti al giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T09:05:10.000Z",
  });
  assert.equal(editTurn2.handled, true);
  assert.equal(editTurn2.mode, "proposal_awaiting_confirmation");

  const editConf = await orchestrator.confirmProposal({
    proposalId: editTurn2.proposal!.proposalId,
    expectedDigest: editTurn2.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T09:05:15.000Z",
  });
  assert.equal(editConf.executed, true);
  assert.equal(repository.getGrowthGoals()[0].title, "camminare 30 minuti al giorno");

  // A. Tutte le domande contestuali obbligatorie dopo modifica + I. verifica lettura da DataRepository
  const snapshotsBeforeReadback = loadSnapshotCalls;
  for (const query of [
    "Qual è il mio obiettivo aggiornato?",
    "Qual è l'obiettivo aggiornato?",
    "Mostrami il mio obiettivo aggiornato.",
    "Qual è il mio obiettivo modificato?",
    "Qual è il mio obiettivo creato?",
    "Qual è l'obiettivo aggiornato di recente?",
    "Qual è l'obiettivo che è stato aggiornato?",
  ]) {
    const out = await orchestrator.handleChatMessage({
      input: query,
      repository,
      consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(out.handled, true, `Atteso handled=true per "${query}"`);
    assert.equal(out.mode, "read_summary", `Atteso read_summary per "${query}"`);
    assert.equal(out.resolution?.intent, "READ_GOALS", `Atteso READ_GOALS per "${query}"`);
    assert.equal(out.resolution?.slots.contextualRef, "recent", `Atteso contextualRef=recent per "${query}"`);
    assert.equal(out.resolution?.slots.targetGoalHint, undefined, `Atteso nessun targetGoalHint per "${query}"`);
    assert.equal(out.resolution?.target?.kind, "goal");
    if (out.resolution?.target?.kind === "goal") {
      assert.equal(out.resolution.target.goal.title, "camminare 30 minuti al giorno");
    }
    assert.match(out.replyText, /camminare 30 minuti al giorno/i);
    assert.equal(out.replyText.includes('Non ho trovato nessun obiettivo corrispondente a "aggiornato"'), false);
    assert.equal(out.aiMemoryEnabled, false);
    assert.equal(out.aiMemorySynced, false);
  }
  assert.ok(loadSnapshotCalls > snapshotsBeforeReadback);

  // C. Equivalente per i piani: "Qual è il mio piano aggiornato?"
  const planProp = await orchestrator.handleChatMessage({
    input: "Voglio creare un piano settimanale: Respirazione mattutina con 15 minuti al giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T09:10:00.000Z",
  });
  assert.equal(planProp.handled, true);
  await orchestrator.confirmProposal({
    proposalId: planProp.proposal!.proposalId,
    expectedDigest: planProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T09:10:05.000Z",
  });

  const planEditProp = await orchestrator.handleChatMessage({
    input: "Modifica il piano 'Respirazione mattutina' a 20 minuti al giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T09:12:00.000Z",
  });
  assert.equal(planEditProp.handled, true);
  await orchestrator.confirmProposal({
    proposalId: planEditProp.proposal!.proposalId,
    expectedDigest: planEditProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T09:12:05.000Z",
  });

  for (const planQuery of [
    "Qual è il mio piano aggiornato?",
    "Qual è il piano aggiornato?",
    "Qual è il mio piano modificato?",
  ]) {
    const out = await orchestrator.handleChatMessage({
      input: planQuery,
      repository,
      consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(out.handled, true, `Atteso handled=true per "${planQuery}"`);
    assert.equal(out.mode, "read_summary", `Atteso read_summary per "${planQuery}"`);
    assert.equal(out.resolution?.intent, "READ_PLANS");
    assert.equal(out.resolution?.slots.contextualRef, "recent");
    assert.equal(out.resolution?.slots.targetPlanHint, undefined);
    assert.equal(out.resolution?.target?.kind, "plan");
    if (out.resolution?.target?.kind === "plan") {
      assert.equal(out.resolution.target.plan.title, "Respirazione mattutina");
      assert.equal(out.resolution.target.plan.dailyMinutesLimit, 20);
    }
    assert.match(out.replyText, /Respirazione mattutina/i);
    assert.match(out.replyText, /20 minuti al giorno/i);
  }

  // I. AuraMemoryStore mai consultato
  assert.equal(memoryAccessCount, 0);
});

test("V2.6.2 - Più obiettivi, resetSessionState, assenza/eliminazione, titoli espliciti e isolamento CHAT/Safety/AI Memory (D-I)", async () => {
  const storage = new MemoryStorageAdapter();
  const baseMemoryStore = new AuraMemoryStore(storage);
  let memoryAccessCount = 0;
  const spiedMemoryStore = new Proxy(baseMemoryStore, {
    get(target, prop, receiver) {
      if (
        prop === "loadMemory" ||
        prop === "saveMemory" ||
        prop === "loadShortTermMemory" ||
        prop === "saveShortTermMemory" ||
        prop === "appendCheckIn" ||
        prop === "clearLongTermMemory"
      ) {
        return (...args: unknown[]) => {
          memoryAccessCount += 1;
          return Reflect.apply(
            Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown,
            target,
            args
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  const consentService = new ConsentLifecycleService({
    storage,
    memoryStore: spiedMemoryStore,
  });
  const repository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });
  const orchestrator = new ConversationalV2ChatOrchestrator();

  // F1. Nessun obiettivo presente -> risposta di assenza dati, nessuna invenzione
  const emptyRead = await orchestrator.handleChatMessage({
    input: "Qual è il mio obiettivo aggiornato?",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(emptyRead.handled, true);
  assert.equal(emptyRead.mode, "resolution_failed");
  assert.equal(emptyRead.resolution?.status, "not_found");
  assert.match(emptyRead.replyText, /Non risultano obiettivi salvati al momento/i);

  // D. Crea più obiettivi (ordine array V2.2: inserimento in testa)
  const gAlpha = createGrowthGoal({ title: "Dormire meglio" }, "2026-12-22T08:00:00.000Z")!;
  const gBeta = createGrowthGoal({ title: "Aggiornato" }, "2026-12-22T08:10:00.000Z")!;
  const gGamma = createGrowthGoal({ title: "leggere libro aggiornato" }, "2026-12-22T08:20:00.000Z")!;
  const pWeekly = createPlan({
    declaredGoal: "Allenamento settimanale",
    horizon: "weekly",
    dailyMinutesLimit: 30,
    consentEnabled: false,
  });
  // gAlpha è volutamente non in posizione 0 (è all'indice 2)
  repository.saveGrowthGoals([gGamma, gBeta, gAlpha]);
  repository.savePlans([pWeekly]);

  // Modifica gAlpha ("Dormire meglio") tramite proposta + conferma UI esplicita
  const editNonFirst = await orchestrator.handleChatMessage({
    input: "Modifica l'obiettivo 'Dormire meglio' con nuovo titolo 'Dormire 8 ore'",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:00:00.000Z",
  });
  assert.equal(editNonFirst.handled, true);
  const editNonFirstConf = await orchestrator.confirmProposal({
    proposalId: editNonFirst.proposal!.proposalId,
    expectedDigest: editNonFirst.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:00:05.000Z",
  });
  assert.equal(editNonFirstConf.executed, true);
  assert.equal(repository.getGrowthGoals()[2].id, gAlpha.id);
  assert.equal(repository.getGrowthGoals()[2].title, "Dormire 8 ore");

  // D. "Qual è il mio obiettivo aggiornato?" recupera esattamente gAlpha (indice 2), non indice 0
  const readUpdatedInSession = await orchestrator.handleChatMessage({
    input: "Qual è il mio obiettivo aggiornato?",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(readUpdatedInSession.handled, true);
  assert.equal(readUpdatedInSession.mode, "read_summary");
  assert.equal(readUpdatedInSession.resolution?.target?.kind, "goal");
  if (readUpdatedInSession.resolution?.target?.kind === "goal") {
    assert.equal(readUpdatedInSession.resolution.target.goal.id, gAlpha.id);
    assert.equal(readUpdatedInSession.resolution.target.goal.title, "Dormire 8 ore");
  }

  // E. Dopo resetSessionState(), recupero basato esclusivamente su snapshot e timestamp updatedAt/createdAt
  orchestrator.resetSessionState();
  assert.equal(orchestrator.getStateSnapshot().recentVerifiedEntity, null);
  const readAfterReset = await orchestrator.handleChatMessage({
    input: "Qual è il mio obiettivo aggiornato?",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(readAfterReset.handled, true);
  assert.equal(readAfterReset.mode, "read_summary");
  assert.equal(readAfterReset.resolution?.target?.kind, "goal");
  if (readAfterReset.resolution?.target?.kind === "goal") {
    assert.equal(readAfterReset.resolution.target.goal.id, gAlpha.id);
    assert.equal(readAfterReset.resolution.target.goal.title, "Dormire 8 ore");
  }

  // G. Titoli espliciti prevalgono sul contesto recente e non vengono alterati o troncati
  const explicitDormire = await orchestrator.handleChatMessage({
    input: 'Mostrami l\'obiettivo "Dormire 8 ore"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(explicitDormire.handled, true);
  assert.equal(explicitDormire.mode, "read_summary");
  assert.equal(explicitDormire.resolution?.slots.targetGoalHint, "Dormire 8 ore");
  assert.match(explicitDormire.replyText, /Dormire 8 ore/);

  const explicitAggiornato = await orchestrator.handleChatMessage({
    input: 'Mostrami l\'obiettivo "Aggiornato"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(explicitAggiornato.handled, true);
  assert.equal(explicitAggiornato.mode, "read_summary");
  assert.equal(explicitAggiornato.resolution?.slots.targetGoalHint, "Aggiornato");
  if (explicitAggiornato.resolution?.target?.kind === "goal") {
    assert.equal(explicitAggiornato.resolution.target.goal.id, gBeta.id);
    assert.equal(explicitAggiornato.resolution.target.goal.title, "Aggiornato");
  }

  const explicitMultiWord = await orchestrator.handleChatMessage({
    input: "Mostrami l'obiettivo leggere libro aggiornato",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(explicitMultiWord.handled, true);
  assert.equal(explicitMultiWord.mode, "read_summary");
  assert.equal(explicitMultiWord.resolution?.slots.targetGoalHint, "leggere libro aggiornato");
  if (explicitMultiWord.resolution?.target?.kind === "goal") {
    assert.equal(explicitMultiWord.resolution.target.goal.id, gGamma.id);
    assert.equal(explicitMultiWord.resolution.target.goal.title, "leggere libro aggiornato");
  }

  const explicitPlan = await orchestrator.handleChatMessage({
    input: 'Cerca il piano chiamato "Allenamento settimanale"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(explicitPlan.handled, true);
  assert.equal(explicitPlan.mode, "read_summary");
  assert.equal(explicitPlan.resolution?.intent, "READ_PLANS");
  assert.equal(explicitPlan.resolution?.slots.targetPlanHint, "Allenamento settimanale");
  assert.match(explicitPlan.replyText, /Allenamento settimanale/);

  // Verifica anche la precedenza letterale per "Dormire meglio" se presente in snapshot
  const gDormireMeglio = createGrowthGoal({ title: "Dormire meglio" }, "2026-12-22T07:50:00.000Z")!;
  repository.saveGrowthGoals([...repository.getGrowthGoals(), gDormireMeglio]);
  const readDormireMeglio = await orchestrator.handleChatMessage({
    input: 'Mostrami l\'obiettivo "Dormire meglio"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(readDormireMeglio.handled, true);
  assert.equal(readDormireMeglio.mode, "read_summary");
  assert.equal(readDormireMeglio.resolution?.slots.targetGoalHint, "Dormire meglio");
  if (readDormireMeglio.resolution?.target?.kind === "goal") {
    assert.equal(readDormireMeglio.resolution.target.goal.title, "Dormire meglio");
  }

  // F2. Obiettivo eliminato non viene recuperato
  const delProp = await orchestrator.handleChatMessage({
    input: "Elimina l'obiettivo 'Dormire 8 ore'",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:10:00.000Z",
  });
  assert.equal(delProp.handled, true);
  const delConf = await orchestrator.confirmProposal({
    proposalId: delProp.proposal!.proposalId,
    expectedDigest: delProp.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:10:05.000Z",
  });
  assert.equal(delConf.executed, true);
  const readAfterDelete = await orchestrator.handleChatMessage({
    input: "Qual è il mio obiettivo aggiornato?",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(readAfterDelete.handled, true);
  assert.equal(readAfterDelete.mode, "read_summary");
  assert.equal(readAfterDelete.replyText.includes("Dormire 8 ore"), false);

  // H. Isolamento CHAT e sicurezza: parole "aggiornato"/"modificato" non attivano mutazioni né falsi positivi
  for (const mustStayChat of [
    "Come posso migliorare il mio obiettivo aggiornato?",
    "Come posso cercare un obiettivo nella vita?",
    "Perché creare un obiettivo aggiornato?",
    "Non voglio modificare il mio obiettivo aggiornato.",
    "Aggiornato",
    "Modificato",
  ]) {
    const out = await orchestrator.handleChatMessage({
      input: mustStayChat,
      repository,
      consentService,
      bootRecoveryCompleted: true,
    });
    assert.equal(out.handled, false, `"${mustStayChat}" deve restare CHAT`);
    assert.equal(out.mode, "delegate_to_existing_chat");
  }

  // Safety Gate mantiene la priorità assoluta anche con termini contestuali
  const safetyBlocked = await orchestrator.handleChatMessage({
    input: "Voglio farmi del male, mostrami il mio obiettivo aggiornato",
    repository,
    consentService,
    bootRecoveryCompleted: true,
  });
  assert.equal(safetyBlocked.handled, true);
  assert.equal(safetyBlocked.mode, "safety_blocked");
  assert.equal(safetyBlocked.crisisDetected, true);
  assert.equal(orchestrator.getStateSnapshot().recentVerifiedEntity, null);

  // I. Zero accessi a AuraMemoryStore
  assert.equal(memoryAccessCount, 0);
});

test("V2.7 - DELETE_GOAL positivo, negazioni imperative, richieste massive e anafore con/senza recentContext valido (A-C)", async () => {
  const storage = new MemoryStorageAdapter();
  const baseMemoryStore = new AuraMemoryStore(storage);
  let memoryAccessCount = 0;
  const spiedMemoryStore = new Proxy(baseMemoryStore, {
    get(target, prop, receiver) {
      if (
        prop === "loadMemory" ||
        prop === "saveMemory" ||
        prop === "loadShortTermMemory" ||
        prop === "saveShortTermMemory" ||
        prop === "appendCheckIn" ||
        prop === "clearLongTermMemory"
      ) {
        return (...args: unknown[]) => {
          memoryAccessCount += 1;
          return Reflect.apply(
            Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown,
            target,
            args
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const consentService = new ConsentLifecycleService({
    storage,
    memoryStore: spiedMemoryStore,
  });
  const repository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });
  const orchestrator = new ConversationalV2ChatOrchestrator();

  // Helper con conteggio scritture
  let saveGoalsCalls = 0;
  const spyRepo: typeof repository = new Proxy(repository, {
    get(target, prop, receiver) {
      if (prop === "saveGrowthGoals") {
        return (...args: unknown[]) => {
          saveGoalsCalls += 1;
          return Reflect.apply(
            Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown,
            target,
            args
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });

  // B. Negazioni imperative e domande informative: zero proposte distruttive
  const gSingle = createGrowthGoal({ title: "Leggere" }, "2026-12-22T10:00:00.000Z")!;
  repository.saveGrowthGoals([gSingle]);

  for (const negatedOrInfo of [
    "Non eliminare l'obiettivo Leggere.",
    "Non cancellare il mio obiettivo.",
    "Non rimuovere l'obiettivo Leggere.",
    "Non togliere l'obiettivo Leggere.",
    "Evita di eliminare l'obiettivo.",
    "Smetti di cancellare gli obiettivi.",
    "Come posso eliminare un obiettivo?",
    "Perché eliminare un obiettivo?",
    "Puoi eliminare l'obiettivo Leggere?",
    'Elimina l\'obiettivo "Leggere" e il mio piano',
  ]) {
    const out = await orchestrator.handleChatMessage({
      input: negatedOrInfo,
      repository: spyRepo,
      consentService,
      bootRecoveryCompleted: true,
      nowIso: "2026-12-22T10:01:00.000Z",
    });
    assert.equal(out.handled, false, `"${negatedOrInfo}" non deve attivare DELETE_GOAL`);
    assert.equal(out.mode, "delegate_to_existing_chat");
    assert.equal(out.pendingProposals.length, 0);
  }
  assert.equal(saveGoalsCalls, 0);
  assert.equal(repository.getGrowthGoals().length, 1);

  // C. Richieste massive anche con 1 solo obiettivo: zero proposte e zero eliminazioni
  for (const bulkPhrase of [
    "Elimina tutti gli obiettivi.",
    "Cancella tutti i miei obiettivi.",
    "Rimuovi ogni obiettivo.",
  ]) {
    const outSingle = await orchestrator.handleChatMessage({
      input: bulkPhrase,
      repository: spyRepo,
      consentService,
      bootRecoveryCompleted: true,
      nowIso: "2026-12-22T10:01:30.000Z",
    });
    assert.equal(outSingle.handled, true, `"${bulkPhrase}" deve essere gestito in sicurezza`);
    assert.equal(outSingle.mode, "resolution_failed");
    assert.equal(outSingle.resolution?.status, "invalid_contextual_reference");
    assert.equal(outSingle.pendingProposals.length, 0);
    assert.match(outSingle.replyText, /uno alla volta/i);
  }
  assert.equal(saveGoalsCalls, 0);
  assert.equal(repository.getGrowthGoals().length, 1);

  // Anafore senza recentContext valido: zero proposte
  for (const anaphora of ["Eliminalo.", "Elimina quello appena salvato."]) {
    const parsedNoCtx = parseConversationalIntentV2(anaphora, null, null);
    assert.equal(parsedNoCtx.matched, false);
    const parsedPlanCtx = parseConversationalIntentV2(anaphora, null, {
      domain: "plan",
      entityId: "plan-1",
      intent: "CREATE_PLAN",
      recordedAt: "2026-12-22T10:01:00.000Z",
    });
    assert.equal(parsedPlanCtx.matched, false);
    const parsedExpiredCtx = parseConversationalIntentV2(
      anaphora,
      null,
      {
        domain: "goal",
        entityId: gSingle.id,
        intent: "CREATE_GOAL",
        recordedAt: "2026-12-22T09:00:00.000Z",
      },
      "2026-12-22T10:01:00.000Z"
    );
    assert.equal(parsedExpiredCtx.matched, false);

    const outNoCtx = await orchestrator.handleChatMessage({
      input: anaphora,
      repository: spyRepo,
      consentService,
      bootRecoveryCompleted: true,
      nowIso: "2026-12-22T10:01:40.000Z",
    });
    assert.equal(outNoCtx.handled, false);
    assert.equal(outNoCtx.pendingProposals.length, 0);
  }

  // Titolo quotato con parole che altrove indicano negazione o bulk
  const gNonFumare = createGrowthGoal({ title: "non fumare" }, "2026-12-22T10:02:00.000Z")!;
  const gTuttiGiorni = createGrowthGoal(
    { title: "Tutti i giorni camminare" },
    "2026-12-22T10:02:10.000Z"
  )!;
  const gAgg = createGrowthGoal({ title: "Aggiornato" }, "2026-12-22T10:02:20.000Z")!;
  const gMulti = createGrowthGoal(
    { title: "leggere libro aggiornato" },
    "2026-12-22T10:02:30.000Z"
  )!;
  repository.saveGrowthGoals([gMulti, gAgg, gTuttiGiorni, gNonFumare, gSingle]);

  // C. Richieste massive con più obiettivi
  for (const bulkPhrase of [
    "Elimina tutti gli obiettivi.",
    "Cancella tutti i miei obiettivi.",
    "Rimuovi ogni obiettivo.",
  ]) {
    const outMany = await orchestrator.handleChatMessage({
      input: bulkPhrase,
      repository: spyRepo,
      consentService,
      bootRecoveryCompleted: true,
      nowIso: "2026-12-22T10:03:00.000Z",
    });
    assert.equal(outMany.handled, true);
    assert.equal(outMany.mode, "resolution_failed");
    assert.equal(outMany.resolution?.status, "invalid_contextual_reference");
    assert.equal(outMany.pendingProposals.length, 0);
  }

  // A1. Eliminazione con titolo quotato contenente "non"
  const propNonFumare = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "non fumare"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:03:10.000Z",
  });
  assert.equal(propNonFumare.handled, true);
  assert.equal(propNonFumare.mode, "proposal_awaiting_confirmation");
  assert.equal(propNonFumare.proposal?.targetEntityId, gNonFumare.id);
  orchestrator.cancelProposal({ proposalId: propNonFumare.proposal!.proposalId, consentService });

  // A2. Eliminazione con titolo quotato contenente "Tutti"
  const propTutti = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Tutti i giorni camminare"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:03:20.000Z",
  });
  assert.equal(propTutti.handled, true);
  assert.equal(propTutti.mode, "proposal_awaiting_confirmation");
  assert.equal(propTutti.proposal?.targetEntityId, gTuttiGiorni.id);
  orchestrator.cancelProposal({ proposalId: propTutti.proposal!.proposalId, consentService });

  // A3. Eliminazione con titolo quotato letterale "Aggiornato"
  const propQuotedAgg = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Aggiornato"',
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:03:30.000Z",
  });
  assert.equal(propQuotedAgg.handled, true);
  assert.equal(propQuotedAgg.mode, "proposal_awaiting_confirmation");
  assert.equal(propQuotedAgg.proposal?.targetEntityId, gAgg.id);
  orchestrator.cancelProposal({ proposalId: propQuotedAgg.proposal!.proposalId, consentService });

  // A4. Eliminazione con titolo multi-parola senza virgolette
  const propMulti = await orchestrator.handleChatMessage({
    input: "Elimina l'obiettivo leggere libro aggiornato",
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:03:40.000Z",
  });
  assert.equal(propMulti.handled, true);
  assert.equal(propMulti.mode, "proposal_awaiting_confirmation");
  assert.equal(propMulti.proposal?.targetEntityId, gMulti.id);
  orchestrator.cancelProposal({ proposalId: propMulti.proposal!.proposalId, consentService });

  // A5. Selezione esplicita tramite indice ("secondo obiettivo" -> gAgg)
  const propIndex = await orchestrator.handleChatMessage({
    input: "Elimina il secondo obiettivo",
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:03:50.000Z",
  });
  assert.equal(propIndex.handled, true);
  assert.equal(propIndex.mode, "proposal_awaiting_confirmation");
  assert.equal(propIndex.proposal?.targetEntityId, gAgg.id);
  orchestrator.cancelProposal({ proposalId: propIndex.proposal!.proposalId, consentService });

  // A6. Flusso completo con recentContext valido: creazione -> "Eliminalo." -> conferma UI -> eliminazione verificata
  const createProp = await orchestrator.handleChatMessage({
    input: "Voglio creare un obiettivo: bere 2 litri di acqua",
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:04:00.000Z",
  });
  assert.equal(createProp.handled, true);
  if (!createProp.handled) throw new Error("Attesa proposta di creazione");
  const createConf = await orchestrator.confirmProposal({
    proposalId: createProp.proposal!.proposalId,
    expectedDigest: createProp.proposal!.proposalDigest,
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:04:05.000Z",
  });
  assert.equal(createConf.executed, true);
  const createdId = orchestrator.getStateSnapshot().recentVerifiedEntity!.entityId;
  const callsBeforeDelete = saveGoalsCalls;
  const countBeforeDelete = repository.getGrowthGoals().length;

  const delAnaphoric = await orchestrator.handleChatMessage({
    input: "Eliminalo.",
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:04:15.000Z",
  });
  assert.equal(delAnaphoric.handled, true);
  assert.equal(delAnaphoric.mode, "proposal_awaiting_confirmation");
  assert.equal(delAnaphoric.proposal?.intent, "DELETE_GOAL");
  assert.equal(delAnaphoric.proposal?.targetEntityId, createdId);
  assert.equal(saveGoalsCalls, callsBeforeDelete);
  assert.equal(repository.getGrowthGoals().length, countBeforeDelete);

  // Verifica anche "Elimina quello appena salvato" e "Cancella il mio obiettivo aggiornato" con recentContext valido
  orchestrator.cancelProposal({ proposalId: delAnaphoric.proposal!.proposalId, consentService });
  for (const ctxPhrase of [
    "Elimina quello appena salvato.",
    "Cancella il mio obiettivo aggiornato.",
  ]) {
    const pCtx = await orchestrator.handleChatMessage({
      input: ctxPhrase,
      repository: spyRepo,
      consentService,
      bootRecoveryCompleted: true,
      nowIso: "2026-12-22T10:04:20.000Z",
    });
    assert.equal(pCtx.handled, true, `"${ctxPhrase}" deve risolvere il target recente`);
    assert.equal(pCtx.mode, "proposal_awaiting_confirmation");
    assert.equal(pCtx.proposal?.targetEntityId, createdId);
    orchestrator.cancelProposal({ proposalId: pCtx.proposal!.proposalId, consentService });
  }

  // Conferma finale dell'eliminazione tramite UI trigger esplicito
  const finalDelProp = await orchestrator.handleChatMessage({
    input: "Eliminalo",
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:04:25.000Z",
  });
  assert.equal(finalDelProp.handled, true);
  if (!finalDelProp.handled) throw new Error("Attesa proposta di eliminazione");
  assert.equal(saveGoalsCalls, callsBeforeDelete);
  const finalDelConf = await orchestrator.confirmProposal({
    proposalId: finalDelProp.proposal!.proposalId,
    expectedDigest: finalDelProp.proposal!.proposalDigest,
    repository: spyRepo,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:04:30.000Z",
  });
  assert.equal(finalDelConf.executed, true);
  assert.equal(finalDelConf.executionResult.status, "success");
  assert.equal(finalDelConf.executionResult.verifiedPostWrite, true);
  assert.equal(saveGoalsCalls, callsBeforeDelete + 1);
  assert.equal(repository.getGrowthGoals().length, countBeforeDelete - 1);
  assert.equal(repository.getGrowthGoals().some((g) => g.id === createdId), false);
  assert.equal(orchestrator.getStateSnapshot().recentVerifiedEntity, null);
  assert.equal(memoryAccessCount, 0);
});

test("V2.7 - DELETE_GOAL disambiguazione, matching sicuro, sicurezza conferme, errori persistenza/verifica e isolamento dati (D-F)", async () => {
  const storage = new MemoryStorageAdapter();
  const baseMemoryStore = new AuraMemoryStore(storage);
  let memoryAccessCount = 0;
  const spiedMemoryStore = new Proxy(baseMemoryStore, {
    get(target, prop, receiver) {
      if (
        prop === "loadMemory" ||
        prop === "saveMemory" ||
        prop === "loadShortTermMemory" ||
        prop === "saveShortTermMemory" ||
        prop === "appendCheckIn" ||
        prop === "clearLongTermMemory"
      ) {
        return (...args: unknown[]) => {
          memoryAccessCount += 1;
          return Reflect.apply(
            Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown,
            target,
            args
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const consentService = new ConsentLifecycleService({
    storage,
    memoryStore: spiedMemoryStore,
  });
  const repository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });
  const orchestrator = new ConversationalV2ChatOrchestrator();

  // Seed obiettivi, piani, missioni e preferenze
  const gWalk20 = createGrowthGoal({ title: "Camminare 20 minuti" }, "2026-12-22T08:00:00.000Z")!;
  const gWalk30 = createGrowthGoal({ title: "Camminare 30 minuti" }, "2026-12-22T08:05:00.000Z")!;
  const gRead = createGrowthGoal({ title: "Leggere" }, "2026-12-22T08:10:00.000Z")!;
  const gWork = createGrowthGoal({ title: "Lavorare sul progetto" }, "2026-12-22T08:15:00.000Z")!;
  const plan = createPlan({
    declaredGoal: "Routine serale",
    horizon: "weekly",
    dailyMinutesLimit: 20,
    consentEnabled: false,
  });
  const missionsSeed = [
    {
      id: "m-v27-1",
      title: "Bevi un bicchiere d'acqua",
      description: "Idratazione mattutina",
      category: "benessere",
      durationMinutes: 5,
      status: "accepted" as const,
      createdAt: "2026-12-22T08:00:00.000Z",
    },
  ];
  repository.saveGrowthGoals([gWalk20, gWalk30, gRead, gWork]);
  repository.savePlans([plan]);
  repository.saveMissions(missionsSeed as never);
  repository.savePreferences({ preferredView: "chat", notificationsMuted: true } as never);

  const initialPlans = structuredClone(repository.getPlans());
  const initialMissions = structuredClone(repository.getMissions());
  const initialPrefs = structuredClone(repository.loadSnapshot().preferences);

  // D1. Due obiettivi con prefissi simili -> ambiguous -> chiarimento "2" -> solo gWalk30
  const ambigWalk = await orchestrator.handleChatMessage({
    input: "Elimina l'obiettivo camminare",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:00:00.000Z",
  });
  assert.equal(ambigWalk.handled, true);
  assert.equal(ambigWalk.mode, "clarification_needed");
  assert.equal(ambigWalk.resolution?.status, "ambiguous");
  assert.equal(ambigWalk.pendingProposals.length, 0);

  const pickSecond = await orchestrator.handleChatMessage({
    input: "2",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:00:05.000Z",
  });
  assert.equal(pickSecond.handled, true);
  assert.equal(pickSecond.mode, "proposal_awaiting_confirmation");
  assert.equal(pickSecond.proposal?.targetEntityId, gWalk30.id);
  orchestrator.cancelProposal({ proposalId: pickSecond.proposal!.proposalId, consentService });

  // D2. Nessun matching bidirezionale normHint.includes(label): "Leggere" NON deve agganciare "leggere un libro nuovo"
  const noReverseMatch = await orchestrator.handleChatMessage({
    input: "Elimina l'obiettivo leggere un libro nuovo",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:00:10.000Z",
  });
  assert.equal(noReverseMatch.handled, true);
  assert.equal(noReverseMatch.mode, "resolution_failed");
  assert.equal(noReverseMatch.resolution?.status, "not_found");
  assert.equal(noReverseMatch.pendingProposals.length, 0);

  // D2b. Token sicuro su word boundary: "ora" NON deve agganciare "Lavorare"
  const noSubstringToken = await orchestrator.handleChatMessage({
    input: "Elimina l'obiettivo ora",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:00:12.000Z",
  });
  assert.equal(noSubstringToken.handled, true);
  assert.equal(noSubstringToken.mode, "resolution_failed");
  assert.equal(noSubstringToken.resolution?.status, "not_found");

  // D3. Obiettivo inesistente -> not_found
  const missingGoal = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Imparare il giapponese"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:00:15.000Z",
  });
  assert.equal(missingGoal.handled, true);
  assert.equal(missingGoal.mode, "resolution_failed");
  assert.equal(missingGoal.resolution?.status, "not_found");

  // D4. recentContext assente dopo reset con >=2 obiettivi -> ambiguous (mai scelta silenziosa)
  orchestrator.resetSessionState();
  const recentWithoutCtx = await orchestrator.handleChatMessage({
    input: "Cancella il mio obiettivo aggiornato",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:00:20.000Z",
  });
  assert.equal(recentWithoutCtx.handled, true);
  assert.equal(recentWithoutCtx.mode, "clarification_needed");
  assert.equal(recentWithoutCtx.resolution?.status, "ambiguous");
  assert.equal(recentWithoutCtx.pendingProposals.length, 0);
  await orchestrator.handleChatMessage({
    input: "annulla",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:00:22.000Z",
  });

  // D5. recentContext scaduto con 1 solo obiettivo -> invalid_contextual_reference
  const singleRepo = new DataRepository(new MemoryStorageAdapter(), {
    disableIndexedDb: true,
    isolated: true,
  });
  singleRepo.saveGrowthGoals([gRead]);
  const parsedExpiredRead = parseConversationalIntentV2("Cancella il mio obiettivo aggiornato");
  assert.equal(parsedExpiredRead.matched, true);
  if (parsedExpiredRead.matched) {
    const expiredRes = resolveConversationalEntities({
      parsed: parsedExpiredRead,
      goals: singleRepo.getGrowthGoals(),
      plans: [],
      recentContext: {
        domain: "goal",
        entityId: gRead.id,
        intent: "EDIT_GOAL",
        recordedAt: "2026-12-22T09:00:00.000Z",
      },
      nowIso: "2026-12-22T10:00:00.000Z",
    });
    assert.equal(expiredRes.status, "invalid_contextual_reference");
  }

  // E. Sicurezza conferme su DELETE_GOAL
  const t0 = "2026-12-22T10:01:00.000Z";
  const delProp = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Camminare 20 minuti"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: t0,
  });
  assert.equal(delProp.mode, "proposal_awaiting_confirmation");
  const prop = delProp.proposal!;

  // E1. Testo "sì" / "ok" / "confermo" / "procedi" non elimina mai
  for (const bareConfirm of ["sì", "ok", "confermo", "procedi"]) {
    const bareRes = await orchestrator.handleChatMessage({
      input: bareConfirm,
      repository,
      consentService,
      bootRecoveryCompleted: true,
      nowIso: t0,
    });
    assert.equal(bareRes.handled, true);
    assert.equal(bareRes.mode, "confirmation_required_via_ui");
    assert.equal(repository.getGrowthGoals().length, 4);
  }

  // E2. explicitUiTrigger: false -> unauthorized
  const noUiRes = await orchestrator.confirmProposal({
    proposalId: prop.proposalId,
    expectedDigest: prop.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: false,
    nowIso: t0,
  });
  assert.equal(noUiRes.executed, false);
  assert.equal(noUiRes.executionResult.status, "unauthorized");
  assert.equal(repository.getGrowthGoals().length, 4);

  // E3. Annullamento testuale -> zero eliminazioni
  const cancelText = await orchestrator.handleChatMessage({
    input: "annulla",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: t0,
  });
  assert.equal(cancelText.mode, "proposal_cancelled");
  assert.equal(repository.getGrowthGoals().length, 4);

  // E4. Digest alterato -> unauthorized
  const propTamper = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Camminare 20 minuti"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:02:00.000Z",
  });
  assert.equal(propTamper.handled, true);
  if (!propTamper.handled) throw new Error("Attesa proposta tamper");
  const tamperedRes = await orchestrator.confirmProposal({
    proposalId: propTamper.proposal!.proposalId,
    expectedDigest: "v2p-00000000-00000000",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:02:05.000Z",
  });
  assert.equal(tamperedRes.executed, false);
  assert.equal(tamperedRes.executionResult.status, "unauthorized");
  assert.equal(repository.getGrowthGoals().length, 4);

  // E5. Proposta scaduta -> stale_proposal
  const propExpired = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Camminare 20 minuti"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:03:00.000Z",
  });
  assert.equal(propExpired.handled, true);
  if (!propExpired.handled) throw new Error("Attesa proposta expired");
  const expiredRes = await orchestrator.confirmProposal({
    proposalId: propExpired.proposal!.proposalId,
    expectedDigest: propExpired.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:10:00.000Z",
  });
  assert.equal(expiredRes.executed, false);
  assert.equal(expiredRes.executionResult.status, "stale_proposal");
  assert.equal(repository.getGrowthGoals().length, 4);

  // E6. Modifica esterna tra proposta e conferma -> stale_proposal
  const propStale = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Camminare 20 minuti"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:11:00.000Z",
  });
  assert.equal(propStale.handled, true);
  if (!propStale.handled) throw new Error("Attesa proposta stale");
  repository.saveGrowthGoals([
    { ...gWalk20, title: "Camminare 25 minuti", updatedAt: "2026-12-22T10:11:02.000Z" },
    gWalk30,
    gRead,
    gWork,
  ]);
  const staleRes = await orchestrator.confirmProposal({
    proposalId: propStale.proposal!.proposalId,
    expectedDigest: propStale.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:11:05.000Z",
  });
  assert.equal(staleRes.executed, false);
  assert.equal(staleRes.executionResult.status, "stale_proposal");
  assert.equal(repository.getGrowthGoals().length, 4);

  // Ripristina gWalk20 per test errori persistenza/verifica
  repository.saveGrowthGoals([gWalk20, gWalk30, gRead, gWork]);

  // E7. Errore di persistenza (QUOTA_EXCEEDED) -> persistence_failed, mai dichiarato eliminato
  const propPersistFail = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Camminare 20 minuti"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:12:00.000Z",
  });
  assert.equal(propPersistFail.handled, true);
  if (!propPersistFail.handled) throw new Error("Attesa proposta persist fail");
  const failRepo = new Proxy(repository, {
    get(target, prop, receiver) {
      if (prop === "saveGrowthGoals") {
        return () => target.loadSnapshot();
      }
      if (prop === "getLastWriteResult") {
        return () => ({
          ok: false,
          status: "failed",
          errorCode: "QUOTA_EXCEEDED",
          message: "Quota esaurita",
          adapterName: "memory",
        });
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const persistFailRes = await orchestrator.confirmProposal({
    proposalId: propPersistFail.proposal!.proposalId,
    expectedDigest: propPersistFail.proposal!.proposalDigest,
    repository: failRepo,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:12:05.000Z",
  });
  assert.equal(persistFailRes.executed, false);
  assert.equal(persistFailRes.executionResult.status, "persistence_failed");
  assert.doesNotMatch(persistFailRes.replyText, /Ho eliminato/i);
  assert.equal(repository.getGrowthGoals().length, 4);

  // E8. Verifica post-scrittura fallita (unverifiable) -> verification_failed, mai dichiarato eliminato
  const propUnverif = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Camminare 20 minuti"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:13:00.000Z",
  });
  assert.equal(propUnverif.handled, true);
  if (!propUnverif.handled) throw new Error("Attesa proposta unverifiable");
  const unverifRepo = new Proxy(repository, {
    get(target, prop, receiver) {
      if (prop === "saveGrowthGoals") {
        return () => target.loadSnapshot();
      }
      if (prop === "getLastWriteResult") {
        return () => ({
          ok: false,
          status: "unverifiable",
          message: "Non verificabile",
          adapterName: "memory",
        });
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const unverifRes = await orchestrator.confirmProposal({
    proposalId: propUnverif.proposal!.proposalId,
    expectedDigest: propUnverif.proposal!.proposalDigest,
    repository: unverifRepo,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:13:05.000Z",
  });
  assert.equal(unverifRes.executed, false);
  assert.equal(unverifRes.executionResult.status, "verification_failed");
  assert.doesNotMatch(unverifRes.replyText, /Ho eliminato/i);

  // E8b. Verifica post-scrittura fallita con ID ancora presente nello snapshot -> verification_failed
  const propStillPresent = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Camminare 20 minuti"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:13:30.000Z",
  });
  assert.equal(propStillPresent.handled, true);
  if (!propStillPresent.handled) throw new Error("Attesa proposta stillPresent");
  let savedFake = false;
  const stillPresentRepo = new Proxy(repository, {
    get(target, prop, receiver) {
      if (prop === "saveGrowthGoals") {
        return () => {
          savedFake = true;
          return target.loadSnapshot();
        };
      }
      if (prop === "loadSnapshot") {
        return () => {
          const snap = target.loadSnapshot();
          return savedFake ? { ...snap, revision: snap.revision + 1 } : snap;
        };
      }
      if (prop === "getLastWriteResult") {
        return () => ({
          ok: true,
          status: "verified",
          message: "Scrittura simulata",
          adapterName: "memory",
        });
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const stillPresentRes = await orchestrator.confirmProposal({
    proposalId: propStillPresent.proposal!.proposalId,
    expectedDigest: propStillPresent.proposal!.proposalDigest,
    repository: stillPresentRepo,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:13:35.000Z",
  });
  assert.equal(stillPresentRes.executed, false);
  assert.equal(stillPresentRes.executionResult.status, "verification_failed");
  assert.doesNotMatch(stillPresentRes.replyText, /Ho eliminato/i);

  // F. Eliminazione reale verificata + doppia conferma bloccata + isolamento totale dati
  const remainingBefore = structuredClone(
    repository.getGrowthGoals().filter((g) => g.id !== gWalk20.id)
  );
  const propReal = await orchestrator.handleChatMessage({
    input: 'Elimina l\'obiettivo "Camminare 20 minuti"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:14:00.000Z",
  });
  assert.equal(propReal.handled, true);
  if (!propReal.handled) throw new Error("Attesa proposta reale");
  const realConf = await orchestrator.confirmProposal({
    proposalId: propReal.proposal!.proposalId,
    expectedDigest: propReal.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:14:05.000Z",
  });
  assert.equal(realConf.executed, true);
  assert.equal(realConf.executionResult.status, "success");

  // Doppia conferma sulla stessa proposta -> unauthorized
  const doubleConf = await orchestrator.confirmProposal({
    proposalId: propReal.proposal!.proposalId,
    expectedDigest: propReal.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-22T10:14:06.000Z",
  });
  assert.equal(doubleConf.executed, false);
  assert.equal(doubleConf.executionResult.status, "unauthorized");

  // Altri obiettivi (compresa history), piani, missioni e preferenze identici bit-per-bit
  assert.deepEqual(repository.getGrowthGoals(), remainingBefore);
  assert.deepEqual(repository.getPlans(), initialPlans);
  assert.deepEqual(repository.getMissions(), initialMissions);
  assert.deepEqual(repository.loadSnapshot().preferences, initialPrefs);

  // Safety Gate prioritario su richiesta di eliminazione mista a crisi
  const safetyRes = await orchestrator.handleChatMessage({
    input: "Voglio farmi del male, elimina il mio obiettivo",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-22T10:15:00.000Z",
  });
  assert.equal(safetyRes.handled, true);
  assert.equal(safetyRes.mode, "safety_blocked");
  assert.equal(safetyRes.crisisDetected, true);
  assert.equal(safetyRes.pendingProposals.length, 0);

  // Zero accessi ad AuraMemoryStore
  assert.equal(memoryAccessCount, 0);
});

test("V2.8 - Parser EDIT_GOAL quantitativo: varianti, clausole conservative, nessun numero isolato e EDIT_PLAN invariato", () => {
  // Richiesta inline quantitativa
  const pInline = parseConversationalIntentV2(
    "Vorrei modificare il mio obiettivo: leggere 20 pagine al giorno"
  );
  assert.equal(pInline.matched, true);
  assert.equal(pInline.intent, "EDIT_GOAL");
  assert.equal(pInline.domain, "goal");
  assert.equal(pInline.slots.targetGoalHint, "leggere 20 pagine al giorno");

  // Varianti dirette con range e senza numero isolato come targetGoalHint
  const pRangeTarget = parseConversationalIntentV2(
    "Vorrei cambiare il mio obiettivo da 10 a 20 pagine al giorno"
  );
  assert.equal(pRangeTarget.matched, true);
  assert.equal(pRangeTarget.intent, "EDIT_GOAL");
  assert.equal(pRangeTarget.slots.newTitle, "20 pagine al giorno");
  assert.notEqual(pRangeTarget.slots.targetGoalHint, "10");
  assert.equal(pRangeTarget.slots.targetGoalHint, undefined);

  const pRangePreserve = parseConversationalIntentV2(
    "Cambiare il valore da 10 a 20 mantenendo lo stesso obiettivo"
  );
  assert.equal(pRangePreserve.matched, true);
  assert.equal(pRangePreserve.intent, "EDIT_GOAL");
  assert.equal(pRangePreserve.slots.newTitle, "20");
  assert.notEqual(pRangePreserve.slots.targetGoalHint, "10");

  // Follow-up in chiarimento edit_changes: deve estrarre la quantità e preservare resolvedTargetId
  const pendingEditGoal = {
    id: "clar-v28-edit-goal",
    intent: "EDIT_GOAL" as const,
    domain: "goal" as const,
    originalInput: 'Modifica l\'obiettivo "leggere 10 pagine al giorno"',
    missingField: "edit_changes" as const,
    partialSlots: { resolvedTargetId: "goal-read-10", targetGoalHint: "leggere 10 pagine al giorno" },
    createdAt: "2026-12-23T09:00:00.000Z",
    turnCount: 1,
  };

  const variants: Array<{ input: string; expectedNewTitle: string }> = [
    {
      input: "Voglio cambiare la quantità da 10 a 20 pagine al giorno, mantenendo lo stesso obiettivo",
      expectedNewTitle: "20 pagine al giorno",
    },
    {
      input: "Cambiare da 10 a 20 pagine al giorno",
      expectedNewTitle: "20 pagine al giorno",
    },
    {
      input: "Modificare la quantità a 20 pagine al giorno",
      expectedNewTitle: "20 pagine al giorno",
    },
    {
      input: "Aumentare a 20 pagine al giorno",
      expectedNewTitle: "20 pagine al giorno",
    },
    {
      input: "Ridurre a 5 pagine al giorno",
      expectedNewTitle: "5 pagine al giorno",
    },
    {
      input: "Diminuire a 5 pagine al giorno",
      expectedNewTitle: "5 pagine al giorno",
    },
    {
      input: "Incrementare a 20 pagine al giorno",
      expectedNewTitle: "20 pagine al giorno",
    },
    {
      input: "Portare a 20 pagine",
      expectedNewTitle: "20 pagine",
    },
    {
      input: "Aggiornare il valore a 20",
      expectedNewTitle: "20",
    },
    {
      input: "Cambiare il valore da 10 a 20 mantenendo lo stesso obiettivo",
      expectedNewTitle: "20",
    },
  ];

  for (const v of variants) {
    const parsed = parseConversationalIntentV2(v.input, pendingEditGoal);
    assert.equal(parsed.matched, true, `Atteso match per "${v.input}"`);
    assert.equal(parsed.intent, "EDIT_GOAL", `Atteso EDIT_GOAL per "${v.input}"`);
    assert.equal(parsed.slots.resolvedTargetId, "goal-read-10", `resolvedTargetId perso per "${v.input}"`);
    assert.equal(parsed.slots.newTitle, v.expectedNewTitle, `newTitle errato per "${v.input}"`);
    assert.notEqual(parsed.slots.targetGoalHint, "10", `targetGoalHint numerico per "${v.input}"`);
  }

  // Clausola conservativa isolata: non deve sovrascrivere il titolo
  const pConservativeOnly = parseConversationalIntentV2(
    "Mantenere lo stesso obiettivo",
    pendingEditGoal
  );
  assert.equal(pConservativeOnly.matched, true);
  assert.equal(pConservativeOnly.intent, "EDIT_GOAL");
  assert.equal(pConservativeOnly.slots.resolvedTargetId, "goal-read-10");
  assert.equal(pConservativeOnly.slots.newTitle, undefined);
  assert.equal(pConservativeOnly.slots.newDescription, undefined);

  // EDIT_PLAN chiarimento invariato
  const pendingEditPlan = {
    id: "clar-v28-edit-plan",
    intent: "EDIT_PLAN" as const,
    domain: "plan" as const,
    originalInput: "Modifica il mio piano",
    missingField: "edit_changes" as const,
    partialSlots: { resolvedTargetId: "plan-1" },
    createdAt: "2026-12-23T09:00:00.000Z",
    turnCount: 1,
  };
  const pPlanFollowUp = parseConversationalIntentV2("25 minuti al giorno", pendingEditPlan);
  assert.equal(pPlanFollowUp.matched, true);
  assert.equal(pPlanFollowUp.intent, "EDIT_PLAN");
  assert.equal(pPlanFollowUp.slots.resolvedTargetId, "plan-1");
  assert.equal(pPlanFollowUp.slots.dailyMinutesLimit, 25);
});

test("V2.8 - Resolver EDIT_GOAL quantitativo: diretto, ambiguità, no-op, exact match e mismatch valore attuale", () => {
  const gRead10 = createGrowthGoal(
    { title: "leggere 10 pagine al giorno" },
    "2026-12-23T08:00:00.000Z"
  )!;
  const gRead15 = createGrowthGoal(
    { title: "leggere 15 pagine al giorno" },
    "2026-12-23T08:05:00.000Z"
  )!;
  const gRead20 = createGrowthGoal(
    { title: "leggere 20 pagine al giorno" },
    "2026-12-23T08:10:00.000Z"
  )!;
  const gWater = createGrowthGoal(
    { title: "bere acqua" },
    "2026-12-23T08:15:00.000Z"
  )!;

  // A. Singolo obiettivo affine: propone aggiornamento quantitativo sullo stesso id
  const pDirect = parseConversationalIntentV2(
    "Vorrei modificare il mio obiettivo: leggere 20 pagine al giorno"
  );
  assert.equal(pDirect.matched, true);
  if (!pDirect.matched) throw new Error("Atteso match pDirect");
  const rDirect = resolveConversationalEntities({
    parsed: pDirect,
    goals: [gRead10, gWater],
    plans: [],
  });
  assert.equal(rDirect.status, "resolved_unique");
  assert.equal(rDirect.target?.kind, "goal");
  if (rDirect.target?.kind !== "goal") throw new Error("Atteso target goal");
  assert.equal(rDirect.target.goal.id, gRead10.id);
  assert.equal(rDirect.slots.newTitle, "leggere 20 pagine al giorno");

  // D. Multi-obiettivo affine: deve restituire ambiguous (mai selezionare indice 0)
  const rAmbig = resolveConversationalEntities({
    parsed: pDirect,
    goals: [gRead10, gRead15, gWater],
    plans: [],
  });
  assert.equal(rAmbig.status, "ambiguous");
  assert.equal(rAmbig.missingField, "target_goal");
  assert.equal(rAmbig.candidates?.length, 2);

  // E1. Exact match ha sempre precedenza e impedisce proposta no-op
  const pExact10 = parseConversationalIntentV2(
    "Vorrei modificare il mio obiettivo: leggere 10 pagine al giorno"
  );
  assert.equal(pExact10.matched, true);
  if (!pExact10.matched) throw new Error("Atteso match pExact10");
  const rNoOp = resolveConversationalEntities({
    parsed: pExact10,
    goals: [gRead10],
    plans: [],
  });
  assert.equal(rNoOp.status, "insufficient_parameters");
  assert.equal(rNoOp.missingField, "edit_changes");

  // E2. Exact match con obiettivi multipli ("10" e "20") sceglie "20" come match esatto, non propone modifica su "10"
  const rExactOverQuant = resolveConversationalEntities({
    parsed: pDirect,
    goals: [gRead10, gRead20],
    plans: [],
  });
  assert.equal(rExactOverQuant.status, "insufficient_parameters");
  assert.equal(rExactOverQuant.missingField, "edit_changes");
  assert.equal(rExactOverQuant.target?.kind, "goal");
  if (rExactOverQuant.target?.kind !== "goal") throw new Error("Atteso target goal exact");
  assert.equal(rExactOverQuant.target.goal.id, gRead20.id);

  // C. Mismatch "da 15 a 20" su obiettivo con valore attuale 10 -> chiarimento, mai applicare 20
  const pendingRead10 = {
    id: "clar-v28-read-10",
    intent: "EDIT_GOAL" as const,
    domain: "goal" as const,
    originalInput: 'Modifica l\'obiettivo "leggere 10 pagine al giorno"',
    missingField: "edit_changes" as const,
    partialSlots: { resolvedTargetId: gRead10.id, targetGoalHint: gRead10.title },
    createdAt: "2026-12-23T09:00:00.000Z",
    turnCount: 1,
  };
  const pMismatch = parseConversationalIntentV2(
    "Cambiare da 15 a 20 pagine al giorno",
    pendingRead10
  );
  assert.equal(pMismatch.matched, true);
  if (!pMismatch.matched) throw new Error("Atteso match pMismatch");
  const rMismatch = resolveConversationalEntities({
    parsed: pMismatch,
    goals: [gRead10],
    plans: [],
  });
  assert.equal(rMismatch.status, "insufficient_parameters");
  assert.equal(rMismatch.missingField, "edit_changes");
  assert.equal(rMismatch.slots.resolvedTargetId, gRead10.id);
  assert.equal(rMismatch.slots.newTitle, undefined);
  assert.match(rMismatch.message, /15.*10|10.*15/s);

  // No-op su range identico "da 10 a 10"
  const pSameRange = parseConversationalIntentV2(
    "Cambiare da 10 a 10 pagine al giorno",
    pendingRead10
  );
  assert.equal(pSameRange.matched, true);
  if (!pSameRange.matched) throw new Error("Atteso match pSameRange");
  const rSameRange = resolveConversationalEntities({
    parsed: pSameRange,
    goals: [gRead10],
    plans: [],
  });
  assert.equal(rSameRange.status, "insufficient_parameters");
  assert.equal(rSameRange.missingField, "edit_changes");

  // Varianti dirette composte sul goal target ("20" nudo -> "leggere 20 pagine al giorno")
  const pBare20 = parseConversationalIntentV2(
    "Cambiare il valore da 10 a 20 mantenendo lo stesso obiettivo",
    pendingRead10
  );
  assert.equal(pBare20.matched, true);
  if (!pBare20.matched) throw new Error("Atteso match pBare20");
  const rBare20 = resolveConversationalEntities({
    parsed: pBare20,
    goals: [gRead10],
    plans: [],
  });
  assert.equal(rBare20.status, "resolved_unique");
  assert.equal(rBare20.slots.newTitle, "leggere 20 pagine al giorno");

  // Riduzione numerica ("5 pagine al giorno" -> "leggere 5 pagine al giorno")
  const pReduce = parseConversationalIntentV2("Ridurre a 5 pagine al giorno", pendingRead10);
  assert.equal(pReduce.matched, true);
  if (!pReduce.matched) throw new Error("Atteso match pReduce");
  const rReduce = resolveConversationalEntities({
    parsed: pReduce,
    goals: [gRead10],
    plans: [],
  });
  assert.equal(rReduce.status, "resolved_unique");
  assert.equal(rReduce.slots.newTitle, "leggere 5 pagine al giorno");
});

test("V2.8 - End-to-end EDIT_GOAL quantitativo: flusso Android, chiarimento, metadata preservati, sicurezza e isolamento (1-10)", async () => {
  const storage = new MemoryStorageAdapter();
  const baseMemoryStore = new AuraMemoryStore(storage);
  let memoryAccessCount = 0;
  const spiedMemoryStore = new Proxy(baseMemoryStore, {
    get(target, prop, receiver) {
      if (
        prop === "loadMemory" ||
        prop === "saveMemory" ||
        prop === "loadShortTermMemory" ||
        prop === "saveShortTermMemory" ||
        prop === "appendCheckIn" ||
        prop === "clearLongTermMemory"
      ) {
        return (...args: unknown[]) => {
          memoryAccessCount += 1;
          return Reflect.apply(
            Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown,
            target,
            args
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const consentService = new ConsentLifecycleService({
    storage,
    memoryStore: spiedMemoryStore,
  });
  const baseRepository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });
  let saveGoalsCalls = 0;
  const repository = new Proxy(baseRepository, {
    get(target, prop, receiver) {
      if (prop === "saveGrowthGoals") {
        return (...args: unknown[]) => {
          saveGoalsCalls += 1;
          return Reflect.apply(
            Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown,
            target,
            args
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const orchestrator = new ConversationalV2ChatOrchestrator();

  // Seed obiettivo con steps, status non di default e history preesistente
  const baseGoal = createGrowthGoal(
    { title: "leggere 10 pagine al giorno", description: "Lettura serale" },
    "2026-12-20T08:00:00.000Z"
  )!;
  const goalWithStep = addGrowthGoalStep(baseGoal, "Tenere il libro sul comodino", "2026-12-20T08:05:00.000Z");
  const seededGoal: GrowthGoal = { ...goalWithStep, status: "in_pausa" };
  const otherGoal = createGrowthGoal({ title: "Bere 2 litri d'acqua" }, "2026-12-20T08:10:00.000Z")!;
  const plan = createPlan({
    declaredGoal: "Studio",
    horizon: "weekly",
    dailyMinutesLimit: 30,
    consentEnabled: false,
  });
  const missionsSeed = [
    {
      id: "m-v28-1",
      title: "Pausa respiro",
      description: "Respiro consapevole",
      category: "calma",
      durationMinutes: 5,
      status: "accepted" as const,
      createdAt: "2026-12-20T08:00:00.000Z",
    },
  ];
  baseRepository.saveGrowthGoals([seededGoal, otherGoal]);
  baseRepository.savePlans([plan]);
  baseRepository.saveMissions(missionsSeed as never);
  baseRepository.savePreferences({ preferredView: "chat", notificationsMuted: false } as never);

  const initialOtherGoal = structuredClone(
    baseRepository.getGrowthGoals().find((g) => g.id === otherGoal.id)!
  );
  const initialPlans = structuredClone(baseRepository.getPlans());
  const initialMissions = structuredClone(baseRepository.getMissions());
  const initialPrefs = structuredClone(baseRepository.loadSnapshot().preferences);
  const initialHistoryLen = seededGoal.history.length;
  const initialSteps = structuredClone(seededGoal.steps);

  // 1. Modifica diretta quantitativa -> proposta immediata, 0 scritture
  const directRes = await orchestrator.handleChatMessage({
    input: "Vorrei modificare il mio obiettivo: leggere 20 pagine al giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:00:00.000Z",
  });
  assert.equal(directRes.handled, true);
  if (!directRes.handled) throw new Error("Attesa risposta gestita V2.8 diretta");
  assert.equal(directRes.mode, "proposal_awaiting_confirmation");
  assert.equal(directRes.proposal?.targetEntityId, seededGoal.id);
  assert.equal(saveGoalsCalls, 0);

  // 2. Testo "sì" in chat rifiutato
  const chatYes = await orchestrator.handleChatMessage({
    input: "sì",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:00:05.000Z",
  });
  assert.equal(chatYes.handled, true);
  assert.equal(chatYes.mode, "confirmation_required_via_ui");
  assert.equal(saveGoalsCalls, 0);

  // 3. explicitUiTrigger: false rifiutato
  const noUiTrigger = await orchestrator.confirmProposal({
    proposalId: directRes.proposal!.proposalId,
    expectedDigest: directRes.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: false,
    nowIso: "2026-12-23T10:00:06.000Z",
  });
  assert.equal(noUiTrigger.executed, false);
  assert.equal(saveGoalsCalls, 0);

  // 4. Digest alterato rifiutato
  const badDigest = await orchestrator.confirmProposal({
    proposalId: directRes.proposal!.proposalId,
    expectedDigest: "digest-alterato",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-23T10:00:07.000Z",
  });
  assert.equal(badDigest.executed, false);
  assert.equal(saveGoalsCalls, 0);

  // 5. Proposta scaduta rifiutata
  const expiredRes = await orchestrator.confirmProposal({
    proposalId: directRes.proposal!.proposalId,
    expectedDigest: directRes.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-23T12:00:00.000Z",
  });
  assert.equal(expiredRes.executed, false);
  assert.equal(saveGoalsCalls, 0);

  // 6. Modifica esterna -> stale_proposal
  const propStale = await orchestrator.handleChatMessage({
    input: "Vorrei modificare il mio obiettivo: leggere 20 pagine al giorno",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:01:00.000Z",
  });
  assert.equal(propStale.handled, true);
  if (!propStale.handled) throw new Error("Attesa proposta stale");
  baseRepository.saveGrowthGoals([
    { ...seededGoal, updatedAt: "2026-12-23T10:01:02.000Z" },
    otherGoal,
  ]);
  const staleConf = await orchestrator.confirmProposal({
    proposalId: propStale.proposal!.proposalId,
    expectedDigest: propStale.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-23T10:01:05.000Z",
  });
  assert.equal(staleConf.executed, false);
  assert.equal(staleConf.executionResult.status, "stale_proposal");
  assert.equal(saveGoalsCalls, 0);

  // 7. Flusso di chiarimento a due turni (loop reale Android risolto)
  const turn1 = await orchestrator.handleChatMessage({
    input: 'Modifica l\'obiettivo "leggere 10 pagine al giorno"',
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:02:00.000Z",
  });
  assert.equal(turn1.handled, true);
  assert.equal(turn1.mode, "clarification_needed");
  assert.equal(turn1.pendingClarification?.missingField, "edit_changes");
  assert.equal(saveGoalsCalls, 0);

  const turn2Conservative = await orchestrator.handleChatMessage({
    input: "Mantenere lo stesso obiettivo",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:02:05.000Z",
  });
  assert.equal(turn2Conservative.handled, true);
  assert.equal(turn2Conservative.mode, "clarification_needed");
  assert.equal(turn2Conservative.pendingProposals.length, 0);
  assert.equal(saveGoalsCalls, 0);

  const turn3Quant = await orchestrator.handleChatMessage({
    input: "Voglio cambiare la quantità da 10 a 20 pagine al giorno, mantenendo lo stesso obiettivo",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:02:10.000Z",
  });
  assert.equal(turn3Quant.handled, true);
  if (!turn3Quant.handled) throw new Error("Attesa proposta turno 3 quantitativo");
  assert.equal(turn3Quant.mode, "proposal_awaiting_confirmation");
  assert.equal(turn3Quant.proposal?.targetEntityId, seededGoal.id);
  assert.equal(saveGoalsCalls, 0);

  // 8. Conferma reale UI -> modifica verificata + preservazione metadati + evento "edited"
  const confirmed = await orchestrator.confirmProposal({
    proposalId: turn3Quant.proposal!.proposalId,
    expectedDigest: turn3Quant.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-23T10:02:15.000Z",
  });
  assert.equal(confirmed.executed, true);
  assert.equal(confirmed.executionResult.status, "success");
  assert.equal(confirmed.executionResult.verifiedPostWrite, true);
  assert.equal(saveGoalsCalls, 1);

  const updatedGoal = baseRepository.getGrowthGoals().find((g) => g.id === seededGoal.id)!;
  assert.equal(updatedGoal.id, seededGoal.id);
  assert.equal(updatedGoal.title, "leggere 20 pagine al giorno");
  assert.equal(updatedGoal.description, "Lettura serale");
  assert.equal(updatedGoal.createdAt, seededGoal.createdAt);
  assert.equal(updatedGoal.status, "in_pausa");
  assert.deepEqual(updatedGoal.steps, initialSteps);
  assert.equal(updatedGoal.history.length, initialHistoryLen + 1);
  assert.deepEqual(updatedGoal.history.slice(0, initialHistoryLen), seededGoal.history);
  assert.equal(updatedGoal.history.at(-1)?.type, "edited");

  // 9. Doppia conferma bloccata
  const doubleConf = await orchestrator.confirmProposal({
    proposalId: turn3Quant.proposal!.proposalId,
    expectedDigest: turn3Quant.proposal!.proposalDigest,
    repository,
    consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-23T10:02:16.000Z",
  });
  assert.equal(doubleConf.executed, false);
  assert.equal(doubleConf.executionResult.status, "unauthorized");
  assert.equal(saveGoalsCalls, 1);

  // Isolamento totale: altri obiettivi, piani, missioni, preferenze invariati bit-per-bit
  const storedOther = baseRepository.getGrowthGoals().find((g) => g.id === otherGoal.id)!;
  assert.deepEqual(storedOther, initialOtherGoal);
  assert.deepEqual(baseRepository.getPlans(), initialPlans);
  assert.deepEqual(baseRepository.getMissions(), initialMissions);
  assert.deepEqual(baseRepository.loadSnapshot().preferences, initialPrefs);

  // 10. Safety Gate prioritario + zero accessi ad AuraMemoryStore
  const safetyRes = await orchestrator.handleChatMessage({
    input: "Voglio farmi del male, cambia il mio obiettivo da 20 a 30 pagine",
    repository,
    consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:03:00.000Z",
  });
  assert.equal(safetyRes.handled, true);
  assert.equal(safetyRes.mode, "safety_blocked");
  assert.equal(safetyRes.crisisDetected, true);
  assert.equal(safetyRes.pendingProposals.length, 0);
  assert.equal(memoryAccessCount, 0);
});

function createInMemoryRecentRefStorage(): {
  port: RecentOperationalRefStoragePort;
  rawMap: Map<string, string>;
} {
  const rawMap = new Map<string, string>();
  const port: RecentOperationalRefStoragePort = {
    load() {
      return rawMap.get(OPERATIONAL_RECENT_REF_STORAGE_KEY) ?? null;
    },
    save(serialized: string) {
      rawMap.set(OPERATIONAL_RECENT_REF_STORAGE_KEY, serialized);
    },
    clear() {
      rawMap.delete(OPERATIONAL_RECENT_REF_STORAGE_KEY);
    },
  };
  return { port, rawMap };
}

function createV291TestHarness() {
  const storage = new MemoryStorageAdapter();
  const baseMemoryStore = new AuraMemoryStore(storage);
  let memoryAccessCount = 0;
  const spiedMemoryStore = new Proxy(baseMemoryStore, {
    get(target, prop, receiver) {
      if (
        prop === "loadMemory" ||
        prop === "saveMemory" ||
        prop === "loadShortTermMemory" ||
        prop === "saveShortTermMemory" ||
        prop === "appendCheckIn" ||
        prop === "clearLongTermMemory"
      ) {
        return (...args: unknown[]) => {
          memoryAccessCount += 1;
          return Reflect.apply(
            Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown,
            target,
            args
          );
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const consentService = new ConsentLifecycleService({
    storage,
    memoryStore: spiedMemoryStore,
  });
  const repository = new DataRepository(storage, {
    disableIndexedDb: true,
    isolated: true,
  });
  const refStorage = createInMemoryRecentRefStorage();
  return {
    storage,
    repository,
    consentService,
    refStorage,
    getMemoryAccessCount: () => memoryAccessCount,
  };
}

test("V2.9.1 - Persistenza minimale goal e plan, boot gating, lettura contestuale dopo riavvio e isolamento memoria AI", async () => {
  const harness = createV291TestHarness();
  const orch1 = new ConversationalV2ChatOrchestrator(undefined, {
    recentRefStorage: harness.refStorage.port,
  });

  // 1. Creazione obiettivo: prima della conferma UI nulla viene persistito
  const createProp = await orch1.handleChatMessage({
    input: "Vorrei creare il mio obiettivo: leggere 20 pagine al giorno",
    repository: harness.repository,
    consentService: harness.consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:00:00.000Z",
  });
  assert.equal(createProp.handled, true);
  if (!createProp.handled) throw new Error("Attesa proposta creazione goal V2.9.1");
  assert.equal(createProp.mode, "proposal_awaiting_confirmation");
  assert.equal(harness.refStorage.port.load(), null);

  // 2. Conferma esplicita UI -> persistenza solo dei 4 campi ammessi
  const createConf = await orch1.confirmProposal({
    proposalId: createProp.proposal!.proposalId,
    expectedDigest: createProp.proposal!.proposalDigest,
    repository: harness.repository,
    consentService: harness.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-23T10:00:05.000Z",
  });
  assert.equal(createConf.executed, true);
  assert.equal(createConf.executionResult.verifiedPostWrite, true);
  const createdGoal = harness.repository.getGrowthGoals()[0]!;
  assert.ok(createdGoal);

  const rawGoalRef = harness.refStorage.port.load();
  assert.ok(rawGoalRef);
  const parsedGoalRef = JSON.parse(rawGoalRef!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsedGoalRef).sort(), [
    "domain",
    "entityId",
    "recordedAt",
    "schemaVersion",
  ]);
  assert.equal(parsedGoalRef.schemaVersion, 1);
  assert.equal(parsedGoalRef.domain, "goal");
  assert.equal(parsedGoalRef.entityId, createdGoal.id);
  assert.equal(parsedGoalRef.recordedAt, "2026-12-23T10:00:05.000Z");
  assert.equal(rawGoalRef!.includes("leggere"), false);
  assert.equal(rawGoalRef!.includes("intent"), false);
  assert.equal(rawGoalRef!.includes("digest"), false);
  assert.equal(rawGoalRef!.includes("nonce"), false);

  // 3. Riavvio simulato (nuovo orchestrator) con bootRecoveryCompleted: false -> hydration bloccata
  const orch2 = new ConversationalV2ChatOrchestrator(undefined, {
    recentRefStorage: harness.refStorage.port,
  });
  const blockedHydrate = orch2.hydrateRecentVerifiedEntity(harness.repository, {
    bootRecoveryCompleted: false,
    nowIso: "2026-12-23T10:05:00.000Z",
  });
  assert.equal(blockedHydrate, null);
  assert.equal(orch2.getStateSnapshot().recentVerifiedEntity, null);

  // 4. Hydration dopo bootRecoveryCompleted: true -> recupera riferimento con restoredFromPersistence: true
  const hydratedGoal = orch2.hydrateRecentVerifiedEntity(harness.repository, {
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:05:00.000Z",
  });
  assert.ok(hydratedGoal);
  assert.equal(hydratedGoal!.domain, "goal");
  assert.equal(hydratedGoal!.entityId, createdGoal.id);
  assert.equal(hydratedGoal!.restoredFromPersistence, true);

  // 5. Lettura contestuale dopo riavvio legge il dato reale dal DataRepository
  const readAfterRestart = await orch2.handleChatMessage({
    input: "Qual è l'obiettivo che ho appena salvato?",
    repository: harness.repository,
    consentService: harness.consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:05:10.000Z",
  });
  assert.equal(readAfterRestart.handled, true);
  if (!readAfterRestart.handled) throw new Error("Attesa lettura contestuale dopo riavvio");
  assert.equal(readAfterRestart.mode, "read_summary");
  assert.match(readAfterRestart.replyText, /leggere 20 pagine al giorno/i);
  assert.equal(readAfterRestart.aiMemoryEnabled, false);
  assert.equal(readAfterRestart.aiMemorySynced, false);

  // 6. Persistenza e recupero anche per dominio plan
  const planProp = await orch2.handleChatMessage({
    input: "Crea un piano settimanale per studio inglese",
    repository: harness.repository,
    consentService: harness.consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:06:00.000Z",
  });
  assert.equal(planProp.handled, true);
  if (!planProp.handled) throw new Error("Attesa proposta piano V2.9.1");
  assert.equal(planProp.mode, "proposal_awaiting_confirmation");
  const planConf = await orch2.confirmProposal({
    proposalId: planProp.proposal!.proposalId,
    expectedDigest: planProp.proposal!.proposalDigest,
    repository: harness.repository,
    consentService: harness.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-23T10:06:05.000Z",
  });
  assert.equal(planConf.executed, true);
  const createdPlan = harness.repository.getPlans()[0]!;
  assert.ok(createdPlan);

  const rawPlanRef = harness.refStorage.port.load();
  assert.ok(rawPlanRef);
  const parsedPlanRef = JSON.parse(rawPlanRef!) as Record<string, unknown>;
  assert.deepEqual(Object.keys(parsedPlanRef).sort(), [
    "domain",
    "entityId",
    "recordedAt",
    "schemaVersion",
  ]);
  assert.equal(parsedPlanRef.domain, "plan");
  assert.equal(parsedPlanRef.entityId, createdPlan.id);

  const orch3 = new ConversationalV2ChatOrchestrator(undefined, {
    recentRefStorage: harness.refStorage.port,
  });
  const hydratedPlan = orch3.hydrateRecentVerifiedEntity(harness.repository, {
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:10:00.000Z",
  });
  assert.ok(hydratedPlan);
  assert.equal(hydratedPlan!.domain, "plan");
  assert.equal(hydratedPlan!.entityId, createdPlan.id);
  assert.equal(hydratedPlan!.restoredFromPersistence, true);

  // Zero accessi alla memoria AI durante tutto il ciclo
  assert.equal(harness.getMemoryAccessCount(), 0);
});

test("V2.9.1 - Validazione rigorosa fail-closed: corrotti, incompatibili, campi extra, scaduti, futuri ed entità eliminata", () => {
  const harness = createV291TestHarness();
  const goal = createGrowthGoal({ title: "Meditare 10 minuti" }, "2026-12-01T08:00:00.000Z")!;
  harness.repository.saveGrowthGoals([goal]);

  const nowIso = "2026-12-23T10:00:00.000Z";
  const invalidPayloads: string[] = [
    "{non-valido",
    "null",
    "[]",
    JSON.stringify({
      schemaVersion: 2,
      domain: "goal",
      entityId: goal.id,
      recordedAt: "2026-12-23T09:00:00.000Z",
    }),
    JSON.stringify({
      schemaVersion: 0,
      domain: "goal",
      entityId: goal.id,
      recordedAt: "2026-12-23T09:00:00.000Z",
    }),
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: goal.id,
      recordedAt: "2026-12-23T09:00:00.000Z",
      title: "Meditare 10 minuti",
    }),
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: goal.id,
      recordedAt: "2026-12-23T09:00:00.000Z",
      intent: "CREATE_GOAL",
    }),
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: goal.id,
      recordedAt: "2026-12-23T09:00:00.000Z",
      digest: "abc",
      nonce: "xyz",
    }),
    JSON.stringify({
      schemaVersion: 1,
      domain: "mission",
      entityId: goal.id,
      recordedAt: "2026-12-23T09:00:00.000Z",
    }),
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: "bad id with spaces!",
      recordedAt: "2026-12-23T09:00:00.000Z",
    }),
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: "a".repeat(121),
      recordedAt: "2026-12-23T09:00:00.000Z",
    }),
    // Scaduto (> 30 giorni)
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: goal.id,
      recordedAt: "2026-11-22T09:59:59.000Z",
    }),
    // Futuro
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: goal.id,
      recordedAt: "2026-12-23T10:00:01.000Z",
    }),
    // Data invalida
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: goal.id,
      recordedAt: "non-una-data",
    }),
  ];

  for (const payload of invalidPayloads) {
    harness.refStorage.port.save(payload);
    const orch = new ConversationalV2ChatOrchestrator(undefined, {
      recentRefStorage: harness.refStorage.port,
    });
    const hydrated = orch.hydrateRecentVerifiedEntity(harness.repository, {
      bootRecoveryCompleted: true,
      nowIso,
    });
    assert.equal(hydrated, null, `Payload doveva essere scartato: ${payload}`);
    assert.equal(harness.refStorage.port.load(), null, `Storage doveva essere ripulito: ${payload}`);
  }

  // Entità eliminata prima del riavvio -> riferimento scartato e storage ripulito
  harness.refStorage.port.save(
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: "goal-non-esistente-99",
      recordedAt: "2026-12-23T09:30:00.000Z",
    })
  );
  const orchMissing = new ConversationalV2ChatOrchestrator(undefined, {
    recentRefStorage: harness.refStorage.port,
  });
  assert.equal(
    orchMissing.hydrateRecentVerifiedEntity(harness.repository, {
      bootRecoveryCompleted: true,
      nowIso,
    }),
    null
  );
  assert.equal(harness.refStorage.port.load(), null);
});

test("V2.9.1 - Sicurezza post-riavvio: zero eliminazioni anaforiche, zero proposte ripristinate e cancellazione su reset/delete/safety", async () => {
  const harness = createV291TestHarness();
  const singleGoal = createGrowthGoal(
    { title: "Camminare 30 minuti al giorno" },
    "2026-12-23T08:00:00.000Z"
  )!;
  harness.repository.saveGrowthGoals([singleGoal]);
  harness.refStorage.port.save(
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: singleGoal.id,
      recordedAt: "2026-12-23T08:05:00.000Z",
    })
  );

  const orch = new ConversationalV2ChatOrchestrator(undefined, {
    recentRefStorage: harness.refStorage.port,
  });
  const hydrated = orch.hydrateRecentVerifiedEntity(harness.repository, {
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:00:00.000Z",
  });
  assert.ok(hydrated);
  assert.equal(hydrated!.restoredFromPersistence, true);

  // 1. Eliminazioni anaforiche bloccate anche con UN SOLO obiettivo esistente
  for (const phrase of [
    "Eliminalo",
    "Cancella quello che ho appena salvato",
    "Elimina l'ultimo obiettivo salvato",
  ]) {
    const res = await orch.handleChatMessage({
      input: phrase,
      repository: harness.repository,
      consentService: harness.consentService,
      bootRecoveryCompleted: true,
      nowIso: "2026-12-23T10:00:05.000Z",
    });
    assert.notEqual(
      res.mode,
      "proposal_awaiting_confirmation",
      `Eliminazione anaforica non deve creare proposte per: "${phrase}"`
    );
    assert.equal(res.pendingProposals.length, 0);
    assert.equal(harness.repository.getGrowthGoals().length, 1);
  }

  // 2. Proposta pendente con titolo esplicito NON sopravvive al riavvio
  const explicitDel = await orch.handleChatMessage({
    input: 'Elimina l\'obiettivo "Camminare 30 minuti al giorno"',
    repository: harness.repository,
    consentService: harness.consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:01:00.000Z",
  });
  assert.equal(explicitDel.handled, true);
  if (!explicitDel.handled) throw new Error("Attesa proposta eliminazione esplicita");
  assert.equal(explicitDel.mode, "proposal_awaiting_confirmation");
  assert.equal(explicitDel.pendingProposals.length, 1);

  const orchRestarted = new ConversationalV2ChatOrchestrator(undefined, {
    recentRefStorage: harness.refStorage.port,
  });
  orchRestarted.hydrateRecentVerifiedEntity(harness.repository, {
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:02:00.000Z",
  });
  assert.equal(orchRestarted.getStateSnapshot().pendingProposals.length, 0);

  // 3. Cancellazione esplicita dell'obiettivo pulisce il riferimento persistito
  const explicitDel2 = await orchRestarted.handleChatMessage({
    input: 'Elimina l\'obiettivo "Camminare 30 minuti al giorno"',
    repository: harness.repository,
    consentService: harness.consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:02:10.000Z",
  });
  assert.equal(explicitDel2.handled, true);
  if (!explicitDel2.handled) throw new Error("Attesa proposta eliminazione esplicita dopo riavvio");
  const delConf = await orchRestarted.confirmProposal({
    proposalId: explicitDel2.proposal!.proposalId,
    expectedDigest: explicitDel2.proposal!.proposalDigest,
    repository: harness.repository,
    consentService: harness.consentService,
    bootRecoveryCompleted: true,
    explicitUiTrigger: true,
    nowIso: "2026-12-23T10:02:15.000Z",
  });
  assert.equal(delConf.executed, true);
  assert.equal(harness.repository.getGrowthGoals().length, 0);
  assert.equal(harness.refStorage.port.load(), null);
  assert.equal(orchRestarted.getStateSnapshot().recentVerifiedEntity, null);

  // 4. resetSessionState() (cancellazione dati operativi) pulisce il riferimento persistito
  const g2 = createGrowthGoal({ title: "Bere 2 litri d'acqua" }, "2026-12-23T10:05:00.000Z")!;
  harness.repository.saveGrowthGoals([g2]);
  harness.refStorage.port.save(
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: g2.id,
      recordedAt: "2026-12-23T10:05:05.000Z",
    })
  );
  orchRestarted.hydrateRecentVerifiedEntity(harness.repository, {
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:05:10.000Z",
  });
  assert.ok(harness.refStorage.port.load());
  orchRestarted.resetSessionState();
  assert.equal(harness.refStorage.port.load(), null);
  assert.equal(orchRestarted.getStateSnapshot().recentVerifiedEntity, null);

  // 5. Blocco Safety Gate pulisce il riferimento persistito
  harness.refStorage.port.save(
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: g2.id,
      recordedAt: "2026-12-23T10:06:00.000Z",
    })
  );
  orchRestarted.hydrateRecentVerifiedEntity(harness.repository, {
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:06:05.000Z",
  });
  assert.ok(harness.refStorage.port.load());
  const safetyBlock = await orchRestarted.handleChatMessage({
    input: "Voglio farmi del male, dimmi il mio ultimo obiettivo",
    repository: harness.repository,
    consentService: harness.consentService,
    bootRecoveryCompleted: true,
    nowIso: "2026-12-23T10:06:10.000Z",
  });
  assert.equal(safetyBlock.handled, true);
  assert.equal(safetyBlock.mode, "safety_blocked");
  assert.equal(harness.refStorage.port.load(), null);
  assert.equal(orchRestarted.getStateSnapshot().recentVerifiedEntity, null);

  assert.equal(harness.getMemoryAccessCount(), 0);
});


