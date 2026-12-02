import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  AuthorizationLedger,
  ControlledExecutionEngine,
} from "../cognitive/authorizationLedger";
import { CognitiveTimeline } from "../cognitive/cognitiveTimeline";
import { resetConsentLifecycleServiceForTests } from "../cognitive/consentLifecycleService";
import { ExperienceGraphEngine } from "../cognitive/experienceGraphEngine";
import {
  KNOWLEDGE_EVOLUTION_STORAGE_KEY,
  KnowledgeEvolutionStore,
} from "../cognitive/knowledgeEvolutionStore";
import { createGrowthGoal } from "../growth/engine";
import { createEmptyLongTermMemory } from "../memory/extractor";
import { AuraMemoryStore, MEMORY_STORAGE_KEYS } from "../memory/storage";
import { generateAdaptiveMissionsLocal } from "../missions/engine";
import { createPlan } from "../planning/planningEngine";
import { DataRepository } from "./dataManagement";
import type { StorageAdapter } from "./types";

function makeQuotaError(msg = "QuotaExceededError: quota reached"): Error {
  const err = new Error(msg);
  err.name = "QuotaExceededError";
  return err;
}

function makeSecurityError(msg = "SecurityError: access denied"): Error {
  const err = new Error(msg);
  err.name = "SecurityError";
  return err;
}

function createFailingAdapter(options?: {
  failSet?: boolean | ((key: string) => boolean);
  failRemove?: boolean | ((key: string) => boolean);
  setError?: () => Error;
  removeError?: () => Error;
}): StorageAdapter & { backing: Map<string, string> } {
  const backing = new Map<string, string>();
  return {
    name: "FailingTestAdapter",
    backing,
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      const shouldFail =
        typeof options?.failSet === "function"
          ? options.failSet(k)
          : Boolean(options?.failSet);
      if (shouldFail) {
        throw options?.setError ? options.setError() : makeQuotaError();
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      const shouldFail =
        typeof options?.failRemove === "function"
          ? options.failRemove(k)
          : Boolean(options?.failRemove);
      if (shouldFail) {
        throw options?.removeError ? options.removeError() : makeSecurityError();
      }
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };
}

test("C3-B.4. AuraMemoryStore gestisce QuotaExceededError/SecurityError su consenso, salvataggi e revoca fail-closed", () => {
  let failConsentWrite = true;
  let failDataWrites = true;
  let failRemove = false;

  const driver = createFailingAdapter({
    failSet: (key) =>
      key === MEMORY_STORAGE_KEYS.consent ? failConsentWrite : failDataWrites,
    failRemove: (key) => failRemove && key === MEMORY_STORAGE_KEYS.shortTerm,
  });

  const store = new AuraMemoryStore(driver);

  // setConsent(true) su QuotaExceededError resta disabilitato (fail-closed) senza crash
  const deniedGrant = store.setConsent(true);
  assert.equal(deniedGrant.enabled, false);
  assert.equal(store.hasConsent(), false);
  assert.equal(store.getLastWriteResult()?.errorCode, "QUOTA_EXCEEDED");

  // Attiva consenso, poi fallisci tutti i salvataggi dati
  failConsentWrite = false;
  const granted = store.setConsent(true);
  assert.equal(granted.enabled, true);

  assert.equal(
    store.saveShortTermMemory([{ role: "user", text: "Ciao", time: "10:00" }]),
    false
  );
  assert.equal(
    store.saveLongTermMemory({
      ...createEmptyLongTermMemory(),
      preferences: ["Preferisco sessioni brevi"],
    }),
    false
  );
  const sampleMission = generateAdaptiveMissionsLocal(
    {
      availableMinutes: 10,
      energyLevel: "media",
      goals: [],
      preferences: [],
      consentEnabled: true,
      existingMissions: [],
    },
    1
  ).missions[0];
  assert.equal(store.saveMissions([sampleMission]), false);
  const sampleGoal = createGrowthGoal({ title: "Meditare" });
  assert.ok(sampleGoal);
  assert.equal(store.saveGrowthGoals([sampleGoal]), false);

  // saveCheckIn / saveEmotionalTrend NON restituiscono record non persistiti
  assert.deepEqual(
    store.saveCheckIn({ date: "2026-12-01T10:00:00.000Z", mood: "Calmo", stress: 3 }),
    []
  );
  assert.deepEqual(
    store.saveEmotionalTrend({
      id: "tr-1",
      date: "2026-12-01T10:00:00.000Z",
      primaryEmotion: "Serenità",
      secondaryEmotions: [],
      intensity: 3,
      confidence: 0.8,
      uncertain: false,
      stressSignals: [],
      source: "checkin",
    }),
    []
  );

  // Abilita scrittura dati, salva shortTerm e longTerm, poi simula errore sia in revoca che su una removeItem
  failDataWrites = false;
  assert.equal(
    store.saveShortTermMemory([{ role: "user", text: "Test", time: "10:01" }]),
    true
  );
  assert.equal(
    store.saveLongTermMemory({
      ...createEmptyLongTermMemory(),
      preferences: ["Sessioni brevi"],
    }),
    true
  );

  failConsentWrite = true;
  failRemove = true;
  const events: boolean[] = [];
  store.setOnConsentChange((s) => events.push(s.enabled));

  // Revoca non deve andare in crash e deve mantenere stato revocato fail-closed + pulizia best-effort delle altre chiavi
  const revoked = store.setConsent(false);
  assert.equal(revoked.enabled, false);
  assert.equal(store.hasConsent(), false);
  assert.equal(new AuraMemoryStore(driver).hasConsent(), false);
  assert.equal(driver.backing.get(MEMORY_STORAGE_KEYS.longTerm), undefined);
  assert.deepEqual(events, [false]);
});

test("C3-B.5. AuthorizationLedger e ControlledExecutionEngine gestiscono QuotaExceededError, revoca forzata e retention audit", () => {
  let failLedgerWrites = false;
  let failLedgerRemove = false;
  const ledgerStorage = createFailingAdapter({
    failSet: () => failLedgerWrites,
    failRemove: () => failLedgerRemove,
  });
  let failRepoWrites = false;
  const repoStorage = createFailingAdapter({
    failSet: () => failRepoWrites,
  });

  const ledger = new AuthorizationLedger(ledgerStorage);
  const repo = new DataRepository(repoStorage);
  const plan = createPlan({
    declaredGoal: "Completare task critico",
    horizon: "daily",
    consentEnabled: false,
  });
  repo.savePlans([plan]);
  const task = plan.tasks[0];
  const resourceId = `${plan.id}:${task.id}`;
  const executor = new ControlledExecutionEngine(ledger, repo);
  const nowIso = "2026-12-01T10:00:00.000Z";
  const futureIso = "2026-12-01T12:00:00.000Z";

  // 1. grantAuthorization su QuotaExceededError è fail-closed (granted = false)
  failLedgerWrites = true;
  const deniedGrant = ledger.grantAuthorization({
    actionType: "complete_plan_task",
    resourceType: "plan_task",
    resourceId,
    scope: "singolo task",
    expiresAt: futureIso,
    maxUses: 1,
    userExplicitlyConfirmed: true,
    reason: "Test quota failure",
    nowIso,
  });
  assert.equal(deniedGrant.granted, false);
  assert.equal(ledger.getLastWriteResult()?.errorCode, "QUOTA_EXCEEDED");

  // 2. Grant valido, ma execute fallisce se DataRepository hit QuotaExceededError
  failLedgerWrites = false;
  const okGrant = ledger.grantAuthorization({
    actionType: "complete_plan_task",
    resourceType: "plan_task",
    resourceId,
    scope: "singolo task",
    expiresAt: futureIso,
    maxUses: 2,
    userExplicitlyConfirmed: true,
    reason: "Esecuzione valida",
    nowIso,
  });
  assert.equal(okGrant.granted, true);
  if (!okGrant.granted) return;

  failRepoWrites = true;
  const failedExec = executor.execute({
    requestId: "req-repo-quota-fail",
    mode: "USER-AUTHORIZED",
    authorizationId: okGrant.authorization.id,
    actionType: "complete_plan_task",
    resourceType: "plan_task",
    resourceId,
    scope: "singolo task",
    executionConfirmedByUser: true,
    nowIso,
  });
  assert.equal(failedExec.executed, false);
  assert.equal(repo.getPlans()[0].tasks[0].status, task.status);

  // 3. Revoca forzata resta attiva anche se setItem fallisce durante revokeAuthorization
  failRepoWrites = false;
  failLedgerWrites = true;
  assert.equal(ledger.revokeAuthorization(okGrant.authorization.id, "Revoca urgente", nowIso), true);
  assert.equal(ledger.getAuthorizationById(okGrant.authorization.id)?.status, "revoked");
  const blockedAfterRevoke = executor.execute({
    requestId: "req-after-forced-revoke",
    mode: "USER-AUTHORIZED",
    authorizationId: okGrant.authorization.id,
    actionType: "complete_plan_task",
    resourceType: "plan_task",
    resourceId,
    scope: "singolo task",
    executionConfirmedByUser: true,
    nowIso,
  });
  assert.equal(blockedAfterRevoke.executed, false);

  // 4. Retention limit su events + clearLedger fail-closed su SecurityError
  failLedgerWrites = false;
  for (let i = 0; i < 280; i += 1) {
    ledger.recordAuditEvent({
      eventType: "execution_blocked",
      actionType: "complete_plan_task",
      outcome: "blocked",
      detail: `Evento ${i}`,
    });
  }
  assert.ok(ledger.getAuditEvents().length <= 300);
  failLedgerRemove = true;
  assert.equal(ledger.clearLedger(true), false);
});

test("C3-B.6. CognitiveTimeline, KnowledgeEvolutionStore e ExperienceGraphEngine non dichiarano mai persistite operazioni fallite", () => {
  let failWrites = false;
  let failRemoves = false;
  const adapter = createFailingAdapter({
    failSet: () => failWrites,
    failRemove: () => failRemoves,
  });

  // CognitiveTimeline
  const timeline = new CognitiveTimeline(adapter);
  failWrites = true;
  timeline.recordEvent({
    source: "Planning",
    category: "new_goal",
    title: "Non persistito",
    description: "Quota esaurita",
    epistemicTag: "fatto_osservato",
    reliability: 0.9,
  });
  assert.equal(timeline.getLastWriteResult()?.errorCode, "QUOTA_EXCEEDED");
  assert.equal(timeline.getEvents().length, 0);
  failRemoves = true;
  assert.equal(timeline.clearTimeline(true), false);

  // KnowledgeEvolutionStore: rejectEntry, reviseEntry, restoreValidatedRevision, pruneStaleEntries, clear
  failWrites = false;
  failRemoves = false;
  const knowledge = new KnowledgeEvolutionStore(adapter);
  const consentOn = { learningConsent: true, aiMemoryConsent: false };
  const p1 = knowledge.proposeEntry(consentOn, {
    id: "k-1",
    title: "Sessioni brevi",
    content: "Usare blocchi da 20 minuti.",
    evidenceType: "observed_behavior",
    epistemicTag: "interpretazione_prudente",
    confidence: 0.75,
    dataSource: "ExperienceAnalyzer",
    uncertaintyNote: "Osservazione iniziale.",
    expiresAt: "2026-12-02T00:00:00.000Z",
    nowIso: "2026-12-01T10:00:00.000Z",
  });
  assert.equal(p1.allowed, true);
  assert.equal(knowledge.confirmEntry(consentOn, "k-1", true, { nowIso: "2026-12-01T10:05:00.000Z" }).allowed, true);

  const p2 = knowledge.proposeEntry(consentOn, {
    id: "k-2",
    title: "Pausa pomeridiana",
    content: "Fare 5 minuti di pausa.",
    evidenceType: "observed_behavior",
    epistemicTag: "interpretazione_prudente",
    confidence: 0.7,
    dataSource: "ExperienceAnalyzer",
    uncertaintyNote: "Da verificare.",
    nowIso: "2026-12-01T10:00:00.000Z",
  });
  assert.equal(p2.allowed, true);

  failWrites = true;
  const failedReject = knowledge.rejectEntry(consentOn, "k-2", true);
  assert.equal(failedReject.allowed, false);
  assert.equal(failedReject.guardDecision.blockedBy, "storage_unavailable");

  const failedRevise = knowledge.reviseEntry(consentOn, "k-1", {
    content: "Usare blocchi da 25 minuti.",
    changeReason: "Test",
  });
  assert.equal(failedRevise.allowed, false);
  assert.equal(failedRevise.guardDecision.blockedBy, "storage_unavailable");

  const failedRestore = knowledge.restoreValidatedRevision(consentOn, "k-1", 2, true);
  assert.equal(failedRestore.allowed, false);
  assert.equal(failedRestore.guardDecision.blockedBy, "storage_unavailable");

  const failedPrune = knowledge.pruneStaleEntries(consentOn, {
    nowIso: "2026-12-03T00:00:00.000Z",
  });
  assert.equal(failedPrune.allowed, false);
  assert.equal(failedPrune.guardDecision.blockedBy, "storage_unavailable");

  failRemoves = true;
  const failedClear = knowledge.clear(
    { learningConsent: false, aiMemoryConsent: false, explicitClearRequested: true },
    true
  );
  assert.equal(failedClear.allowed, false);
  assert.ok(adapter.backing.get(KNOWLEDGE_EVOLUTION_STORAGE_KEY));

  // ExperienceGraphEngine
  failWrites = false;
  failRemoves = false;
  const graph = new ExperienceGraphEngine(adapter);
  const n1 = graph.upsertNode(
    {
      id: "node-1",
      kind: "goal",
      label: "Camminata",
      summary: "Camminare 15 minuti al giorno.",
      consentScope: "operational",
      provenance: {
        sourceEngine: "GrowthEngine",
        evidenceType: "observed_behavior",
        epistemicTag: "fatto_osservato",
      },
      reliability: 0.9,
      validationStatus: "observed",
      nowIso: "2026-12-01T10:00:00.000Z",
    },
    consentOn
  );
  const n2 = graph.upsertNode(
    {
      id: "node-2",
      kind: "mission",
      label: "Respirazione",
      summary: "Respirare lentamente prima di iniziare.",
      consentScope: "operational",
      provenance: {
        sourceEngine: "MissionEngine",
        evidenceType: "observed_behavior",
        epistemicTag: "fatto_osservato",
      },
      reliability: 0.9,
      validationStatus: "observed",
      nowIso: "2026-12-01T10:00:00.000Z",
    },
    consentOn
  );
  assert.equal(n1.allowed, true);
  assert.equal(n2.allowed, true);

  failWrites = true;
  const failedNodeCreate = graph.upsertNode(
    {
      id: "node-3",
      kind: "goal",
      label: "Lettura",
      summary: "Leggere 10 pagine la sera.",
      consentScope: "operational",
      provenance: {
        sourceEngine: "GrowthEngine",
        evidenceType: "observed_behavior",
        epistemicTag: "fatto_osservato",
      },
      reliability: 0.9,
      validationStatus: "observed",
      nowIso: "2026-12-01T10:01:00.000Z",
    },
    consentOn
  );
  assert.equal(failedNodeCreate.allowed, false);
  assert.equal(failedNodeCreate.failClosed, true);
  assert.equal(failedNodeCreate.blockedBy, "storage_unavailable");

  const failedEdgeCreate = graph.upsertEdge(
    {
      sourceNodeId: "node-1",
      targetNodeId: "node-2",
      sourceScope: "operational",
      targetScope: "operational",
      relationType: "supports",
      direction: "directed",
      provenance: {
        createdByEngine: "ExperienceGraphEngine",
        evidenceType: "observed_behavior",
        epistemicTag: "fatto_osservato",
        supportingEvidenceIds: ["ev-1"],
        supportingNote: "Supporto diretto osservato.",
      },
      weight: 0.8,
      validationStatus: "observed",
      nowIso: "2026-12-01T10:01:00.000Z",
    },
    consentOn
  );
  assert.equal(failedEdgeCreate.allowed, false);
  assert.equal(failedEdgeCreate.failClosed, true);
  assert.equal(failedEdgeCreate.blockedBy, "storage_unavailable");

  const failedConflict = graph.markNodeConflicted(
    {
      nodeId: "node-1",
      scope: "operational",
      conflictingNodeIds: ["node-2"],
      conflictingScope: "operational",
      note: "Test conflitto",
      nowIso: "2026-12-01T10:02:00.000Z",
    },
    consentOn
  );
  assert.equal(failedConflict.allowed, false);
  assert.equal(failedConflict.failClosed, true);

  failRemoves = true;
  const failedClearGraph = graph.clearScope(
    "operational",
    { ...consentOn, explicitClearRequested: true },
    { nowIso: "2026-12-01T10:03:00.000Z" }
  );
  assert.equal(failedClearGraph.allowed, false);
  assert.equal(failedClearGraph.cleared, false);
  assert.equal(failedClearGraph.failClosed, true);
});

test("C3-B.7. App.tsx non contiene side-effect di persistenza dentro updater setState e le API sincrone restano sincrone", () => {
  const appPath = path.resolve(process.cwd(), "src/App.tsx");
  const source = fs.readFileSync(appPath, "utf8");

  // Nessun updater setMissions((prev) => ...), setGrowthGoals((prev) => ...), setPlans((prev) => ...)
  // che esegua persistMissionsAndSync / persistGrowthGoals / savePlans internamente
  assert.equal(/setMissions\(\(prev\)\s*=>[\s\S]*?persistMissionsAndSync/.test(source), false);
  assert.equal(/setGrowthGoals\(\(prev\)\s*=>[\s\S]*?persistGrowthGoals/.test(source), false);
  assert.equal(/setPlans\(\(prev\)\s*=>[\s\S]*?savePlans/.test(source), false);

  // Verifica che tutte le API sincrone pubbliche restino sincrone (non ritornano Promise)
  resetConsentLifecycleServiceForTests();
  const isPromise = (val: unknown): boolean => val instanceof Promise;

  const repo = new DataRepository(null);
  const snap = repo.loadSnapshot();
  assert.equal(isPromise(snap), false);
  const savedSnap = repo.savePlans([]);
  assert.equal(isPromise(savedSnap), false);

  const mem = new AuraMemoryStore(createFailingAdapter());
  assert.equal(isPromise(mem.setConsent(true)), false);
  assert.equal(isPromise(mem.saveShortTermMemory([])), false);
  assert.equal(isPromise(mem.saveCheckIn({ date: "2026-12-01", mood: "OK", stress: 3 })), false);

  const tl = new CognitiveTimeline(createFailingAdapter());
  assert.equal(
    isPromise(
      tl.recordEvent({
        source: "Test",
        category: "progress",
        title: "Sync",
        description: "Sync check",
        epistemicTag: "fatto_osservato",
        reliability: 1,
      })
    ),
    false
  );
  assert.equal(isPromise(tl.clearTimeline(true)), false);

  const ledger = new AuthorizationLedger(createFailingAdapter());
  assert.equal(isPromise(ledger.getAuthorizations()), false);
  assert.equal(isPromise(ledger.clearLedger(false)), false);
});
