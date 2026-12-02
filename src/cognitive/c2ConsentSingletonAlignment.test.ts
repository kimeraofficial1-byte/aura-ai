import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import { generateAuraReplyStream } from "../../server/auraAgent";
import { validateChatRequest } from "../../server/safety";
import { buildNeutralChatRequestPayload } from "../App";
import { KnowledgeEvolutionStore } from "./knowledgeEvolutionStore";
import {
  executeManualMetaAnalysis,
  executeSaveProposalWithLifecycle,
  isMetaLearningSnapshotAllowed,
} from "../components/MetaCognitiveDashboard";
import {
  createProactiveLearningEngineForConsent,
  isProactiveLearningAllowed,
  recordProactiveLearningInteraction,
} from "../components/ProactiveDashboard";
import { orchestratePersonalContext } from "../context/contextOrchestrator";
import { createEmptyLongTermMemory } from "../memory/extractor";
import { AuraMemoryStore, MEMORY_STORAGE_KEYS } from "../memory/storage";
import { runOrchestration } from "../orchestration/orchestrationEngine";
import {
  MemoryStorageAdapter,
  type MinimalWebStorage,
} from "../persistence/storageAdapters";
import { DataRepository } from "../persistence/dataManagement";
import type { StorageAdapter } from "../persistence/types";
import { createPlan } from "../planning/planningEngine";
import { ControlledLearningEngine } from "../proactive/controlledLearningEngine";
import { analyzeProactiveOpportunities } from "../proactive/proactiveEngine";
import type { ProactiveOpportunityV2 } from "../proactive/types";
import { runStructuredReasoning } from "../reasoning/reasoningEngine";
import { CognitiveCoordinator } from "./cognitiveCoordinator";
import {
  AI_MEMORY_CONSENT_STORAGE_KEY,
  ConsentLifecycleService,
  getConsentLifecycleService,
  LEARNING_CONSENT_STORAGE_KEY,
  resetConsentLifecycleServiceForTests,
} from "./consentLifecycleService";
import type { MetaLearningProposal } from "./metaLearningBridge";
import { UnifiedCognitiveOrchestrator } from "./unifiedCognitiveOrchestrator";

function makeSampleProposal(): MetaLearningProposal {
  return {
    id: "c2-prop-1",
    targetEngine: "KnowledgeEvolutionStore",
    status: "proposed",
    requiresExplicitUserApproval: true,
    userExplicitApproval: false,
    autoApplied: false,
    title: "Micro-sessioni da 15 minuti",
    rationale: "Osservati completamenti regolari su blocchi brevi.",
    supportingDataSources: ["ExperienceAnalyzer"],
    supportingEvidence: ["3 task completati da 15 minuti"],
    epistemicTag: "fatto_osservato",
    confidence: 0.85,
    knowledgeProposalPayload: {
      title: "Micro-sessioni da 15 minuti",
      content: "Usare blocchi brevi da 15 minuti quando la stanchezza è moderata.",
      evidenceType: "observed_behavior",
      epistemicTag: "fatto_osservato",
      confidence: 0.85,
      dataSource: "ExperienceAnalyzer",
      uncertaintyNote: "Richiede conferma esplicita utente.",
    },
  };
}

describe("Fase 11.2.5-C2 — Centralized Consent Singleton & Learning Consent Alignment", () => {
  beforeEach(() => {
    resetConsentLifecycleServiceForTests();
  });

  afterEach(() => {
    resetConsentLifecycleServiceForTests();
  });

  it("1. Restituisce lo stesso singleton nello stesso tab/processo e gestisce listener window con reference counting", () => {
    const a = getConsentLifecycleService();
    const b = getConsentLifecycleService();
    assert.equal(a, b);

    // Simula window con localStorage condiviso
    const origWindow = (globalThis as { window?: unknown }).window;
    const lsMap = new Map<string, string>();
    const fakeLocalStorage: MinimalWebStorage = {
      getItem: (k) => lsMap.get(k) ?? null,
      setItem: (k, v) => lsMap.set(k, v),
      removeItem: (k) => lsMap.delete(k),
    };
    let addCalls = 0;
    let removeCalls = 0;
    let activeHandler: ((e: StorageEvent) => void) | null = null;
    const fakeWin = {
      localStorage: fakeLocalStorage,
      addEventListener: (_type: string, fn: (e: StorageEvent) => void) => {
        addCalls += 1;
        activeHandler = fn;
      },
      removeEventListener: (_type: string, fn: (e: StorageEvent) => void) => {
        removeCalls += 1;
        if (activeHandler === fn) activeHandler = null;
      },
    };

    const detachWin = fakeWin as unknown as Pick<
      Window,
      "addEventListener" | "removeEventListener"
    >;

    try {
      resetConsentLifecycleServiceForTests();
      (globalThis as { window?: unknown }).window = fakeWin;

      const sDefault = getConsentLifecycleService();
      const sWithWindowLs = getConsentLifecycleService(fakeLocalStorage);
      assert.equal(sDefault, sWithWindowLs);

      const detach1 = sDefault.attachWindowStorageListener(detachWin);
      const detach2 = sDefault.attachWindowStorageListener(detachWin);
      assert.equal(addCalls, 1);
      assert.ok(activeHandler);

      // Unmount di un componente figlio (detach2) NON deve rimuovere il listener finché resta detach1 attivo
      detach2();
      assert.equal(removeCalls, 0);
      assert.ok(activeHandler);

      // Solo quando anche l'ultimo componente fa unmount il listener viene rimosso
      detach1();
      assert.equal(removeCalls, 1);
      assert.equal(activeHandler, null);
    } finally {
      resetConsentLifecycleServiceForTests();
      if (origWindow === undefined) {
        delete (globalThis as { window?: unknown }).window;
      } else {
        (globalThis as { window?: unknown }).window = origWindow;
      }
    }
  });

  it("2. Isola completamente le istanze quando vengono passati storage personalizzati differenti", () => {
    const storageA = new MemoryStorageAdapter();
    const storageB = new MemoryStorageAdapter();

    const svcA = getConsentLifecycleService(storageA);
    const svcB = getConsentLifecycleService(storageB);
    const svcA2 = getConsentLifecycleService({ storage: storageA });

    assert.equal(svcA, svcA2);
    assert.notEqual(svcA, svcB);

    svcA.grantAiMemoryConsent("2026-12-01T10:00:00.000Z");
    svcA.grantLearningConsent("2026-12-01T10:00:00.000Z");

    assert.equal(svcA.getSnapshot().consentState.aiMemoryConsent, true);
    assert.equal(svcA.getSnapshot().consentState.learningConsent, true);
    assert.equal(svcB.getSnapshot().consentState.aiMemoryConsent, false);
    assert.equal(svcB.getSnapshot().consentState.learningConsent, false);
  });

  it("3. ControlledLearningEngine e UnifiedCognitiveOrchestrator partono OFF in modalità fail-closed senza consenso", async () => {
    const engine = new ControlledLearningEngine();
    assert.equal(engine.isEnabled(), false);
    engine.recordInteraction("planning", "accepted");
    assert.equal(engine.getInteractionCount(), 0);

    const storage = new MemoryStorageAdapter();
    const repo = new DataRepository(storage);
    repo.savePlans([
      createPlan({
        declaredGoal: "Studiare TypeScript",
        horizon: "daily",
        consentEnabled: false,
      }),
    ]);

    const orchestrator = new UnifiedCognitiveOrchestrator({
      storage,
      repository: repo,
    });
    assert.equal(orchestrator.getLearningEngine().isEnabled(), false);

    const sampleOpp: ProactiveOpportunityV2 = {
      id: "opp-1",
      dedupeKey: "k:1",
      title: "Passo rapido",
      description: "Descrizione",
      rationale: "Motivo",
      dataSource: "DataRepository",
      category: "initiative",
      epistemicTag: "fatto_osservato",
      priority: "media",
      confidence: 0.8,
      estimatedMinutes: 10,
      expectedBenefits: "Beneficio",
      possibleLimits: "Limite",
      status: "proposed",
      requiresConfirmationForMutation: false,
      rankScore: 50,
      generatedAt: "2026-12-01T10:00:00.000Z",
    };

    // Senza consenso learning, applyOpportunityDecision NON deve registrare interazioni
    orchestrator.applyOpportunityDecision(sampleOpp, "accepted");
    assert.equal(orchestrator.getLearningEngine().getInteractionCount(), 0);

    // Dopo grant + orchestrate, learning si abilita coerentemente
    getConsentLifecycleService(storage).grantLearningConsent();
    await orchestrator.orchestrate({
      input: "analisi proattiva",
      consentEnabled: false,
      storage,
    });
    assert.equal(orchestrator.getLearningEngine().isEnabled(), true);

    // Revoca successiva -> torna OFF immediatamente
    getConsentLifecycleService(storage).revokeLearningConsent();
    orchestrator.applyOpportunityDecision(sampleOpp, "rejected");
    assert.equal(orchestrator.getLearningEngine().isEnabled(), false);
    assert.equal(orchestrator.getLearningEngine().getInteractionCount(), 0);
  });

  it("4. I helper di ProactiveDashboard partono OFF senza consenso e bloccano recordInteraction su revoca o crisi", () => {
    const storage = new MemoryStorageAdapter();
    const consentService = getConsentLifecycleService(storage);

    const init = createProactiveLearningEngineForConsent(consentService, false);
    assert.equal(init.enabled, false);
    assert.equal(init.engine.isEnabled(), false);

    const blockedNoConsent = recordProactiveLearningInteraction({
      consentService,
      learningEngine: init.engine,
      category: "initiative",
      action: "accepted",
      crisisBlocked: false,
    });
    assert.equal(blockedNoConsent.recorded, false);
    assert.equal(init.engine.getInteractionCount(), 0);

    consentService.grantLearningConsent();
    const allowedAttempt = recordProactiveLearningInteraction({
      consentService,
      learningEngine: init.engine,
      category: "initiative",
      action: "accepted",
      crisisBlocked: false,
    });
    assert.equal(allowedAttempt.recorded, true);
    assert.equal(init.engine.getInteractionCount(), 1);

    // Crisi attiva blocca e disattiva il learning engine
    const blockedCrisis = recordProactiveLearningInteraction({
      consentService,
      learningEngine: init.engine,
      category: "initiative",
      action: "completed",
      crisisBlocked: true,
    });
    assert.equal(blockedCrisis.recorded, false);
    assert.equal(init.engine.isEnabled(), false);
    assert.equal(init.engine.getInteractionCount(), 1);
  });

  it("5. Sincronizzazione bidirezionale nello stesso tab tra dashboard diverse tramite singleton condiviso senza evento storage", () => {
    const sharedStorage = new MemoryStorageAdapter();
    const evolutionService = getConsentLifecycleService(sharedStorage);
    const proactiveService = getConsentLifecycleService(sharedStorage);
    const metaService = getConsentLifecycleService(sharedStorage);

    assert.equal(evolutionService, proactiveService);
    assert.equal(proactiveService, metaService);

    let proactiveState = false;
    let metaState = false;
    const unsubProactive = proactiveService.subscribe((snap) => {
      proactiveState = isProactiveLearningAllowed(snap, false);
    });
    const unsubMeta = metaService.subscribe((snap) => {
      metaState = isMetaLearningSnapshotAllowed(snap, false);
    });

    evolutionService.grantLearningConsent("2026-12-01T10:15:00.000Z");
    assert.equal(proactiveState, true);
    assert.equal(metaState, true);

    proactiveService.revokeLearningConsent({ nowIso: "2026-12-01T10:16:00.000Z" });
    assert.equal(proactiveState, false);
    assert.equal(metaState, false);
    assert.equal(evolutionService.getSnapshot().consentState.learningConsent, false);

    unsubProactive();
    unsubMeta();
  });

  it("6. MetaCognitiveDashboard rispetta forcedRevoked.learning e consentEpoch su analisi manuale e salvataggio proposta", () => {
    const backing = new Map<string, string>();
    let failWrite = false;
    const storage: StorageAdapter = {
      name: "MetaForcedRevokeStorage",
      isAvailable: () => true,
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => {
        if (k === LEARNING_CONSENT_STORAGE_KEY && failWrite) {
          throw new Error("Persist failed");
        }
        backing.set(k, v);
      },
      removeItem: (k) => backing.delete(k),
      keys: () => Array.from(backing.keys()),
    };

    const svc = getConsentLifecycleService(storage);
    const knowledgeStore = new KnowledgeEvolutionStore(storage);
    const grantedSnap = svc.grantLearningConsent().snapshot;

    // Simula fallimento scrittura durante la revoca: su disco resta learningConsent: true, ma forcedRevoked prevale
    failWrite = true;
    svc.revokeLearningConsent();

    const analysisWhileForced = executeManualMetaAnalysis({
      aiMemoryConsent: false,
      crisisBlocked: false,
      consentService: svc,
      repository: new DataRepository(storage),
      knowledgeStore,
    });
    assert.equal(analysisWhileForced.status, "blocked");
    assert.equal(analysisWhileForced.learningConsentActive, false);

    const saveWhileForced = executeSaveProposalWithLifecycle({
      consentService: svc,
      knowledgeStore,
      proposal: makeSampleProposal(),
      aiMemoryConsent: false,
      crisisBlocked: false,
    });
    assert.equal(saveWhileForced.allowed, false);

    // Re-grant riuscito ma epoch obsoleto rispetto a grantedSnap -> comunque bloccato
    failWrite = false;
    svc.grantLearningConsent();
    const saveWithStaleEpoch = executeSaveProposalWithLifecycle({
      consentService: svc,
      knowledgeStore,
      proposal: makeSampleProposal(),
      aiMemoryConsent: false,
      crisisBlocked: false,
      expectedConsentEpoch: grantedSnap.consentEpoch,
    });
    assert.equal(saveWithStaleEpoch.allowed, false);
  });

  it("7 & 8. CognitiveCoordinator propaga effectiveAiMemoryConsent, preserva forcedRevoked/epoch con execute({ storage }) e disattiva custom learningEngine su revoca", async () => {
    const backing = new Map<string, string>();
    let failAiRevokeWrite = false;
    const storage: StorageAdapter = {
      name: "CoordinatorStorage",
      isAvailable: () => true,
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => {
        if (k === AI_MEMORY_CONSENT_STORAGE_KEY && failAiRevokeWrite) {
          throw new Error("Disk read-only");
        }
        backing.set(k, v);
      },
      removeItem: (k) => backing.delete(k),
      keys: () => Array.from(backing.keys()),
    };

    const captured = {
      contextConsent: [] as boolean[],
      reasoningConsent: [] as boolean[],
      orchestrationConsent: [] as boolean[],
      proactiveConsent: [] as boolean[],
    };

    const customLearning = new ControlledLearningEngine(true);
    const svc = getConsentLifecycleService(storage);
    svc.grantAiMemoryConsent("2026-12-01T11:00:00.000Z");
    svc.grantLearningConsent("2026-12-01T11:00:00.000Z");

    const coordinator = new CognitiveCoordinator(
      {
        learningEngine: customLearning,
        orchestrateContext: (input) => {
          captured.contextConsent.push(input.consentEnabled);
          return orchestratePersonalContext(input);
        },
        runReasoning: (input) => {
          captured.reasoningConsent.push(input.consentEnabled ?? false);
          return runStructuredReasoning(input);
        },
        runOrchestration: async (input) => {
          captured.orchestrationConsent.push(input.consentEnabled);
          return runOrchestration(input);
        },
        analyzeProactive: (input) => {
          captured.proactiveConsent.push(input.consentEnabled);
          return analyzeProactiveOpportunities(input);
        },
      },
      storage
    );

    // Simula revoca con errore di scrittura per AI Memory + revoca Learning
    failAiRevokeWrite = true;
    svc.revokeAiMemoryConsent({ nowIso: "2026-12-01T11:05:00.000Z" });
    svc.revokeLearningConsent({ nowIso: "2026-12-01T11:05:00.000Z" });
    const epochAfterRevoke = svc.getSnapshot().consentEpoch;

    // Anche se il chiamante passa consentEnabled: true (stale UI), CognitiveCoordinator deve propagare false ovunque!
    const readRes = await coordinator.execute({
      input: "Mostrami i miei piani",
      consentEnabled: true,
      storage,
    });
    assert.equal(readRes.data?.learningEnabled, false);
    assert.equal(customLearning.isEnabled(), false);

    await coordinator.execute({
      input: "Analizza suggerimenti proattivi",
      consentEnabled: true,
      storage,
    });

    assert.deepEqual(captured.contextConsent, [false, false]);
    assert.deepEqual(captured.reasoningConsent, [false, false]);
    assert.deepEqual(captured.orchestrationConsent, [false]);
    assert.deepEqual(captured.proactiveConsent, [false]);
    // consentEpoch e forcedRevoked preservati tra chiamate con execute({ storage })
    assert.equal(getConsentLifecycleService(storage).getSnapshot().consentEpoch, epochAfterRevoke);
    assert.equal(getConsentLifecycleService(storage).getSnapshot().failClosed, true);
  });

  it("9 & 10. AuraMemoryStore resta fail-closed se la scrittura della revoca fallisce (anche su nuova istanza) e notifica onConsentChange", () => {
    const backing = new Map<string, string>();
    let failConsentWrite = false;
    const storage: StorageAdapter = {
      name: "FlakyAuraStore",
      isAvailable: () => true,
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => {
        if (k === MEMORY_STORAGE_KEYS.consent && failConsentWrite) {
          throw new Error("QuotaExceededError");
        }
        backing.set(k, v);
      },
      removeItem: (k) => backing.delete(k),
      keys: () => Array.from(backing.keys()),
    };

    const consentEvents: boolean[] = [];
    const store = new AuraMemoryStore(storage, {
      onConsentChange: (state) => consentEvents.push(state.enabled),
    });
    const svc = getConsentLifecycleService({ storage, memoryStore: store });

    svc.grantAiMemoryConsent("2026-12-01T12:00:00.000Z");
    assert.equal(
      store.saveLongTermMemory({
        ...createEmptyLongTermMemory(),
        preferences: ["Musica classica"],
      }),
      true
    );

    failConsentWrite = true;
    const rev = svc.revokeAiMemoryConsent({ nowIso: "2026-12-01T12:05:00.000Z" });
    assert.equal(rev.revoked, true);
    assert.equal(rev.partialFailure, true);

    // Anche se sul backing Map il JSON diceva enabled: true, hasConsent() resta false su store e nuova istanza
    assert.equal(store.hasConsent(), false);
    assert.deepEqual(store.getLongTermMemory().preferences, []);
    assert.deepEqual(store.saveCheckIn({ date: "2026-12-01", mood: "OK", stress: 2 }), []);

    const freshStoreSameDriver = new AuraMemoryStore(storage);
    assert.equal(freshStoreSameDriver.hasConsent(), false);

    // onConsentChange ha ricevuto sia attivazione (true) che revoca (false)
    assert.ok(consentEvents.includes(true));
    assert.equal(consentEvents[consentEvents.length - 1], false);
  });

  it("11. buildSignature() rileva il ciclo esterno grant -> revoke -> grant tramite aiMemoryUpdatedAt", () => {
    const storage = new MemoryStorageAdapter();
    const svc = getConsentLifecycleService(storage);

    const snapInit = svc.getSnapshot();
    storage.setItem(
      AI_MEMORY_CONSENT_STORAGE_KEY,
      JSON.stringify({ enabled: true, updatedAt: "2026-12-01T13:00:00.000Z" })
    );
    const snap1 = svc.getSnapshot();
    assert.ok(snap1.consentEpoch > snapInit.consentEpoch);
    assert.equal(snap1.aiMemoryUpdatedAt, "2026-12-01T13:00:00.000Z");

    storage.setItem(
      AI_MEMORY_CONSENT_STORAGE_KEY,
      JSON.stringify({ enabled: false, updatedAt: "2026-12-01T13:01:00.000Z" })
    );
    const snap2 = svc.getSnapshot();
    assert.ok(snap2.consentEpoch > snap1.consentEpoch);
    assert.equal(snap2.consentState.aiMemoryConsent, false);

    storage.setItem(
      AI_MEMORY_CONSENT_STORAGE_KEY,
      JSON.stringify({ enabled: true, updatedAt: "2026-12-01T13:02:00.000Z" })
    );
    const snap3 = svc.getSnapshot();
    assert.ok(snap3.consentEpoch > snap2.consentEpoch);
    assert.equal(snap3.consentState.aiMemoryConsent, true);
    assert.equal(snap3.aiMemoryUpdatedAt, "2026-12-01T13:02:00.000Z");
  });

  it("12. Distingue chiave assente (non corrotta) da errore reale di lettura WebStorage (corrupted=true, failClosed=true)", () => {
    const emptyWebStorage: MinimalWebStorage = {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {},
    };
    const emptySvc = getConsentLifecycleService(emptyWebStorage);
    const emptySnap = emptySvc.getSnapshot();
    assert.equal(emptySnap.corrupted, false);
    assert.equal(emptySnap.failClosed, false);

    const blockedWebStorage: MinimalWebStorage = {
      getItem: () => {
        const err = new Error("Blocked by sandbox");
        err.name = "SecurityError";
        throw err;
      },
      setItem: () => {},
      removeItem: () => {},
    };
    const blockedSvc = getConsentLifecycleService(blockedWebStorage);
    const blockedSnap = blockedSvc.getSnapshot();
    assert.equal(blockedSnap.corrupted, true);
    assert.equal(blockedSnap.aiMemoryCorrupted, true);
    assert.equal(blockedSnap.learningCorrupted, true);
    assert.equal(blockedSnap.failClosed, true);
  });

  it("13. Mantiene la netta separazione e indipendenza tra AI Memory consent e Adaptive Learning consent", () => {
    const storage = new MemoryStorageAdapter();
    const svc = getConsentLifecycleService(storage);

    svc.grantAiMemoryConsent("2026-12-01T14:00:00.000Z");
    assert.equal(svc.getSnapshot().consentState.aiMemoryConsent, true);
    assert.equal(svc.getSnapshot().consentState.learningConsent, false);
    assert.equal(svc.assertAccess({ operation: "read", scope: "learning" }).allowed, false);
    assert.equal(svc.assertAccess({ operation: "read", scope: "ai_memory" }).allowed, true);

    svc.grantLearningConsent("2026-12-01T14:01:00.000Z");
    svc.revokeAiMemoryConsent({ nowIso: "2026-12-01T14:02:00.000Z" });
    assert.equal(svc.getSnapshot().consentState.aiMemoryConsent, false);
    assert.equal(svc.getSnapshot().consentState.learningConsent, true);
    assert.equal(svc.assertAccess({ operation: "read", scope: "learning" }).allowed, true);
  });

  it("14. Preserva integralmente C1 Opzione B: nessun dato personale client entra nei prompt Gemini anche con consensi ON", async () => {
    const storage = new MemoryStorageAdapter();
    const svc = getConsentLifecycleService(storage);
    svc.grantAiMemoryConsent("2026-12-01T15:00:00.000Z");
    svc.grantLearningConsent("2026-12-01T15:00:00.000Z");

    const neutralPayload = buildNeutralChatRequestPayload("Ciao AURA, organizziamo la serata", [
      { role: "user", text: "Ciao", time: "15:00" },
    ]);
    assert.deepEqual(neutralPayload.context, {});

    const validated = validateChatRequest({
      message: neutralPayload.message,
      history: neutralPayload.history,
      context: {
        mood: "SegretoUmoreC2",
        stress: 8,
        memorySummary: "SegretoMemoriaC2",
        emotionalTrendSummary: "SegretoTrendC2",
      },
    });
    assert.equal(validated.ok, true);
    if (validated.ok) {
      assert.deepEqual(validated.data.context, {});
    }

    let capturedInstruction = "";
    await generateAuraReplyStream({
      apiKey: "test-key",
      message: "Ciao AURA, organizziamo la serata",
      history: [{ role: "user", text: "Ciao" }],
      context: {
        mood: "SegretoUmoreC2",
        stress: 8,
        memorySummary: "SegretoMemoriaC2",
      },
      clientOverride: {
        models: {
          generateContentStream: (async (req: {
            config?: { systemInstruction?: string };
          }) => {
            capturedInstruction = req.config?.systemInstruction ?? "";
            async function* chunks() {
              yield { text: "Certo, partiamo con calma." };
            }
            return chunks();
          }) as never,
        },
      } as unknown as NonNullable<
        Parameters<typeof generateAuraReplyStream>[0]["clientOverride"]
      >,
    });

    assert.doesNotMatch(capturedInstruction, /SegretoUmoreC2|SegretoMemoriaC2|8\/10/);
  });
});
