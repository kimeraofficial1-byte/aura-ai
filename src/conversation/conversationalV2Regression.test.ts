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

