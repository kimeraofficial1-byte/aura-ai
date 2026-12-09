import assert from "node:assert/strict";
import test from "node:test";
import type { GrowthGoal } from "../growth/types";
import type { CheckInRecord } from "../memory/types";
import type { AdaptiveMission } from "../missions/types";
import type {
  BootProtectionGateReport,
  OperationalDataSnapshot,
  StorageWriteResult,
} from "../persistence/types";
import type { PersonalPlan } from "../planning/types";
import { resolveConversationalEntities } from "./conversationalEntityResolver";
import {
  ConversationalExecutionEngine,
  createExecutionProposalFromResolution,
  type ConversationalExecutionResult,
  type ExecutionAuthorizationProof,
  type ExecutionOutcomeStatus,
  type OperationalRepositoryPort,
} from "./conversationalExecutionEngine";
import { parseConversationalIntentV2 } from "./conversationalIntentParser";
import {
  buildContextualSummaryResponse,
  buildConversationalV2Response,
  buildExecutionOutcomeResponse,
  buildGoalsSummaryText,
  buildPlansSummaryText,
  buildProgressSummaryText,
  buildProposalConfirmationResponse,
  buildResolutionOutcomeResponse,
} from "./conversationalV2ResponseBuilder";

class MockOperationalRepository implements OperationalRepositoryPort {
  private snapshot: OperationalDataSnapshot;
  private lastWrite: StorageWriteResult | null = null;

  constructor(initial: Partial<OperationalDataSnapshot> = {}) {
    this.snapshot = {
      schemaVersion: 2,
      updatedAt: "2026-12-08T08:00:00.000Z",
      revision: initial.revision ?? 1,
      legacyMigrationCompleted: true,
      plans: structuredClone(initial.plans ?? []),
      missions: structuredClone(initial.missions ?? []),
      growthGoals: structuredClone(initial.growthGoals ?? []),
      preferences: structuredClone(initial.preferences ?? {}),
    };
  }

  getStorageStatus() {
    return {
      available: true,
      adapterName: "mock-memory",
      indexedDbSupported: false,
      schemaVersion: 2,
    };
  }

  getBootProtectionGateReport(): BootProtectionGateReport {
    return {
      status: "safe_to_load",
      safeToLoad: true,
      legacyMigrationAllowed: true,
      backupRecoveryAllowed: true,
      legacyMigrationPending: false,
      indexedDbVerificationRequired: false,
      indexedDbVerified: false,
      blocked: false,
      protectionLevel: "local_persistent",
      localTombstoneStatus: "missing",
      deletionGuardStatus: "inactive",
      mirrorTombstoneStatus: "missing",
      reason: "Mock archivio pronto.",
    };
  }

  loadSnapshot(): OperationalDataSnapshot {
    return structuredClone(this.snapshot);
  }

  getPlans(): PersonalPlan[] {
    return structuredClone(this.snapshot.plans);
  }

  savePlans(plans: PersonalPlan[]): OperationalDataSnapshot {
    this.snapshot = {
      ...this.snapshot,
      plans: structuredClone(plans),
      revision: this.snapshot.revision + 1,
      updatedAt: "2026-12-08T09:00:00.000Z",
    };
    this.lastWrite = { ok: true, status: "succeeded" };
    return this.loadSnapshot();
  }

  getGrowthGoals(): GrowthGoal[] {
    return structuredClone(this.snapshot.growthGoals);
  }

  saveGrowthGoals(growthGoals: GrowthGoal[]): OperationalDataSnapshot {
    this.snapshot = {
      ...this.snapshot,
      growthGoals: structuredClone(growthGoals),
      revision: this.snapshot.revision + 1,
      updatedAt: "2026-12-08T09:00:00.000Z",
    };
    this.lastWrite = { ok: true, status: "succeeded" };
    return this.loadSnapshot();
  }

  getLastWriteResult(): StorageWriteResult | null {
    return this.lastWrite;
  }
}

function makeAuthorization(
  proposal: ReturnType<typeof createExecutionProposalFromResolution>,
  idSuffix: string,
  nowIso = "2026-12-08T09:00:00.000Z"
): ExecutionAuthorizationProof {
  return {
    authorizationId: `auth-${idSuffix}`,
    proposalId: proposal.proposalId,
    proposalDigest: proposal.proposalDigest,
    intent: proposal.intent,
    targetEntityId: proposal.targetEntityId,
    confirmedByUser: true,
    source: "explicit_ui_confirmation",
    grantedAt: nowIso,
    expiresAt: "2026-12-08T09:10:00.000Z",
    singleUseNonce: `nonce-${idSuffix}`,
  };
}

function createSampleFixtures(): {
  goals: GrowthGoal[];
  plans: PersonalPlan[];
  missions: AdaptiveMission[];
  checkIns: CheckInRecord[];
} {
  const goals: GrowthGoal[] = [
    {
      id: "goal-sonno",
      title: "Dormire meglio",
      description: "Routine serale costante senza schermi",
      status: "attivo",
      steps: [
        { id: "step-1", title: "Spegnere il telefono alle 22:30", done: true },
        { id: "step-2", title: "Leggere 10 pagine", done: false },
      ],
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-07T20:00:00.000Z",
      history: [
        {
          id: "gev-1",
          date: "2026-12-01T10:00:00.000Z",
          type: "created",
          summary: 'Obiettivo creato: "Dormire meglio"',
        },
        {
          id: "gev-2",
          date: "2026-12-07T20:00:00.000Z",
          type: "step_completed",
          summary: 'Passaggio completato: "Spegnere il telefono alle 22:30"',
        },
      ],
    },
    {
      id: "goal-lettura",
      title: "Leggere ogni sera",
      status: "in_pausa",
      steps: [{ id: "step-3", title: "Scegliere il prossimo libro", done: false }],
      createdAt: "2026-12-02T10:00:00.000Z",
      updatedAt: "2026-12-05T15:00:00.000Z",
      history: [
        {
          id: "gev-3",
          date: "2026-12-05T15:00:00.000Z",
          type: "paused",
          summary: 'Obiettivo messo in pausa senza pressioni: "Leggere ogni sera"',
        },
      ],
    },
    {
      id: "goal-idratazione",
      title: "Bere più acqua",
      status: "completato",
      steps: [{ id: "step-4", title: "Tenere una borraccia sulla scrivania", done: true }],
      createdAt: "2026-11-20T09:00:00.000Z",
      updatedAt: "2026-12-04T18:00:00.000Z",
      completedAt: "2026-12-04T18:00:00.000Z",
      history: [
        {
          id: "gev-4",
          date: "2026-12-04T18:00:00.000Z",
          type: "completed",
          summary: 'Obiettivo completato: "Bere più acqua"',
        },
      ],
    },
  ];

  const plans: PersonalPlan[] = [
    {
      id: "plan-camminata",
      title: "Camminata mattutina",
      declaredGoal: "Camminata mattutina",
      desiredOutcome: "Muoversi con costanza tre volte a settimana",
      horizon: "weekly",
      status: "active",
      createdAt: "2026-12-01T08:00:00.000Z",
      updatedAt: "2026-12-07T08:00:00.000Z",
      targetDate: "2026-12-21",
      constraints: [],
      dailyMinutesLimit: 25,
      uncertainties: [],
      tasks: [
        {
          id: "task-1",
          title: "Preparare le scarpe la sera prima",
          description: "Riduci l'attrito mattutino",
          priority: "alta",
          status: "completed",
          dueDate: "2026-12-06",
          estimatedMinutes: 5,
          uncertaintyNote: "",
          dependencies: [],
          resources: [],
          subtasks: [],
          alternatives: [],
          horizonBucket: "oggi",
          completedAt: "2026-12-06T21:00:00.000Z",
        },
        {
          id: "task-2",
          title: "Passeggiata breve al parco",
          description: "Ritmo comodo di 20 minuti",
          priority: "media",
          status: "pending",
          dueDate: "2026-12-09",
          estimatedMinutes: 20,
          uncertaintyNote: "",
          dependencies: [],
          resources: [],
          subtasks: [],
          alternatives: [],
          horizonBucket: "settimana",
        },
      ],
      revisions: [],
      reasoningSummary: "Piano graduale",
      progressPercent: 50,
      source: "local",
      sessionOnly: true,
    },
    {
      id: "plan-studio",
      title: "Studio inglese serale",
      declaredGoal: "Studio inglese serale",
      desiredOutcome: "Consolidare ascolto e vocabolario",
      horizon: "monthly",
      status: "paused",
      createdAt: "2026-11-28T08:00:00.000Z",
      updatedAt: "2026-12-03T19:00:00.000Z",
      targetDate: "2026-12-30",
      constraints: [],
      dailyMinutesLimit: 15,
      uncertainties: [],
      tasks: [
        {
          id: "task-3",
          title: "Ascoltare un podcast breve",
          description: "10 minuti di ascolto attivo",
          priority: "bassa",
          status: "paused",
          dueDate: "2026-12-10",
          estimatedMinutes: 10,
          uncertaintyNote: "",
          dependencies: [],
          resources: [],
          subtasks: [],
          alternatives: [],
          horizonBucket: "settimana",
        },
      ],
      revisions: [],
      reasoningSummary: "Ritmo leggero",
      progressPercent: 0,
      source: "local",
      sessionOnly: true,
    },
  ];

  const missions: AdaptiveMission[] = [
    {
      id: "mis-1",
      title: "Respirazione lenta 3 minuti",
      description: "Tre minuti di pausa guidata",
      category: "Respirazione e rilassamento",
      estimatedMinutes: 3,
      durationLabel: "3 min",
      effortLevel: "basso",
      goal: "Recuperare calma",
      instructions: ["Inspira lentamente per 4 secondi", "Espira per 6 secondi"],
      createdAt: "2026-12-06T12:00:00.000Z",
      updatedAt: "2026-12-06T12:10:00.000Z",
      status: "completata",
      source: "local-adaptive",
    },
  ];

  const checkIns: CheckInRecord[] = [
    {
      date: "2026-12-07T18:00:00.000Z",
      mood: "Teso",
      stress: 8,
    },
  ];

  return { goals, plans, missions, checkIns };
}

function assertNoInternalJargon(text: string) {
  const forbidden = [
    "ConversationalExecutionEngine",
    "ConversationalEntityResolver",
    "ConversationalIntentParser",
    "DataRepository",
    "AuraMemoryStore",
    "Boot Protection Gate",
    "proposalDigest",
    "singleUseNonce",
    "expectedSnapshotRevision",
    "QUOTA_EXCEEDED",
    "verification_failed",
    "recovery_not_ready",
    "READ_GOALS",
    "CREATE_GOAL",
    "DELETE_PLAN",
    "goal-sonno",
    "plan-camminata",
  ];
  for (const token of forbidden) {
    assert.equal(
      text.includes(token),
      false,
      `Trovato termine tecnico interno non consentito "${token}" in: ${text}`
    );
  }
}

test("V2.3 — Integrazione completa V2.1 -> V2.2 -> V2.3 per tutte le 12 operazioni CRUD supportate", () => {
  const engine = new ConversationalExecutionEngine();
  const fixtures = createSampleFixtures();
  const repo = new MockOperationalRepository({
    growthGoals: fixtures.goals,
    plans: fixtures.plans,
    missions: fixtures.missions,
  });

  const nowIso = "2026-12-08T09:00:00.000Z";
  let stepCounter = 0;

  const runMutationFlow = (
    userInput: string,
    assertSuccess: (resText: string, res: ConversationalExecutionResult) => void
  ) => {
    stepCounter += 1;
    const snapBefore = repo.loadSnapshot();
    const parsed = parseConversationalIntentV2(userInput);
    assert.equal(parsed.matched, true, `Input non riconosciuto: ${userInput}`);

    const resolution = resolveConversationalEntities({
      parsed,
      goals: snapBefore.growthGoals,
      plans: snapBefore.plans,
      nowIso,
    });
    assert.equal(
      resolution.status,
      "resolved_unique",
      `Risoluzione non univoca per "${userInput}": ${resolution.status} (${resolution.message})`
    );

    const proposal = createExecutionProposalFromResolution({
      proposalId: `prop-${stepCounter}`,
      resolution,
      snapshot: snapBefore,
      createdAt: nowIso,
    });

    // Prima della conferma deve generare SOLO una proposta, mai dichiarare completata l'operazione
    const proposalResp = buildConversationalV2Response({
      intent: parsed.intent,
      resolution,
      proposal,
    });
    assert.equal(proposalResp.kind, "proposal_awaiting_confirmation");
    assert.equal(proposalResp.isProposalOnly, true);
    assert.equal(proposalResp.isCompletedOperation, false);
    assert.equal(proposalResp.aiMemoryEnabled, false);
    assert.equal(proposalResp.aiMemorySynced, false);
    assertNoInternalJargon(proposalResp.text);

    const auth = makeAuthorization(proposal, `${stepCounter}`, nowIso);
    const execResult = engine.execute({
      proposal,
      authorization: auth,
      repository: repo,
      bootRecoveryCompleted: true,
      aiMemoryConsentEnabled: false,
      nowIso,
    });
    assert.equal(execResult.status, "success", `Esecuzione fallita per "${userInput}": ${execResult.message}`);

    const finalResp = buildConversationalV2Response({
      intent: parsed.intent,
      resolution,
      proposal,
      executionResult: execResult,
    });
    assert.equal(finalResp.kind, "execution_success");
    assert.equal(finalResp.isCompletedOperation, true);
    assert.equal(finalResp.isProposalOnly, false);
    assert.equal(finalResp.verifiable, true);
    assert.equal(finalResp.aiMemoryEnabled, false);
    assert.equal(finalResp.aiMemorySynced, false);
    assertNoInternalJargon(finalResp.text);
    assertSuccess(finalResp.text, execResult);
  };

  // 1. CREATE_GOAL
  runMutationFlow(
    'Crea un nuovo obiettivo "Meditare 5 minuti" con descrizione "Prima di iniziare a lavorare"',
    (text) => {
      assert.match(text, /Meditare 5 minuti/);
      assert.match(text, /creato e salvato/i);
    }
  );

  // 2. EDIT_GOAL
  runMutationFlow(
    'Modifica l\'obiettivo "Meditare 5 minuti" con nuovo titolo "Meditazione mattutina"',
    (text) => {
      assert.match(text, /Meditazione mattutina/);
      assert.match(text, /aggiornato e salvato/i);
    }
  );

  // 3. ADD_GOAL_STEP
  runMutationFlow(
    'Aggiungi il passaggio "Sedersi sul cuscino" all\'obiettivo "Meditazione mattutina"',
    (text) => {
      assert.match(text, /Sedersi sul cuscino/);
      assert.match(text, /Meditazione mattutina/);
      assert.match(text, /aggiunto/i);
    }
  );

  // 4. TOGGLE_GOAL_STEP (completamento)
  runMutationFlow(
    'Segna completato il passaggio "Sedersi sul cuscino" dell\'obiettivo "Meditazione mattutina"',
    (text) => {
      assert.match(text, /Sedersi sul cuscino/);
      assert.match(text, /completato/i);
    }
  );

  // 5. SET_GOAL_STATUS (pausa -> completato -> attivo)
  runMutationFlow(
    'Metti in pausa l\'obiettivo "Meditazione mattutina"',
    (text) => {
      assert.match(text, /Meditazione mattutina/);
      assert.match(text, /in pausa/i);
    }
  );
  runMutationFlow(
    'Segna come completato l\'obiettivo "Meditazione mattutina"',
    (text) => {
      assert.match(text, /Meditazione mattutina/);
      assert.match(text, /completato/i);
    }
  );
  runMutationFlow(
    'Riprendi l\'obiettivo "Meditazione mattutina"',
    (text) => {
      assert.match(text, /Meditazione mattutina/);
      assert.match(text, /riattivato|attivo/i);
    }
  );

  // 6. DELETE_GOAL
  runMutationFlow('Elimina l\'obiettivo "Meditazione mattutina"', (text) => {
    assert.match(text, /Meditazione mattutina/);
    assert.match(text, /eliminato/i);
  });

  // 7. CREATE_PLAN
  runMutationFlow(
    'Crea un piano settimanale per "Organizzare la giornata" con massimo 30 minuti al giorno',
    (text) => {
      assert.match(text, /Organizzare la giornata/);
      assert.match(text, /piano.*creato e salvato|creato e salvato il piano/i);
    }
  );

  // 8. EDIT_PLAN (rinomina + aggiornamento minuti)
  runMutationFlow(
    'Rinomina il piano "Organizzare la giornata" in "Routine quotidiana"',
    (text) => {
      assert.match(text, /Routine quotidiana/);
      assert.match(text, /aggiornato e salvato/i);
    }
  );
  runMutationFlow(
    'Modifica il piano "Routine quotidiana" a 20 minuti al giorno',
    (text) => {
      assert.match(text, /Routine quotidiana/);
      assert.match(text, /20 minuti/);
      assert.match(text, /aggiornato e salvato/i);
    }
  );

  // 9. TOGGLE_PLAN_PAUSE (pausa e ripresa)
  runMutationFlow('Metti in pausa il piano "Routine quotidiana"', (text) => {
    assert.match(text, /Routine quotidiana/);
    assert.match(text, /in pausa/i);
  });
  runMutationFlow('Riprendi il piano "Routine quotidiana"', (text) => {
    assert.match(text, /Routine quotidiana/);
    assert.match(text, /ripreso|attivo/i);
  });

  // 10. TRANSITION_PLAN_TASK
  runMutationFlow(
    'Segna completata l\'attività "Passeggiata breve al parco" nel piano "Camminata mattutina"',
    (text) => {
      assert.match(text, /Passeggiata breve al parco/);
      assert.match(text, /Camminata mattutina/);
      assert.match(text, /completata/i);
    }
  );

  // 11. RECALCULATE_PLAN
  runMutationFlow(
    'Ricalcola il piano "Routine quotidiana" a 15 minuti al giorno',
    (text) => {
      assert.match(text, /Routine quotidiana/);
      assert.match(text, /ricalcolato e salvato/i);
      assert.match(text, /15 minuti/);
    }
  );

  // 12. DELETE_PLAN
  runMutationFlow('Elimina il piano "Routine quotidiana"', (text) => {
    assert.match(text, /Routine quotidiana/);
    assert.match(text, /eliminato/i);
  });
});

test("V2.3 — Tutti i dieci esiti V2.2 sono distinti e nessun errore o stato non verificabile viene dichiarato riuscito", () => {
  const fixtures = createSampleFixtures();
  const baseGoal = fixtures.goals[0];
  const basePlan = fixtures.plans[0];

  const allTenStatuses: ExecutionOutcomeStatus[] = [
    "success",
    "rejected",
    "not_found",
    "ambiguous",
    "stale_proposal",
    "persistence_failed",
    "verification_failed",
    "recovery_not_ready",
    "unauthorized",
    "invalid_proposal",
  ];

  for (const status of allTenStatuses) {
    const isSuccess = status === "success";
    const result: ConversationalExecutionResult = {
      ok: isSuccess,
      status,
      intent: isSuccess ? "SET_GOAL_STATUS" : "DELETE_GOAL",
      proposalId: `prop-${status}`,
      message:
        status === "rejected"
          ? "Esiste già un elemento con lo stesso nome."
          : status === "unauthorized"
            ? "Autorizzazione già utilizzata: ogni conferma è strettamente monouso."
            : `Messaggio simulato per ${status}`,
      entity: isSuccess ? { kind: "goal", goal: { ...baseGoal, status: "completato" } } : undefined,
      writeResult:
        status === "persistence_failed"
          ? { ok: false, status: "failed", errorCode: "QUOTA_EXCEEDED" }
          : { ok: isSuccess, status: isSuccess ? "succeeded" : "failed" },
      aiMemorySynced: false,
      persistedLocally: isSuccess,
      verifiedPostWrite: isSuccess,
    };

    const resp = buildExecutionOutcomeResponse({
      result,
      proposal: {
        proposalId: result.proposalId,
        intent: result.intent,
        domain: "goal",
        createdAt: "2026-12-08T09:00:00.000Z",
        expiresAt: "2026-12-08T09:05:00.000Z",
        expectedSnapshotRevision: 1,
        expectedState: { targetTitle: baseGoal.title },
        targetEntityId: baseGoal.id,
        slots: {},
        proposalDigest: "v2p-11111111-22222222",
      },
    });

    assertNoInternalJargon(resp.text);
    assert.equal(resp.executionStatus, status);
    assert.equal(resp.aiMemorySynced, false);

    if (status === "success") {
      assert.equal(resp.kind, "execution_success");
      assert.equal(resp.isCompletedOperation, true);
      assert.equal(resp.verifiable, true);
    } else {
      assert.equal(resp.isCompletedOperation, false);
      assert.notEqual(resp.kind, "execution_success");
      assert.doesNotMatch(
        resp.text,
        /\bho eliminato\b|\boperazione completata\b/i,
        `Non deve mai dichiarare completata/eliminata un'operazione con status ${status}: ${resp.text}`
      );
    }

    if (status === "verification_failed") {
      assert.equal(resp.kind, "execution_unverifiable");
      assert.equal(resp.verifiable, false);
      assert.match(resp.text, /non è stato possibile verificare|non posso confermare/i);
    }

    if (status === "persistence_failed") {
      assert.match(resp.text, /spazio di archiviazione.*esaurito|salvataggio/i);
    }
  }

  // Guardia di veridicità: anche se un caller costruisse status="success" ma verifiedPostWrite=false o persistedLocally=false, NON deve dichiarare successo
  const fakeUnverifiedSuccess: ConversationalExecutionResult = {
    ok: true,
    status: "success",
    intent: "DELETE_PLAN",
    proposalId: "prop-fake-success",
    message: `Piano "${basePlan.title}" eliminato`,
    entity: { kind: "deleted_plan", deletedPlanId: basePlan.id, remainingPlansCount: 1 },
    aiMemorySynced: false,
    persistedLocally: true,
    verifiedPostWrite: false,
  };
  const guardedResp = buildExecutionOutcomeResponse({ result: fakeUnverifiedSuccess });
  assert.equal(guardedResp.kind, "execution_unverifiable");
  assert.equal(guardedResp.isCompletedOperation, false);
  assert.equal(guardedResp.verifiable, false);
  assert.doesNotMatch(guardedResp.text, /\bho eliminato\b/i);
});

test("V2.3 — Distinzione netta tra proposta in attesa di conferma, annullamento e chiarimento", () => {
  const fixtures = createSampleFixtures();
  const parsedDelete = parseConversationalIntentV2(
    'Elimina il piano "Camminata mattutina"'
  );
  assert.equal(parsedDelete.matched, true);

  const resDelete = resolveConversationalEntities({
    parsed: parsedDelete,
    goals: fixtures.goals,
    plans: fixtures.plans,
  });
  assert.equal(resDelete.status, "resolved_unique");

  const proposalResp = buildConversationalV2Response({
    intent: parsedDelete.intent,
    resolution: resDelete,
  });
  assert.equal(proposalResp.kind, "proposal_awaiting_confirmation");
  assert.equal(proposalResp.isProposalOnly, true);
  assert.equal(proposalResp.isCompletedOperation, false);
  assert.match(proposalResp.text, /Camminata mattutina/);
  assert.match(proposalResp.text, /nessun piano è stato eliminato|conferma esplicita/i);
  assert.doesNotMatch(proposalResp.text, /\bho eliminato il piano\b/i);

  const cancelledResp = buildConversationalV2Response({
    intent: parsedDelete.intent,
    resolution: resDelete,
    cancelled: true,
  });
  assert.equal(cancelledResp.kind, "cancelled");
  assert.equal(cancelledResp.isCompletedOperation, false);
  assert.equal(cancelledResp.isProposalOnly, false);
  assert.match(cancelledResp.text, /annullato/i);
  assert.match(cancelledResp.text, /nessun dato è stato/i);

  // Ambiguità -> chiede chiarimenti elencando le opzioni reali senza modificare nulla
  const parsedAmbiguous = parseConversationalIntentV2("Elimina l'obiettivo");
  assert.equal(parsedAmbiguous.matched, true);
  const resAmbiguous = resolveConversationalEntities({
    parsed: parsedAmbiguous,
    goals: fixtures.goals,
    plans: fixtures.plans,
  });
  assert.equal(resAmbiguous.status, "ambiguous");
  const clarificationResp = buildResolutionOutcomeResponse(resAmbiguous);
  assert.equal(clarificationResp.kind, "clarification");
  assert.equal(clarificationResp.requiresClarification, true);
  assert.equal(clarificationResp.isCompletedOperation, false);
  assert.match(clarificationResp.text, /Dormire meglio/);
  assert.match(clarificationResp.text, /Leggere ogni sera/);
  assert.match(clarificationResp.text, /nessuna modifica/i);
});

test("V2.3 — Riepiloghi contestuali con dati reali: obiettivi attivi/pausa/completati, piani attivi/sospesi, passaggi e attività", () => {
  const fixtures = createSampleFixtures();

  const goalsText = buildGoalsSummaryText(fixtures.goals);
  assert.match(goalsText, /Dormire meglio/);
  assert.match(goalsText, /Leggere ogni sera/);
  assert.match(goalsText, /Bere più acqua/);
  assert.match(goalsText, /1 attivo, 1 in pausa, 1 completato/);
  assert.match(goalsText, /1\/2 passaggi completati, 1 rimanenti/);
  assert.match(goalsText, /In totale hai completato 2 passaggi su 4 \(2 rimanenti\)/);
  assertNoInternalJargon(goalsText);

  const plansText = buildPlansSummaryText(fixtures.plans);
  assert.match(plansText, /Camminata mattutina/);
  assert.match(plansText, /Studio inglese serale/);
  assert.match(plansText, /1 attivo, 1 sospeso/);
  assert.match(plansText, /1\/2 attività completate, 1 in sospeso, avanzamento 50%/);
  assert.match(plansText, /0\/1 attività completate, 0 in sospeso, 1 in pausa, avanzamento 0%/);
  assert.match(plansText, /1 attività completate e 1 attività ancora in sospeso \(1 in pausa\)/);
  assertNoInternalJargon(plansText);

  const progressText = buildProgressSummaryText({
    goals: fixtures.goals,
    plans: fixtures.plans,
    missions: fixtures.missions,
  });
  assert.match(progressText, /Obiettivi:/);
  assert.match(progressText, /Piani:/);
  assert.match(progressText, /Micro-missioni completate registrate: 1 \(Respirazione lenta 3 minuti\)/);
  assert.match(progressText, /passaggi: 2 completati e 2 rimanenti/);
  // Nessuna diagnosi psicologica o previsione non supportata
  assert.doesNotMatch(progressText, /diagnosi|dimostra che|sicuramente raggiungerai|prognosi/i);
  assertNoInternalJargon(progressText);

  // Lettura singola entità via V2.1 -> V2.3
  const parsedSingleGoal = parseConversationalIntentV2(
    'Mostrami l\'obiettivo "Dormire meglio"'
  );
  assert.equal(parsedSingleGoal.matched, true);
  const resSingleGoal = resolveConversationalEntities({
    parsed: parsedSingleGoal,
    goals: fixtures.goals,
    plans: fixtures.plans,
  });
  const singleGoalResp = buildConversationalV2Response({
    intent: "READ_GOALS",
    resolution: resSingleGoal,
    goals: fixtures.goals,
    plans: fixtures.plans,
  });
  assert.equal(singleGoalResp.kind, "summary");
  assert.match(singleGoalResp.text, /Dormire meglio/);
  assert.match(singleGoalResp.text, /Spegnere il telefono alle 22:30/);
  assert.match(singleGoalResp.text, /Leggere 10 pagine/);
  assertNoInternalJargon(singleGoalResp.text);

  // Lettura singola entità inesistente -> not_found onesto senza inventare dati
  const parsedMissing = parseConversationalIntentV2(
    'Mostrami l\'obiettivo "Obiettivo Inesistente 999"'
  );
  assert.equal(parsedMissing.matched, true);
  const resMissing = resolveConversationalEntities({
    parsed: parsedMissing,
    goals: fixtures.goals,
    plans: fixtures.plans,
  });
  const missingResp = buildConversationalV2Response({
    intent: "READ_GOALS",
    resolution: resMissing,
    goals: fixtures.goals,
    plans: fixtures.plans,
  });
  assert.equal(missingResp.kind, "not_found");
  assert.match(missingResp.text, /Non ho trovato/i);
});

test("V2.3 — Riepiloghi senza dati e con dati parziali/mancanti non inventano obiettivi, attività o date", () => {
  const emptyGoals = buildContextualSummaryResponse({
    intent: "READ_GOALS",
    goals: [],
    plans: [],
  });
  assert.equal(emptyGoals.kind, "summary");
  assert.match(emptyGoals.text, /non risultano obiettivi salvati/i);
  assertNoInternalJargon(emptyGoals.text);

  const emptyPlans = buildContextualSummaryResponse({
    intent: "READ_PLANS",
    goals: [],
    plans: [],
  });
  assert.match(emptyPlans.text, /non hai piani salvati/i);

  const emptyProgress = buildContextualSummaryResponse({
    intent: "READ_PROGRESS_SUMMARY",
    goals: [],
    plans: [],
    missions: [],
  });
  assert.match(emptyProgress.text, /non risultano ancora obiettivi, piani o progressi registrati/i);

  const emptyTimeline = buildContextualSummaryResponse({
    intent: "READ_TIMELINE",
    goals: [],
    plans: [],
    missions: [],
  });
  assert.match(emptyTimeline.text, /non ci sono eventi registrati/i);

  const emptyWeekly = buildContextualSummaryResponse({
    intent: "READ_WEEKLY_REFLECTION",
    goals: [],
    plans: [],
    missions: [],
  });
  assert.match(emptyWeekly.text, /non risultano attività, modifiche agli obiettivi o progressi/i);

  // Obiettivo privo di passaggi e piano privo di attività/scadenza
  const bareGoal: GrowthGoal = {
    id: "goal-bare",
    title: "Camminare dopo pranzo",
    status: "attivo",
    steps: [],
    createdAt: "2026-12-08T08:00:00.000Z",
    updatedAt: "2026-12-08T08:00:00.000Z",
    history: [],
  };
  const barePlan: PersonalPlan = {
    id: "plan-bare",
    title: "Pausa pomeridiana",
    declaredGoal: "Pausa pomeridiana",
    desiredOutcome: "",
    horizon: "daily",
    status: "active",
    createdAt: "2026-12-08T08:00:00.000Z",
    updatedAt: "2026-12-08T08:00:00.000Z",
    targetDate: "",
    constraints: [],
    dailyMinutesLimit: 10,
    uncertainties: [],
    tasks: [],
    revisions: [],
    reasoningSummary: "",
    progressPercent: 0,
    source: "local",
    sessionOnly: true,
  };

  const singleBareGoalResp = buildContextualSummaryResponse({
    intent: "READ_GOALS",
    goals: [bareGoal],
    resolution: {
      status: "resolved_read",
      intent: "READ_GOALS",
      domain: "goal",
      slots: {},
      target: { kind: "goal", goal: bareGoal },
      message: "ok",
    },
  });
  assert.match(singleBareGoalResp.text, /non ci sono passaggi salvati/i);

  const singleBarePlanResp = buildContextualSummaryResponse({
    intent: "READ_PLANS",
    plans: [barePlan],
    resolution: {
      status: "resolved_read",
      intent: "READ_PLANS",
      domain: "plan",
      slots: {},
      target: { kind: "plan", plan: barePlan },
      message: "ok",
    },
  });
  assert.match(singleBarePlanResp.text, /non ci sono attività salvate/i);
  assert.doesNotMatch(singleBarePlanResp.text, /scadenza indicata/i);
});

test("V2.3 — Memoria AI disattivata di default e isolamento di timeline/riflessione dai check-in senza consenso", () => {
  const fixtures = createSampleFixtures();

  // Anche se checkIns viene passato, con aiMemoryConsentEnabled non attivo (default false) NON deve leggere o esporre dati di check-in
  const weeklyWithoutConsent = buildContextualSummaryResponse({
    intent: "READ_WEEKLY_REFLECTION",
    goals: fixtures.goals,
    plans: fixtures.plans,
    missions: fixtures.missions,
    checkIns: fixtures.checkIns,
    nowIso: "2026-12-08T10:00:00.000Z",
  });
  assert.equal(weeklyWithoutConsent.aiMemoryEnabled, false);
  assert.equal(weeklyWithoutConsent.aiMemorySynced, false);
  assert.doesNotMatch(weeklyWithoutConsent.text, /Stress percepito elevato|Teso|8\/10/);

  const timelineWithoutConsent = buildContextualSummaryResponse({
    intent: "READ_TIMELINE",
    goals: fixtures.goals,
    plans: fixtures.plans,
    missions: fixtures.missions,
    checkIns: fixtures.checkIns,
    nowIso: "2026-12-08T10:00:00.000Z",
  });
  assert.equal(timelineWithoutConsent.aiMemoryEnabled, false);
  assert.equal(timelineWithoutConsent.aiMemorySynced, false);
  assert.doesNotMatch(timelineWithoutConsent.text, /Check-in:/);
  assert.match(timelineWithoutConsent.text, /Dormire meglio|Respirazione lenta 3 minuti/);

  // Proposta di mutazione locale resta sempre aiMemoryEnabled=false / aiMemorySynced=false
  const propResp = buildProposalConfirmationResponse({
    intent: "CREATE_GOAL",
    proposal: {
      proposalId: "prop-privacy",
      intent: "CREATE_GOAL",
      domain: "goal",
      createdAt: "2026-12-08T09:00:00.000Z",
      expiresAt: "2026-12-08T09:05:00.000Z",
      expectedSnapshotRevision: 1,
      slots: { title: "Stretching serale" },
      proposalDigest: "v2p-aaaa1111-bbbb2222",
    },
  });
  assert.equal(propResp.aiMemoryEnabled, false);
  assert.equal(propResp.aiMemorySynced, false);
});
