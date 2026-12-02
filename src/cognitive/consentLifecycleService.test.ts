import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, it } from "node:test";
import {
  ADAPTIVE_LEARNING_STORAGE_KEY,
  AdaptiveLearningEngine,
} from "./adaptiveLearningEngine";
import { AssociativeRetrievalEngine } from "./associativeRetrievalEngine";
import {
  isAssociativeBundleFresh,
  retrieveAssociativeContextSync,
} from "./associativeSynapticAdapter";
import { CognitiveCoordinator } from "./cognitiveCoordinator";
import {
  AI_MEMORY_CONSENT_STORAGE_KEY,
  ConsentLifecycleService,
  getConsentLifecycleService,
  LEARNING_CONSENT_STORAGE_KEY,
  readPersistedLearningConsentReadOnly,
  resetConsentLifecycleServiceForTests,
} from "./consentLifecycleService";
import { ExperienceGraphEngine } from "./experienceGraphEngine";
import {
  KNOWLEDGE_EVOLUTION_STORAGE_KEY,
  KnowledgeEvolutionStore,
} from "./knowledgeEvolutionStore";
import { orchestratePersonalContext } from "../context/contextOrchestrator";
import { LEARNING_CONSENT_STORAGE_KEY as DASHBOARD_KEY_ALIAS } from "../components/CognitiveEvolutionDashboard";
import { loadPersistedLearningConsentReadOnly } from "../components/MetaCognitiveDashboard";
import { createEmptyLongTermMemory } from "../memory/extractor";
import { AuraMemoryStore, MEMORY_STORAGE_KEYS } from "../memory/storage";
import { MemoryStorageAdapter, type MinimalWebStorage } from "../persistence/storageAdapters";
import type { StorageAdapter } from "../persistence/types";

function createGraphWithRetrieval(storage: StorageAdapter) {
  const memoryStore = new AuraMemoryStore(storage);
  const experienceGraph = new ExperienceGraphEngine(storage);
  const retrieval = new AssociativeRetrievalEngine(experienceGraph);
  const knowledgeStore = new KnowledgeEvolutionStore(storage);
  const adaptiveEngine = new AdaptiveLearningEngine(storage);
  const service = new ConsentLifecycleService({
    storage,
    memoryStore,
    experienceGraph,
    knowledgeStore,
    adaptiveEngine,
  });
  return {
    service,
    memoryStore,
    experienceGraph,
    retrieval,
    knowledgeStore,
    adaptiveEngine,
  };
}

describe("ConsentLifecycleService (Phase 11.2.5-B & C2)", () => {
  beforeEach(() => {
    resetConsentLifecycleServiceForTests();
  });
  afterEach(() => {
    resetConsentLifecycleServiceForTests();
  });

  it("1. Empty storage initializes both consents OFF, operationalInNoConsentMode=false, and only session_ephemeral allowed", () => {
    const storage = new MemoryStorageAdapter();
    const { service } = createGraphWithRetrieval(storage);

    const snap = service.getSnapshot();
    assert.equal(snap.consentState.aiMemoryConsent, false);
    assert.equal(snap.consentState.learningConsent, false);
    assert.equal(snap.operationalInNoConsentMode, false);
    assert.equal(snap.storageAvailable, true);
    assert.equal(snap.corrupted, false);
    assert.equal(snap.sessionEphemeralActive, true);
    assert.deepEqual(snap.allowedScopes, ["session_ephemeral"]);
    assert.equal(snap.consentEpoch, 1);

    const opAccess = service.assertAccess({
      operation: "retrieve",
      scope: "operational",
    });
    assert.equal(opAccess.allowed, false);
    assert.equal(opAccess.failClosed, true);
  });

  it("2. Keeps AI Memory and Adaptive Learning consents strictly independent", () => {
    const storage = new MemoryStorageAdapter();
    const { service, experienceGraph, knowledgeStore } =
      createGraphWithRetrieval(storage);
    const nowIso = "2026-11-29T10:00:00.000Z";

    // Grant only AI Memory
    const aiGrant = service.grantAiMemoryConsent(nowIso);
    assert.equal(aiGrant.allowed, true);
    assert.equal(aiGrant.snapshot.consentState.aiMemoryConsent, true);
    assert.equal(aiGrant.snapshot.consentState.learningConsent, false);
    assert.deepEqual(aiGrant.snapshot.allowedScopes, [
      "operational",
      "ai_memory",
      "session_ephemeral",
    ]);

    // Grant only Learning next -> both ON
    const learnGrant = service.grantLearningConsent(nowIso);
    assert.equal(learnGrant.allowed, true);
    assert.equal(learnGrant.snapshot.consentState.aiMemoryConsent, true);
    assert.equal(learnGrant.snapshot.consentState.learningConsent, true);

    // Seed learning data + associative learning node
    knowledgeStore.proposeEntry(
      service.getLearningConsentState(),
      {
        title: "Pausa breve pomodorini",
        content: "Sessioni da 20 minuti aumentano la continuità.",
        evidenceType: "observed_behavior",
        epistemicTag: "fatto_osservato",
        confidence: 0.85,
        dataSource: "ExperienceAnalyzer",
        uncertaintyNote: "Osservazione locale.",
        nowIso,
      }
    );
    experienceGraph.upsertNode(
      {
        id: "learn-node-1",
        kind: "experience_pattern",
        label: "Pattern energia mattutina",
        summary: "Maggiore focus al mattino.",
        consentScope: "learning",
        provenance: {
          sourceEngine: "ExperienceAnalyzer",
          evidenceType: "observed_behavior",
          epistemicTag: "fatto_osservato",
        },
        reliability: 0.85,
        validationStatus: "observed",
        nowIso,
      },
      service.getLearningConsentState()
    );

    // Revoke AI Memory -> Learning remains ON and its data remains intact
    const aiRevoke = service.revokeAiMemoryConsent({ nowIso });
    assert.equal(aiRevoke.revoked, true);
    assert.equal(aiRevoke.snapshot.consentState.aiMemoryConsent, false);
    assert.equal(aiRevoke.snapshot.consentState.learningConsent, true);
    const learnCheck = knowledgeStore.listEntries(service.getLearningConsentState());
    assert.equal(learnCheck.allowed, true);
    assert.equal(learnCheck.data?.length, 1);

    // Re-grant AI Memory, then revoke Learning -> AI Memory stays ON
    service.grantAiMemoryConsent(nowIso);
    const learnRevoke = service.revokeLearningConsent({ nowIso });
    assert.equal(learnRevoke.revoked, true);
    assert.equal(learnRevoke.snapshot.consentState.aiMemoryConsent, true);
    assert.equal(learnRevoke.snapshot.consentState.learningConsent, false);

    // updateAuthorizations preserves independence
    const upd = service.updateAuthorizations({
      aiMemoryConsent: false,
      learningConsent: true,
      nowIso,
    });
    assert.equal(upd.allowed, true);
    assert.equal(upd.snapshot.consentState.aiMemoryConsent, false);
    assert.equal(upd.snapshot.consentState.learningConsent, true);
  });

  it("3. Revoking AI Memory immediately blocks access, clears AuraMemoryStore + ai_memory partition + cross-scope links while preserving learning", () => {
    const storage = new MemoryStorageAdapter();
    const { service, memoryStore, experienceGraph } =
      createGraphWithRetrieval(storage);
    const nowIso = "2026-11-29T10:10:00.000Z";

    service.grantAiMemoryConsent(nowIso);
    service.grantLearningConsent(nowIso);
    const allOn = service.getLearningConsentState();

    memoryStore.saveShortTermMemory([
      { role: "user", text: "Mi aiuta camminare la sera", time: "10:00" },
    ]);
    memoryStore.saveLongTermMemory({
      ...createEmptyLongTermMemory(),
      preferences: ["Camminata serale"],
    });
    memoryStore.saveCheckIn({ date: nowIso, stress: 4, mood: "Sereno" });

    experienceGraph.upsertNode(
      {
        id: "op-node-1",
        kind: "goal",
        label: "Camminare ogni giorno",
        summary: "Obiettivo operativo attivo.",
        consentScope: "operational",
        provenance: {
          sourceEngine: "GrowthEngine",
          evidenceType: "explicit_feedback",
          epistemicTag: "fatto_osservato",
        },
        reliability: 0.9,
        validationStatus: "confirmed",
        nowIso,
      },
      allOn
    );
    experienceGraph.upsertNode(
      {
        id: "mem-node-1",
        kind: "preference",
        label: "Preferenza serale",
        summary: "Preferisce camminare dopo cena.",
        consentScope: "ai_memory",
        provenance: {
          sourceEngine: "MemoryEngineV1",
          evidenceType: "explicit_feedback",
          epistemicTag: "fatto_osservato",
        },
        reliability: 0.92,
        validationStatus: "confirmed",
        nowIso,
      },
      allOn
    );
    experienceGraph.upsertNode(
      {
        id: "learn-node-keep",
        kind: "experience_pattern",
        label: "Ritmo sostenibile",
        summary: "Micro-passi da 10 minuti.",
        consentScope: "learning",
        provenance: {
          sourceEngine: "ExperienceAnalyzer",
          evidenceType: "observed_behavior",
          epistemicTag: "fatto_osservato",
        },
        reliability: 0.88,
        validationStatus: "observed",
        nowIso,
      },
      allOn
    );
    experienceGraph.upsertEdge(
      {
        sourceNodeId: "op-node-1",
        targetNodeId: "mem-node-1",
        sourceScope: "operational",
        targetScope: "ai_memory",
        relationType: "supports",
        provenance: {
          createdByEngine: "ContinuityEngine",
          evidenceType: "observed_behavior",
          epistemicTag: "fatto_osservato",
          supportingEvidenceIds: ["e1"],
          supportingNote: "La preferenza serale supporta la camminata.",
        },
        weight: 0.85,
        validationStatus: "observed",
        nowIso,
      },
      allOn
    );

    const revokeRes = service.revokeAiMemoryConsent({ nowIso });
    assert.equal(revokeRes.revoked, true);
    assert.equal(revokeRes.dataCleared, true);
    assert.equal(revokeRes.partialFailure, false);

    // AuraMemoryStore keys removed
    assert.equal(storage.getItem(MEMORY_STORAGE_KEYS.shortTerm), null);
    assert.equal(storage.getItem(MEMORY_STORAGE_KEYS.longTerm), null);
    assert.equal(storage.getItem(MEMORY_STORAGE_KEYS.checkIns), null);

    // ai_memory partition removed & access blocked
    assert.equal(storage.getItem("aura_assoc_graph_memory_v1"), null);
    const readAi = service.assertAccess({
      operation: "read",
      scope: "ai_memory",
    });
    assert.equal(readAi.allowed, false);
    assert.equal(readAi.blockedBy, "ai_memory_consent");

    // Operational & Learning partitions remain intact, cross-scope edges gone
    const learnExport = experienceGraph.exportAuthorizedGraph(
      service.getLearningConsentState(),
      { scopes: ["learning"], nowIso }
    );
    assert.equal(learnExport.partitions.learning?.nodes.length, 1);
    const opRaw = storage.getItem("aura_assoc_graph_operational_v1");
    assert.ok(opRaw);
    const opParsed = JSON.parse(opRaw) as { nodes: unknown[]; edges: unknown[] };
    assert.equal(opParsed.nodes.length, 1);
    assert.equal(opParsed.edges.length, 0);
  });

  it("4 & 5. Revoking Learning blocks reads/writes while preserving data, and deletes ONLY when clearLearningData===true && explicitClearRequested===true", () => {
    const storage = new MemoryStorageAdapter();
    const { service, knowledgeStore, adaptiveEngine, experienceGraph } =
      createGraphWithRetrieval(storage);
    const nowIso = "2026-11-29T10:20:00.000Z";

    service.grantLearningConsent(nowIso);
    const stateOn = service.getLearningConsentState();

    knowledgeStore.proposeEntry(
      stateOn,
      {
        title: "Focus 25 min",
        content: "Blocchi da 25 minuti riducono affaticamento.",
        evidenceType: "observed_behavior",
        epistemicTag: "fatto_osservato",
        confidence: 0.8,
        dataSource: "ExperienceAnalyzer",
        uncertaintyNote: "Dati locali.",
        nowIso,
      }
    );
    const signalRes = adaptiveEngine.recordSignal(stateOn, {
      evidenceType: "observed_behavior",
      strategy: "STANDARD",
      duration: "medium",
      detail: "balanced",
      direction: "positive",
      dataSource: "ControlledLearningEngine",
      summary: "Segnale operativo completato.",
      uncertaintyNote: "Osservazione locale.",
      nowIso,
    });
    assert.equal(signalRes.allowed, true);
    experienceGraph.upsertNode(
      {
        id: "learn-only-1",
        kind: "knowledge_entry",
        label: "Conoscenza focus",
        summary: "Blocchi brevi funzionano meglio.",
        consentScope: "learning",
        provenance: {
          sourceEngine: "KnowledgeEvolutionStore",
          evidenceType: "observed_behavior",
          epistemicTag: "fatto_osservato",
        },
        reliability: 0.82,
        validationStatus: "observed",
        nowIso,
      },
      stateOn
    );

    // Revoke WITHOUT clear -> blocked immediately, data preserved on disk
    const revokePreserve = service.revokeLearningConsent({ nowIso });
    assert.equal(revokePreserve.revoked, true);
    assert.equal(revokePreserve.dataCleared, false);
    assert.notEqual(storage.getItem(KNOWLEDGE_EVOLUTION_STORAGE_KEY), null);
    assert.notEqual(storage.getItem(ADAPTIVE_LEARNING_STORAGE_KEY), null);
    assert.notEqual(storage.getItem("aura_assoc_graph_learning_v1"), null);

    const blockedRead = knowledgeStore.listEntries(service.getLearningConsentState());
    assert.equal(blockedRead.allowed, false);

    // Attempt clear WITHOUT explicitClearRequested -> refused, data still preserved
    const revokeNoExplicit = service.revokeLearningConsent({
      clearLearningData: true,
      explicitClearRequested: false,
      nowIso,
    });
    assert.equal(revokeNoExplicit.revoked, true);
    assert.equal(revokeNoExplicit.dataCleared, false);
    assert.notEqual(storage.getItem(KNOWLEDGE_EVOLUTION_STORAGE_KEY), null);
    assert.notEqual(storage.getItem("aura_assoc_graph_learning_v1"), null);

    const clearScopeNoConfirm = service.clearAuthorizedScope("learning", {
      explicitClearRequested: false,
      nowIso,
    });
    assert.equal(clearScopeNoConfirm.allowed, false);
    assert.equal(clearScopeNoConfirm.cleared, false);

    // Clear with BOTH clearLearningData === true AND explicitClearRequested === true -> deletes all learning data & graph partition
    const revokeAndClear = service.revokeLearningConsent({
      clearLearningData: true,
      explicitClearRequested: true,
      nowIso,
    });
    assert.equal(revokeAndClear.revoked, true);
    assert.equal(revokeAndClear.dataCleared, true);
    assert.equal(revokeAndClear.partialFailure, false);
    assert.equal(storage.getItem(KNOWLEDGE_EVOLUTION_STORAGE_KEY), null);
    assert.equal(storage.getItem(ADAPTIVE_LEARNING_STORAGE_KEY), null);
    assert.equal(storage.getItem("aura_assoc_graph_learning_v1"), null);
  });

  it("6. Corrupted consent JSON or invalid types fail closed only for affected consent", () => {
    const storage = new MemoryStorageAdapter();
    storage.setItem(AI_MEMORY_CONSENT_STORAGE_KEY, "{broken-json");
    storage.setItem(
      LEARNING_CONSENT_STORAGE_KEY,
      JSON.stringify({ learningConsent: true })
    );

    const { service } = createGraphWithRetrieval(storage);
    const snap1 = service.getSnapshot();
    assert.equal(snap1.consentState.aiMemoryConsent, false);
    assert.equal(snap1.aiMemoryCorrupted, true);
    assert.equal(snap1.corrupted, true);
    assert.equal(snap1.consentState.learningConsent, true);
    assert.equal(snap1.learningCorrupted, false);

    const aiAccess = service.assertAccess({
      operation: "read",
      scope: "ai_memory",
    });
    assert.equal(aiAccess.allowed, false);
    assert.equal(aiAccess.failClosed, true);

    // Contradictory learningConsent: true + revokedAt also fails closed
    storage.setItem(
      LEARNING_CONSENT_STORAGE_KEY,
      JSON.stringify({
        learningConsent: true,
        revokedAt: "2026-11-29T00:00:00.000Z",
      })
    );
    const snap2 = service.getSnapshot();
    assert.equal(snap2.consentState.learningConsent, false);
    assert.equal(snap2.learningCorrupted, true);
    assert.equal(
      readPersistedLearningConsentReadOnly(storage).learningConsent,
      false
    );
  });

  it("7. Unavailable storage blocks all persistent scopes and grants while preserving session_ephemeral", () => {
    const { service } = createGraphWithRetrieval(
      // null storage -> LocalStorageAdapter(null) with isAvailable() === false
      null as unknown as StorageAdapter
    );

    // Create service explicitly with unavailable storage
    const unavailableService = new ConsentLifecycleService(null);
    const snap = unavailableService.getSnapshot();
    assert.equal(snap.storageAvailable, false);
    assert.equal(snap.consentState.aiMemoryConsent, false);
    assert.equal(snap.consentState.learningConsent, false);
    assert.deepEqual(snap.allowedScopes, ["session_ephemeral"]);

    assert.equal(unavailableService.grantAiMemoryConsent().allowed, false);
    assert.equal(unavailableService.grantLearningConsent().allowed, false);

    for (const persistentScope of ["operational", "ai_memory", "learning"] as const) {
      const res = unavailableService.assertAccess({
        operation: "read",
        scope: persistentScope,
      });
      assert.equal(res.allowed, false);
      assert.equal(res.blockedBy, "storage_unavailable");
    }

    const sessionRes = unavailableService.assertAccess({
      operation: "read",
      scope: "session_ephemeral",
    });
    assert.equal(sessionRes.allowed, true);
    assert.ok(service);
  });

  it("8. Crisis blocks all scopes including session_ephemeral even when both consents are ON", () => {
    const storage = new MemoryStorageAdapter();
    const { service } = createGraphWithRetrieval(storage);
    service.grantAiMemoryConsent();
    service.grantLearningConsent();

    const crisisSnap = service.getSnapshot({ crisisBlocked: true });
    assert.deepEqual(crisisSnap.allowedScopes, []);
    assert.equal(crisisSnap.sessionEphemeralActive, false);

    for (const scope of [
      "operational",
      "ai_memory",
      "learning",
      "session_ephemeral",
    ] as const) {
      const access = service.assertAccess({
        operation: "retrieve",
        scope,
        crisisBlocked: true,
      });
      assert.equal(access.allowed, false);
      assert.equal(access.blockedBy, "crisis");
    }

    const clearSessionDuringCrisis = service.clearSessionEphemeral(undefined, {
      crisisBlocked: true,
    });
    assert.equal(clearSessionDuringCrisis.allowed, false);
    assert.equal(clearSessionDuringCrisis.blockedBy, "crisis");
  });

  it("9, 10 & 11. session_ephemeral operates in RAM with persistent consents OFF, forbids export, and clears RAM without touching persistent partitions", () => {
    const storage = new MemoryStorageAdapter();
    const { service, experienceGraph, retrieval } =
      createGraphWithRetrieval(storage);
    const nowIso = "2026-11-29T10:30:00.000Z";

    // Write operational node while operational is seeded directly, keep both consents OFF
    experienceGraph.upsertNode(
      {
        id: "op-persisted-1",
        kind: "plan",
        label: "Piano persistito",
        summary: "Piano operativo salvato su disco.",
        consentScope: "operational",
        provenance: {
          sourceEngine: "PlanningEngine",
          evidenceType: "observed_behavior",
          epistemicTag: "fatto_osservato",
        },
        reliability: 0.9,
        validationStatus: "observed",
        nowIso,
      },
      service.getLearningConsentState()
    );

    // Write session_ephemeral node with both persistent consents OFF
    const sessionWrite = experienceGraph.upsertNode(
      {
        id: "sess-1",
        kind: "session_signal",
        label: "Focus respirazione stasera",
        summary: "L'utente sta cercando calma prima di dormire.",
        keywords: ["respirazione", "calma", "dormire"],
        consentScope: "session_ephemeral",
        provenance: {
          sourceEngine: "ContextOrchestrator",
          evidenceType: "explicit_feedback",
          epistemicTag: "fatto_osservato",
        },
        reliability: 0.9,
        validationStatus: "confirmed",
        nowIso,
      },
      service.getLearningConsentState()
    );
    assert.equal(sessionWrite.allowed, true);
    // Must never persist to storage
    assert.equal(storage.keys().some((k) => k.includes("session")), false);

    // Retrieval works for session_ephemeral with both persistent consents OFF
    const bundle = retrieveAssociativeContextSync(retrieval, {
      userMessage: "Vorrei calma e respirazione per dormire",
      consentService: service,
      nowIso,
    });
    assert.equal(bundle.allowed, true);
    assert.equal(bundle.items.length, 1);
    assert.equal(bundle.items[0].scope, "session_ephemeral");

    // 10. Export of session_ephemeral is always denied
    const exportDenied = service.assertAccess({
      operation: "export",
      scope: "session_ephemeral",
    });
    assert.equal(exportDenied.allowed, false);
    assert.equal(exportDenied.blockedBy, "consent");

    // 11. clearSessionEphemeral clears RAM only, persistent partition intact
    const cleared = service.clearSessionEphemeral(nowIso);
    assert.equal(cleared.cleared, true);
    assert.equal(cleared.removedNodesCount, 1);
    assert.equal(
      experienceGraph.getAuthorizedSessionNodes(
        service.getLearningConsentState(),
        { nowIso }
      ).nodes.length,
      0
    );
    const opRawAfterClear = storage.getItem("aura_assoc_graph_operational_v1");
    assert.ok(opRawAfterClear);
    const opParsedAfterClear = JSON.parse(opRawAfterClear) as { nodes: unknown[] };
    assert.equal(opParsedAfterClear.nodes.length, 1);
  });

  it("12. Invalidates previously authorized bundles immediately via consentEpoch upon revocation", () => {
    const storage = new MemoryStorageAdapter();
    const { service, experienceGraph, retrieval } =
      createGraphWithRetrieval(storage);
    const nowIso = "2026-11-29T10:40:00.000Z";

    service.grantAiMemoryConsent(nowIso);
    const snapBefore = service.getSnapshot();

    experienceGraph.upsertNode(
      {
        id: "mem-epoch-1",
        kind: "preference",
        label: "Meditazione guidata",
        summary: "Preferisce audio guidati brevi da 5 minuti.",
        keywords: ["meditazione", "audio", "brevi"],
        consentScope: "ai_memory",
        provenance: {
          sourceEngine: "MemoryEngineV1",
          evidenceType: "explicit_feedback",
          epistemicTag: "fatto_osservato",
        },
        reliability: 0.93,
        validationStatus: "confirmed",
        nowIso,
      },
      service.getLearningConsentState()
    );

    const bundleBefore = retrieveAssociativeContextSync(retrieval, {
      userMessage: "Hai una meditazione breve?",
      consentService: service,
      nowIso,
    });
    assert.equal(bundleBefore.allowed, true);
    assert.equal(bundleBefore.items.length, 1);
    assert.equal(bundleBefore.consentEpoch, snapBefore.consentEpoch);
    assert.equal(service.isSnapshotFresh(snapBefore), true);
    assert.equal(isAssociativeBundleFresh(bundleBefore, service), true);

    // Revoke AI Memory -> epoch advances immediately and invalidates bundleBefore
    service.revokeAiMemoryConsent({ nowIso });
    assert.equal(service.isSnapshotFresh(snapBefore), false);
    assert.equal(isAssociativeBundleFresh(bundleBefore, service), false);

    // Passing stale bundleBefore OR stale expectedConsentEpoch to ContextOrchestrator must reject it
    const orchestratedStaleBundle = orchestratePersonalContext({
      userMessage: "Hai una meditazione breve?",
      consentEnabled: true, // even if caller UI passed stale true!
      consentService: service,
      associativeBundle: bundleBefore,
    });
    assert.equal(orchestratedStaleBundle.consentEnabled, false);
    assert.equal(orchestratedStaleBundle.items.length, 0);
    assert.equal(
      orchestratedStaleBundle.associativeMeta?.staleBundleInvalidated,
      true
    );

    const retrievalWithStaleEpoch = retrieveAssociativeContextSync(retrieval, {
      userMessage: "Hai una meditazione breve?",
      consentService: service,
      expectedConsentEpoch: snapBefore.consentEpoch,
      nowIso,
    });
    assert.equal(retrievalWithStaleEpoch.allowed, false);
    assert.equal(retrievalWithStaleEpoch.failClosed, true);
  });

  it("13. Synchronizes cross-tab storage events, bumps consentEpoch, and notifies subscribers", () => {
    const storage = new MemoryStorageAdapter();
    const { service } = createGraphWithRetrieval(storage);
    const observedEpochs: number[] = [];
    const unsubscribe = service.subscribe((snap) => {
      observedEpochs.push(snap.consentEpoch);
    });

    service.grantAiMemoryConsent();
    const epochAfterGrant = service.getSnapshot().consentEpoch;

    // Simulate another tab revoking AI Memory directly in storage and firing storage event
    storage.setItem(
      AI_MEMORY_CONSENT_STORAGE_KEY,
      JSON.stringify({ enabled: false, updatedAt: "2026-11-29T10:50:00.000Z" })
    );
    const syncedSnap = service.handleStorageSync({
      key: AI_MEMORY_CONSENT_STORAGE_KEY,
      newValue: storage.getItem(AI_MEMORY_CONSENT_STORAGE_KEY),
    });

    assert.equal(syncedSnap.consentState.aiMemoryConsent, false);
    assert.ok(syncedSnap.consentEpoch > epochAfterGrant);
    assert.ok(observedEpochs.includes(syncedSnap.consentEpoch));

    // Simulate another window listener attaching & detaching cleanly
    const handlerHolder: { fn: ((e: StorageEvent) => void) | null } = {
      fn: null,
    };
    const mockWin = {
      addEventListener: (_type: string, fn: EventListenerOrEventListenerObject) => {
        handlerHolder.fn = fn as (e: StorageEvent) => void;
      },
      removeEventListener: () => {
        handlerHolder.fn = null;
      },
    } as unknown as Pick<Window, "addEventListener" | "removeEventListener">;

    const detach = service.attachWindowStorageListener(mockWin);
    assert.ok(handlerHolder.fn);

    storage.setItem(
      LEARNING_CONSENT_STORAGE_KEY,
      JSON.stringify({ learningConsent: true })
    );
    handlerHolder.fn({
      key: LEARNING_CONSENT_STORAGE_KEY,
      newValue: storage.getItem(LEARNING_CONSENT_STORAGE_KEY),
    } as StorageEvent);

    assert.equal(service.getSnapshot().consentState.learningConsent, true);
    detach();
    assert.equal(handlerHolder.fn, null);
    unsubscribe();
  });

  it("14. Deletion errors keep revocation active and explicitly report partialFailure without claiming deletion", () => {
    const backing = new Map<string, string>();
    const faultyStorage: StorageAdapter = {
      name: "FaultyStorage",
      isAvailable: () => true,
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => {
        backing.set(k, v);
      },
      removeItem: (k) => {
        if (k === MEMORY_STORAGE_KEYS.longTerm || k === "aura_assoc_graph_memory_v1") {
          throw new Error(`Disk I/O failure removing ${k}`);
        }
        backing.delete(k);
      },
      keys: () => Array.from(backing.keys()),
    };

    const { service, memoryStore, experienceGraph } =
      createGraphWithRetrieval(faultyStorage);
    const nowIso = "2026-11-29T11:00:00.000Z";

    service.grantAiMemoryConsent(nowIso);
    memoryStore.saveLongTermMemory({
      ...createEmptyLongTermMemory(),
      preferences: ["Preferenza persistente"],
    });
    experienceGraph.upsertNode(
      {
        id: "mem-fail-1",
        kind: "preference",
        label: "Preferenza fail test",
        summary: "Nodo che simula errore su removeItem.",
        consentScope: "ai_memory",
        provenance: {
          sourceEngine: "MemoryEngineV1",
          evidenceType: "explicit_feedback",
          epistemicTag: "fatto_osservato",
        },
        reliability: 0.9,
        validationStatus: "confirmed",
        nowIso,
      },
      service.getLearningConsentState()
    );

    const res = service.revokeAiMemoryConsent({ nowIso });
    assert.equal(res.revoked, true);
    assert.equal(res.dataCleared, false);
    assert.equal(res.partialFailure, true);
    assert.ok(res.errors.length > 0);
    assert.match(res.reason, /parziale/i);
    // Revocation MUST stay active despite partial deletion failure
    assert.equal(service.getSnapshot().consentState.aiMemoryConsent, false);
    assert.equal(
      service.assertAccess({ operation: "read", scope: "ai_memory" }).allowed,
      false
    );
    assert.equal(memoryStore.getConsent().enabled, false);
    assert.deepEqual(memoryStore.getLongTermMemory().preferences, []);
  });

  it("15. Preserves key compatibility and prevents ControlledLearningEngine active initialization without consent in CognitiveCoordinator", async () => {
    assert.equal(DASHBOARD_KEY_ALIAS, LEARNING_CONSENT_STORAGE_KEY);

    const storage = new MemoryStorageAdapter();
    assert.equal(
      loadPersistedLearningConsentReadOnly(storage).learningConsent,
      false
    );

    // Without learning consent -> ControlledLearningEngine MUST start disabled
    const coordNoConsent = new CognitiveCoordinator(undefined, storage);
    const resOff = await coordNoConsent.execute({
      input: "Ciao AURA, come va?",
      consentEnabled: false,
      storage,
    });
    assert.equal(resOff.data?.learningEnabled, false);
    assert.equal(
      resOff.selectedEngines.includes("controlled_learning_engine"),
      false
    );

    // With learning consent persisted -> ControlledLearningEngine initializes active
    storage.setItem(
      LEARNING_CONSENT_STORAGE_KEY,
      JSON.stringify({ learningConsent: true })
    );
    const coordWithConsent = new CognitiveCoordinator(undefined, storage);
    const resOn = await coordWithConsent.execute({
      input: "Ciao AURA, come va?",
      consentEnabled: false,
      storage,
    });
    assert.equal(resOn.data?.learningEnabled, true);
    assert.equal(
      resOn.selectedEngines.includes("controlled_learning_engine"),
      true
    );

    // Revoking via service immediately disables ControlledLearningEngine on next execute
    const svc = new ConsentLifecycleService(storage);
    svc.revokeLearningConsent();
    const resAfterRevoke = await coordWithConsent.execute({
      input: "Ciao AURA, come va?",
      consentEnabled: false,
      storage,
    });
    assert.equal(resAfterRevoke.data?.learningEnabled, false);
    assert.equal(
      resAfterRevoke.selectedEngines.includes("controlled_learning_engine"),
      false
    );
  });

  it("16. getConsentLifecycleService returns shared default singleton, isolates custom storages, and resets cleanly for tests", () => {
    const defaultA = getConsentLifecycleService();
    const defaultB = getConsentLifecycleService();
    assert.equal(defaultA, defaultB);

    const storageA = new MemoryStorageAdapter();
    const storageB = new MemoryStorageAdapter();
    const svcA1 = getConsentLifecycleService(storageA);
    const svcA2 = getConsentLifecycleService(storageA);
    const svcB = getConsentLifecycleService(storageB);

    assert.equal(svcA1, svcA2);
    assert.notEqual(svcA1, svcB);

    svcA1.grantLearningConsent();
    assert.equal(svcA2.getSnapshot().consentState.learningConsent, true);
    assert.equal(svcB.getSnapshot().consentState.learningConsent, false);

    resetConsentLifecycleServiceForTests();
    const svcAAfterReset = getConsentLifecycleService(storageA);
    assert.notEqual(svcAAfterReset, svcA1);
  });

  it("17. External grant -> revoke -> grant cycle advances consentEpoch via aiMemoryUpdatedAt signature change", () => {
    const storage = new MemoryStorageAdapter();
    const svc = getConsentLifecycleService(storage);

    storage.setItem(
      AI_MEMORY_CONSENT_STORAGE_KEY,
      JSON.stringify({ enabled: true, updatedAt: "2026-12-01T08:00:00.000Z" })
    );
    const s1 = svc.getSnapshot();
    assert.equal(s1.consentState.aiMemoryConsent, true);

    storage.setItem(
      AI_MEMORY_CONSENT_STORAGE_KEY,
      JSON.stringify({ enabled: false, updatedAt: "2026-12-01T08:01:00.000Z" })
    );
    const s2 = svc.getSnapshot();
    assert.equal(s2.consentState.aiMemoryConsent, false);
    assert.ok(s2.consentEpoch > s1.consentEpoch);

    storage.setItem(
      AI_MEMORY_CONSENT_STORAGE_KEY,
      JSON.stringify({ enabled: true, updatedAt: "2026-12-01T08:02:00.000Z" })
    );
    const s3 = svc.getSnapshot();
    assert.equal(s3.consentState.aiMemoryConsent, true);
    assert.ok(s3.consentEpoch > s2.consentEpoch);
  });

  it("18. WebStorage getItem throwing (e.g. SecurityError) marks ConsentLifecycleSnapshot as corrupted and failClosed", () => {
    const throwingWebStorage: MinimalWebStorage = {
      getItem: () => {
        const err = new Error("SecurityError: access denied");
        err.name = "SecurityError";
        throw err;
      },
      setItem: () => {},
      removeItem: () => {},
    };

    const svc = new ConsentLifecycleService(throwingWebStorage);
    const snap = svc.getSnapshot();
    assert.equal(snap.corrupted, true);
    assert.equal(snap.aiMemoryCorrupted, true);
    assert.equal(snap.learningCorrupted, true);
    assert.equal(snap.failClosed, true);
    assert.equal(snap.consentState.aiMemoryConsent, false);
    assert.equal(snap.consentState.learningConsent, false);
  });

  it("19. Keeps AuraMemoryStore fail-closed if consent revocation persistence throws", () => {
    const backing = new Map<string, string>();
    let failConsentWrite = false;
    const storage: StorageAdapter = {
      name: "FlakyRevokeStorage",
      isAvailable: () => true,
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => {
        if (k === AI_MEMORY_CONSENT_STORAGE_KEY && failConsentWrite) {
          throw new Error("QuotaExceededError");
        }
        backing.set(k, v);
      },
      removeItem: (k) => {
        backing.delete(k);
      },
      keys: () => Array.from(backing.keys()),
    };

    const memoryStore = new AuraMemoryStore(storage);
    const svc = getConsentLifecycleService({ storage, memoryStore });
    svc.grantAiMemoryConsent("2026-12-01T09:00:00.000Z");
    assert.equal(
      memoryStore.saveCheckIn({ date: "2026-12-01", mood: "Calmo", stress: 3 }).length,
      1
    );

    failConsentWrite = true;
    const rev = svc.revokeAiMemoryConsent({ nowIso: "2026-12-01T09:05:00.000Z" });
    assert.equal(rev.revoked, true);
    assert.equal(rev.partialFailure, true);
    assert.equal(rev.snapshot.failClosed, true);
    assert.equal(rev.snapshot.consentState.aiMemoryConsent, false);
    assert.equal(memoryStore.hasConsent(), false);
    assert.equal(memoryStore.getCheckIns().length, 0);
    assert.equal(new AuraMemoryStore(storage).hasConsent(), false);
  });
});
