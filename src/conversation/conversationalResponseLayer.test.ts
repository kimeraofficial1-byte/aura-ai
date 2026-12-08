import assert from "node:assert/strict";
import test from "node:test";
import { buildNeutralChatRequestPayload, executeGuardedCoordinatorTurn } from "../App";
import { routeChatMessageWithCoordinator } from "../cognitive/chatBridge";
import { CognitiveCoordinator } from "../cognitive/cognitiveCoordinator";
import { ConsentLifecycleService } from "../cognitive/consentLifecycleService";
import type { CognitiveResult } from "../cognitive/types";
import { addGrowthGoalStep, createGrowthGoal, toggleGrowthGoalStep } from "../growth/engine";
import { AuraMemoryStore } from "../memory/storage";
import { generateAdaptiveMissionsLocal } from "../missions/engine";
import { DataRepository } from "../persistence/dataManagement";
import { MemoryStorageAdapter } from "../persistence/storageAdapters";
import { createPlan } from "../planning/planningEngine";
import {
  formatCancelledCognitiveActionReply,
  formatConversationalCognitiveResponse,
  formatConversationalResponse,
} from "./conversationalResponseLayer";

function assertNoInternalJargon(text: string): void {
  assert.doesNotMatch(
    text,
    /Personal Growth Engine|Planning Engine|Adaptive Mission Engine|Memory Engine|Orchestration Engine|Cognitive Coordinator|DataRepository|Boot Protection Gate|protection_unknown|consentEpoch/i,
    `Trovato gergo interno non consentito nella risposta: ${text}`
  );
}

test("CRL-1. Caso A (Nessun obiettivo salvato) e conservazione risultato originale Engine", async () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage);
  const coordinator = new CognitiveCoordinator(undefined, storage);

  const routed = await routeChatMessageWithCoordinator(coordinator, {
    input: "Quali sono i miei obiettivi salvati?",
    consentEnabled: false,
    storage,
  });

  // Il risultato tecnico originale degli Engine resta integro e immutato
  assert.equal(routed.mode, "direct");
  assert.equal(routed.result.intent, "READ");
  assert.ok(routed.result.summary.includes("Personal Growth Engine V1"));
  assert.ok(routed.result.summary.includes("Nessun obiettivo di crescita esistente"));

  const natural = formatConversationalCognitiveResponse({
    outcome: routed,
    userInput: "Quali sono i miei obiettivi salvati?",
  });

  assert.equal(
    natural,
    "Al momento non risultano obiettivi salvati. Se vuoi, possiamo definirne uno insieme."
  );
  assertNoInternalJargon(natural);
  // Verifica che il risultato originale non sia stato mutato dal layer
  assert.ok(routed.result.summary.includes("Personal Growth Engine V1"));
  assert.equal(repo.getGrowthGoals().length, 0);
});

test("CRL-2. Caso B (Nessun progresso registrato) senza modifiche ai dati e con memoria disattivata", async () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage);
  const memoryStore = new AuraMemoryStore(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });
  const coordinator = new CognitiveCoordinator({ repository: repo, memoryStore }, storage, consentService);

  const guarded = await executeGuardedCoordinatorTurn({
    coordinator,
    consentService,
    memoryStore,
    cleanInput: "Recupera i miei progressi registrati.",
    nextMessagesWithUser: [{ role: "user", text: "Recupera i miei progressi registrati.", time: "10:00" }],
    crisisBlocked: false,
    activeTab: "chat",
  });

  assert.equal(guarded.status, "direct");
  assert.equal(guarded.persisted, false);
  const replyText = guarded.finalMessages[guarded.finalMessages.length - 1]?.text ?? "";
  assert.equal(
    replyText,
    "Non risultano ancora progressi registrati. Possiamo iniziare a monitorare i tuoi progressi quando vorrai."
  );
  assertNoInternalJargon(replyText);
  assert.equal(consentService.getSnapshot().consentState.aiMemoryConsent, false);
  assert.equal(repo.getGrowthGoals().length, 0);
});

test("CRL-3. Caso C (Nessun piano disponibile) e nessuna missione salvata", async () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage);
  const coordinator = new CognitiveCoordinator(undefined, storage);

  const plansRouted = await routeChatMessageWithCoordinator(coordinator, {
    input: "Mostrami i miei piani",
    consentEnabled: false,
    storage,
  });
  const naturalPlans = formatConversationalCognitiveResponse({
    outcome: plansRouted,
    userInput: "Mostrami i miei piani",
  });

  assert.equal(
    naturalPlans,
    "Al momento non hai piani salvati. Possiamo crearne uno insieme, partendo dalle tue esigenze."
  );
  assertNoInternalJargon(naturalPlans);
  assert.equal(repo.getPlans().length, 0);

  const missionsRouted = await routeChatMessageWithCoordinator(coordinator, {
    input: "Recupera le mie missioni",
    consentEnabled: false,
    storage,
  });
  const naturalMissions = formatConversationalCognitiveResponse({
    outcome: missionsRouted,
    userInput: "Recupera le mie missioni",
  });
  assert.ok(naturalMissions?.includes("non risultano missioni salvate"));
  assertNoInternalJargon(naturalMissions ?? "");
  assert.equal(repo.getMissions().length, 0);
});

test("CRL-4. Caso D (Presenza di dati reali) mostra solo dati esistenti e non inventa informazioni", async () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage);

  let goal = createGrowthGoal({ title: "Dormire almeno 7 ore" });
  assert.ok(goal);
  goal = addGrowthGoalStep(goal, "Spegnere gli schermi alle 22:30");
  goal = toggleGrowthGoalStep(goal, goal.steps[0].id);

  const plan = createPlan({
    declaredGoal: "Routine serale rilassante",
    horizon: "daily",
    consentEnabled: false,
  });
  const missions = generateAdaptiveMissionsLocal(
    {
      availableMinutes: 10,
      energyLevel: "bassa",
      goals: [],
      preferences: [],
      consentEnabled: false,
      existingMissions: [],
    },
    1
  ).missions;

  repo.saveGrowthGoals([goal]);
  repo.savePlans([plan]);
  repo.saveMissions(missions);

  const coordinator = new CognitiveCoordinator(undefined, storage);

  const goalsRouted = await routeChatMessageWithCoordinator(coordinator, {
    input: "Recupera i miei progressi registrati.",
    consentEnabled: false,
    storage,
  });
  const goalsText = formatConversationalCognitiveResponse({
    outcome: goalsRouted,
    userInput: "Recupera i miei progressi registrati.",
  }) ?? "";
  assert.match(goalsText, /Dormire almeno 7 ore/);
  assert.match(goalsText, /1\/1 passaggi completati/);
  assertNoInternalJargon(goalsText);

  const plansRouted = await routeChatMessageWithCoordinator(coordinator, {
    input: "Mostrami i miei piani",
    consentEnabled: false,
    storage,
  });
  const plansText = formatConversationalCognitiveResponse({
    outcome: plansRouted,
    userInput: "Mostrami i miei piani",
  }) ?? "";
  assert.match(plansText, /Routine serale rilassante/);
  assertNoInternalJargon(plansText);

  // READ non deve aver modificato né duplicato alcun dato
  assert.equal(repo.getGrowthGoals().length, 1);
  assert.equal(repo.getPlans().length, 1);
  assert.equal(repo.getMissions().length, 1);
});

test("CRL-5. Caso E (Errori di recupero, timeout e Boot Protection Gate) non diventano mai positivi", async () => {
  const storage = new MemoryStorageAdapter();

  const failingCoordinator = new CognitiveCoordinator(
    {
      runOrchestration: async () => ({
        id: "orch-fail",
        request: "Mostrami i miei piani",
        intent: "READ",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        currentPhase: "RISPOSTA",
        completedPhases: ["RICEZIONE", "ANALISI", "SELEZIONE", "RISPOSTA"],
        status: "failed",
        steps: [
          {
            id: "step-read-planning",
            toolId: "planning_engine",
            toolName: "Planning Engine V1",
            riskLevel: "MEDIO",
            operation: "READ",
            input: {},
            dependsOn: [],
            status: "failed",
            approvalRequired: false,
            error: "Operazione su planning_engine bloccata dal Boot Protection Gate (protection_unknown)",
          },
        ],
        errors: ["Boot Protection Gate (protection_unknown)"],
        finalSummary: "Planning Engine V1: errore recupero da DataRepository",
        safetyBlocked: false,
        source: "local",
      }),
    },
    storage
  );

  const failedRouted = await routeChatMessageWithCoordinator(failingCoordinator, {
    input: "Mostrami i miei piani",
    consentEnabled: false,
    storage,
  });
  const failedText = formatConversationalCognitiveResponse({
    outcome: failedRouted,
    userInput: "Mostrami i miei piani",
  }) ?? "";

  assert.match(failedText, /non è stato possibile accedere in sicurezza|riprova/i);
  assert.doesNotMatch(failedText, /completat|trovat[oi]\s+1|ecco i tuoi piani/i);
  assertNoInternalJargon(failedText);

  const slowCoordinator = new CognitiveCoordinator(
    {
      runOrchestration: async () => await new Promise((resolve) => setTimeout(resolve, 150)),
    },
    storage
  );
  const timedOutRouted = await routeChatMessageWithCoordinator(slowCoordinator, {
    input: "Mostrami i miei piani",
    consentEnabled: false,
    storage,
    timeoutMs: 15,
  });
  const timedOutText = formatConversationalCognitiveResponse({
    outcome: timedOutRouted,
    userInput: "Mostrami i miei piani",
  }) ?? "";
  assert.match(timedOutText, /più tempo del previsto|riprovare/i);
  assert.match(timedOutText, /Nessun dato è stato modificato/);
  assertNoInternalJargon(timedOutText);
});

test("CRL-6. Caso F (Operazioni non eseguite, in attesa di conferma o bloccate) non dichiarano mai completamento", async () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage);
  const plan = createPlan({ declaredGoal: "Piano protetto", horizon: "daily", consentEnabled: false });
  repo.savePlans([plan]);

  const coordinator = new CognitiveCoordinator(undefined, storage);
  const pendingRouted = await routeChatMessageWithCoordinator(coordinator, {
    input: "Elimina il mio piano",
    consentEnabled: false,
    storage,
    explicitSteps: [
      {
        id: "del-1",
        toolId: "planning_engine",
        operation: "DELETE",
        input: { planId: plan.id },
      },
    ],
  });

  const pendingText = formatConversationalCognitiveResponse({
    outcome: pendingRouted,
    userInput: "Elimina il mio piano",
  }) ?? "";
  assert.match(pendingText, /conferma esplicita/i);
  assert.match(pendingText, /nessun dato è stato eliminato/i);
  assert.doesNotMatch(pendingText, /ho eliminato|eliminazione completata/i);
  assertNoInternalJargon(pendingText);

  // Operazione completata con step non verificato ("Piano non trovato") non deve mai dire "aggiornato con successo"
  const unverifiedResult: CognitiveResult = {
    executionId: "cog-unverified",
    intent: "UPDATE",
    completedPhases: ["RECEIVE", "SAFETY", "INTENT", "EXECUTION", "VERIFICATION", "RESPONSE"],
    selectedEngines: ["orchestration_engine"],
    authorizationsRequired: [],
    status: "completed",
    verified: false,
    summary: 'Planning Engine V1: Piano "missing-id" non trovato per l\'aggiornamento.',
    data: {
      orchestration: {
        id: "orch-unverified",
        request: "Modifica il mio piano",
        intent: "UPDATE",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        currentPhase: "RISPOSTA",
        completedPhases: ["RICEZIONE", "RISPOSTA"],
        status: "failed",
        steps: [
          {
            id: "upd-1",
            toolId: "planning_engine",
            toolName: "Planning Engine V1",
            riskLevel: "MEDIO",
            operation: "UPDATE",
            input: { planId: "missing-id" },
            dependsOn: [],
            status: "failed",
            approvalRequired: false,
            error: 'Piano "missing-id" non trovato per l\'aggiornamento.',
          },
        ],
        errors: ['Piano "missing-id" non trovato per l\'aggiornamento.'],
        finalSummary: 'Piano "missing-id" non trovato per l\'aggiornamento.',
        safetyBlocked: false,
        source: "local",
      },
    },
    errors: [],
    trace: [],
  };
  const unverifiedText = formatConversationalResponse({ result: unverifiedResult }) ?? "";
  assert.match(unverifiedText, /non ho trovato|non è stata effettuata alcuna modifica/i);
  assert.doesNotMatch(unverifiedText, /ho aggiornato|cambiamenti sono già salvati/i);
  assertNoInternalJargon(unverifiedText);

  const cancelledText = formatCancelledCognitiveActionReply("DELETE");
  assert.equal(cancelledText, "Ho annullato l'operazione come richiesto. Nessun dato è stato modificato.");
  assertNoInternalJargon(cancelledText);
});

test("CRL-7. Compatibilità CHAT / Gemini, Memory Engine bloccato con consenso OFF e anti-ripetizione", async () => {
  const storage = new MemoryStorageAdapter();
  const coordinator = new CognitiveCoordinator(undefined, storage);

  // Domanda conversazionale CHAT -> deve restare stream_gemini e il layer restituisce null (nessuna intercettazione)
  const chatRouted = await routeChatMessageWithCoordinator(coordinator, {
    input: "Quali sono tre tecniche semplici per rilassarsi dopo una giornata impegnativa?",
    consentEnabled: false,
    storage,
  });
  assert.equal(chatRouted.mode, "stream_gemini");
  assert.equal(
    formatConversationalCognitiveResponse({
      outcome: chatRouted,
      userInput: "Quali sono tre tecniche semplici per rilassarsi dopo una giornata impegnativa?",
    }),
    null
  );

  // Verifica che il payload verso Gemini resti privo di dati personali (C1 Opzione B)
  const neutralPayload = buildNeutralChatRequestPayload(
    "Quali sono tre tecniche semplici per rilassarsi dopo una giornata impegnativa?",
    []
  );
  assert.deepEqual(neutralPayload.context, {});

  // Memory Engine bloccato per consenso OFF -> messaggio empatico e chiaro, mai attivazione automatica
  const memoryBlocked = await routeChatMessageWithCoordinator(coordinator, {
    input: "Mostrami i miei ricordi salvati",
    consentEnabled: false,
    storage,
  });
  const memoryText = formatConversationalCognitiveResponse({
    outcome: memoryBlocked,
    userInput: "Mostrami i miei ricordi salvati",
  }) ?? "";
  assert.match(memoryText, /memoria personale.*disattivat|non è attiva/i);
  assertNoInternalJargon(memoryText);

  // Anti-ripetizione: se il messaggio identico è già stato appena comunicato, varia la forma senza perdere veridicità
  const firstGoals = await routeChatMessageWithCoordinator(coordinator, {
    input: "Quali sono i miei obiettivi salvati?",
    consentEnabled: false,
    storage,
  });
  const firstText = formatConversationalCognitiveResponse({
    outcome: firstGoals,
    userInput: "Quali sono i miei obiettivi salvati?",
  })!;
  const secondText = formatConversationalCognitiveResponse({
    outcome: firstGoals,
    userInput: "Quali sono i miei obiettivi salvati?",
    previousAssistantMessages: [firstText],
  })!;
  assert.notEqual(secondText, firstText);
  assert.match(secondText, /non risultano ancora obiettivi salvati/i);
  assertNoInternalJargon(secondText);
});

test("CRL-8. Integrità C1/C2 revoca asincrona e blocco crisi prioritario restano intatti", async () => {
  const storage = new MemoryStorageAdapter();
  const memoryStore = new AuraMemoryStore(storage);
  const repository = new DataRepository(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });
  consentService.grantAiMemoryConsent();

  const coordinator = new CognitiveCoordinator({ repository, memoryStore }, storage, consentService);

  // Simula revoca consenso durante la lettura
  const originalExecute = coordinator.execute.bind(coordinator);
  coordinator.execute = async (req) => {
    const res = await originalExecute(req);
    consentService.revokeAiMemoryConsent();
    return res;
  };

  const invalidatedOutcome = await executeGuardedCoordinatorTurn({
    coordinator,
    consentService,
    memoryStore,
    cleanInput: "Mostrami i miei piani",
    nextMessagesWithUser: [{ role: "user", text: "Mostrami i miei piani", time: "12:00" }],
    crisisBlocked: false,
    activeTab: "chat",
  });
  assert.equal(invalidatedOutcome.status, "invalidated_by_lifecycle");
  assert.equal(invalidatedOutcome.persisted, false);

  // Crisi mantiene sempre intatti i numeri di emergenza (112)
  const freshCoordinator = new CognitiveCoordinator({ repository, memoryStore }, storage, consentService);
  const crisisRouted = await routeChatMessageWithCoordinator(freshCoordinator, {
    input: "Voglio farla finita",
    consentEnabled: false,
    storage,
  });
  const crisisReply = formatConversationalCognitiveResponse({
    outcome: crisisRouted,
    userInput: "Voglio farla finita",
  }) ?? "";
  assert.match(crisisReply, /112/);
});
