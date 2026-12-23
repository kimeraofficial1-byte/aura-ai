import assert from "node:assert/strict";
import test from "node:test";
import {
  addGrowthGoalStep,
  createGrowthGoal,
  deleteGrowthGoal,
  setGrowthGoalStatus,
  updateGrowthGoal,
} from "../growth/engine";
import { ConsentLifecycleService } from "../cognitive/consentLifecycleService";
import { ConversationalV2ChatOrchestrator } from "../conversation/conversationalV2ChatOrchestrator";
import {
  OPERATIONAL_RECENT_REF_STORAGE_KEY,
  type RecentOperationalRefStoragePort,
} from "../conversation/conversationalV2Types";
import { buildMemorySummaryForGemini, createEmptyLongTermMemory } from "../memory/extractor";
import { AuraMemoryStore, MEMORY_STORAGE_KEYS } from "../memory/storage";
import {
  generateAdaptiveMissionsLocal,
  transitionMissionStatus,
  updateMissionDetails,
} from "../missions/engine";
import { runOrchestration } from "../orchestration/orchestrationEngine";
import { createPlan, PLANS_STORAGE_KEY } from "../planning/planningEngine";
import { analyzeProactiveOpportunities } from "../proactive/proactiveEngine";
import {
  DataExportManager,
  DataImportManager,
  DataRepository,
  OPERATIONAL_BACKUP_KEY,
  OPERATIONAL_DELETION_GUARD_KEY,
  OPERATIONAL_DIGEST_ALGORITHM,
  OPERATIONAL_EXPORT_TYPE,
  OPERATIONAL_STORAGE_KEY,
  OPERATIONAL_TOMBSTONE_KEY,
} from "./dataManagement";
import {
  LocalStorageAdapter,
  MemoryStorageAdapter,
  safeAdapterRemoveItem,
  safeAdapterSetItem,
  type MinimalWebStorage,
} from "./storageAdapters";
import { CURRENT_SCHEMA_VERSION, type StorageAdapter } from "./types";

test("1 & 2. Creazione, salvataggio e recupero di un piano dopo simulazione di riavvio", () => {
  const sharedStorage = new MemoryStorageAdapter();
  const repo1 = new DataRepository(sharedStorage);
  const plan = createPlan({
    declaredGoal: "Completare il progetto AURA",
    horizon: "weekly",
    consentEnabled: false,
  });

  repo1.savePlans([plan]);

  // Simulazione riavvio app con nuova istanza DataRepository sullo stesso storage
  const repo2 = new DataRepository(sharedStorage);
  const restored = repo2.getPlans();

  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, plan.id);
  assert.equal(restored[0].declaredGoal, "Completare il progetto AURA");
});

test("3 & 4. Recupero delle missioni e degli obiettivi esistenti senza rigenerazione", () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage);

  const missions = generateAdaptiveMissionsLocal(
    {
      availableMinutes: 10,
      energyLevel: "media",
      goals: [],
      preferences: [],
      consentEnabled: false,
      existingMissions: [],
    },
    2
  ).missions;
  const goal = createGrowthGoal({ title: "Meditare 10 minuti al giorno" });
  assert.ok(goal);

  repo.saveMissions(missions);
  repo.saveGrowthGoals([goal]);

  const restarted = new DataRepository(storage);
  assert.deepEqual(
    restarted.getMissions().map((m) => m.id),
    missions.map((m) => m.id)
  );
  assert.equal(restarted.getGrowthGoals().length, 1);
  assert.equal(restarted.getGrowthGoals()[0].title, "Meditare 10 minuti al giorno");
});

test("5 & 6. Storage operativo funzionante con memoria AI OFF e memoria AI non trasmessa senza consenso", () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage);
  const exportManager = new DataExportManager();

  const plan = createPlan({
    declaredGoal: "Studiare inglese 20 minuti al giorno",
    horizon: "daily",
    consentEnabled: false,
  });
  repo.savePlans([plan]);

  // I dati operativi sono salvati anche con consenso AI OFF
  assert.equal(repo.getPlans().length, 1);

  // La memoria AI NON viene trasmessa a Gemini quando consentEnabled è false
  const memory = {
    ...createEmptyLongTermMemory(),
    goalsAndStrategies: ["Obiettivo privato"],
  };
  const geminiSummary = buildMemorySummaryForGemini({ consentEnabled: false, memory });
  assert.equal(geminiSummary, undefined);

  // Esportazione memoria AI bloccata senza consenso
  assert.throws(() => {
    exportManager.exportAiMemoryJson(false, memory);
  }, /consenso alla memoria personale non è attivo/i);
});

test("7, 8, 9 & 10. Esportazione JSON, importazione valida, rifiuto JSON non valido e gestione duplicati", () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage);
  const exporter = new DataExportManager();
  const importer = new DataImportManager();

  const plan = createPlan({
    declaredGoal: "Correre 5 km",
    horizon: "weekly",
    consentEnabled: false,
  });
  repo.savePlans([plan]);

  const exportedJson = exporter.exportOperationalJson(repo);
  assert.ok(exportedJson.includes("aura_operational_data"));

  // Rifiuto JSON non valido
  const badPreview = importer.previewImport("{invalid json", repo.loadSnapshot());
  assert.equal(badPreview.valid, false);

  // Anteprima importazione valida con rilevamento duplicati
  const goodPreview = importer.previewImport(exportedJson, repo.loadSnapshot());
  assert.equal(goodPreview.valid, true);
  assert.equal(goodPreview.incomingPlans, 1);
  assert.deepEqual(goodPreview.duplicatePlanIds, [plan.id]);

  // Overwrite senza conferma viene bloccato
  assert.throws(() => {
    importer.applyImport(repo, goodPreview, { mode: "overwrite", confirmed: false });
  }, /Conferma esplicita richiesta/i);

  // Merge deduplica correttamente mantenendo 1 solo piano
  const merged = importer.applyImport(repo, goodPreview, { mode: "merge", confirmed: true });
  assert.equal(merged.plans.length, 1);
});

test("11 & 12. Migrazione dello schema da legacy e recupero sicuro da record danneggiati", () => {
  const storage = new MemoryStorageAdapter();
  const legacyPlan = createPlan({
    declaredGoal: "Piano legacy da migrare",
    horizon: "monthly",
    consentEnabled: true,
  });
  // Simuliamo dati legacy v0 nella vecchia chiave
  storage.setItem(PLANS_STORAGE_KEY, JSON.stringify([legacyPlan]));

  const repo = new DataRepository(storage);
  const migrated = repo.loadSnapshot();
  assert.equal(migrated.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.equal(migrated.plans.length, 1);
  assert.equal(migrated.plans[0].id, legacyPlan.id);

  // Simuliamo un record danneggiato insieme a uno valido
  storage.setItem(
    OPERATIONAL_STORAGE_KEY,
    JSON.stringify({
      schemaVersion: 1,
      payload: {
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        revision: 2,
        plans: [legacyPlan, { broken: true }],
        missions: [{ invalid: true }],
        growthGoals: [],
        preferences: {},
      },
    })
  );

  const report = repo.verifyIntegrity();
  assert.equal(report.valid, false);
  assert.equal(report.corruptedRecords, 2);
  assert.equal(report.validRecords, 1);

  const safeSnapshot = repo.loadSnapshot();
  assert.equal(safeSnapshot.plans.length, 1);
  assert.equal(safeSnapshot.plans[0].id, legacyPlan.id);
});

test("13 & 14. Eliminazione con conferma esplicita e compatibilità con Tool Orchestration V1.1", async () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage);
  const plan = createPlan({
    declaredGoal: "Piano da eliminare con conferma",
    horizon: "weekly",
    consentEnabled: false,
  });
  repo.savePlans([plan]);

  // Eliminazione senza conferma -> bloccata
  assert.equal(repo.deleteOperationalData(false), false);
  assert.equal(repo.getPlans().length, 1);

  // Eliminazione con conferma -> eseguita
  assert.equal(repo.deleteOperationalData(true), true);
  assert.equal(repo.getPlans().length, 0);

  // Compatibilità con Tool Orchestration V1.1 (READ non crea piani)
  const run = await runOrchestration({
    request: "Mostrami i miei piani",
    consentEnabled: false,
    storage,
  });
  assert.equal(run.intent, "READ");
  assert.equal(run.status, "completed");
  assert.equal(repo.getPlans().length, 0);
});

test("V2.1 & V2.2. Creazione missione con memoria OFF e persistenza dopo refresh", () => {
  const storage = new MemoryStorageAdapter();
  const memoryStore = new AuraMemoryStore(storage);
  assert.equal(memoryStore.getConsent().enabled, false);

  const repo = new DataRepository(storage);
  const generated = generateAdaptiveMissionsLocal(
    {
      availableMinutes: 15,
      energyLevel: "media",
      goals: [],
      preferences: [],
      consentEnabled: false,
      existingMissions: [],
    },
    1
  ).missions;
  assert.equal(generated.length, 1);

  repo.saveMissions(generated);

  // Simulazione refresh app
  const afterRefreshRepo = new DataRepository(storage);
  const restored = afterRefreshRepo.getMissions();
  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, generated[0].id);
  assert.equal(restored[0].title, generated[0].title);
  // AuraMemoryStore rimane vuoto con memoria OFF
  assert.deepEqual(memoryStore.getMissions(), []);
});

test("V2.3 & V2.4. Creazione obiettivo con memoria OFF e persistenza dopo refresh", () => {
  const storage = new MemoryStorageAdapter();
  const memoryStore = new AuraMemoryStore(storage);
  assert.equal(memoryStore.getConsent().enabled, false);

  const repo = new DataRepository(storage);
  const goal = createGrowthGoal({
    title: "Leggere 15 pagine ogni sera",
    description: "Ridurre lo schermo prima di dormire",
  });
  assert.ok(goal);
  repo.saveGrowthGoals([goal]);

  // Simulazione refresh app
  const afterRefreshRepo = new DataRepository(storage);
  const restored = afterRefreshRepo.getGrowthGoals();
  assert.equal(restored.length, 1);
  assert.equal(restored[0].id, goal.id);
  assert.equal(restored[0].title, "Leggere 15 pagine ogni sera");
  assert.deepEqual(memoryStore.getGrowthGoals(), []);
});

test("V2.5 & V2.6. Aggiornamento, completamento ed eliminazione di missioni e obiettivi", () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage);

  const mission = generateAdaptiveMissionsLocal(
    {
      availableMinutes: 10,
      energyLevel: "buona",
      goals: [],
      preferences: [],
      consentEnabled: false,
      existingMissions: [],
    },
    1
  ).missions[0];
  const goal = createGrowthGoal({ title: "Camminare 30 minuti" });
  assert.ok(goal);

  repo.saveMissions([mission]);
  repo.saveGrowthGoals([goal]);

  // Aggiornamento e completamento
  const updatedMission = transitionMissionStatus(
    updateMissionDetails(mission, { title: "Respirazione guidata 5 min" }),
    "completata"
  );
  const updatedGoal = setGrowthGoalStatus(
    updateGrowthGoal(goal, { title: "Camminare 40 minuti al giorno" }),
    "completato"
  );

  repo.saveMissions([updatedMission]);
  repo.saveGrowthGoals([updatedGoal]);

  const reloaded = new DataRepository(storage);
  assert.equal(reloaded.getMissions()[0].title, "Respirazione guidata 5 min");
  assert.equal(reloaded.getMissions()[0].status, "completata");
  assert.equal(reloaded.getGrowthGoals()[0].title, "Camminare 40 minuti al giorno");
  assert.equal(reloaded.getGrowthGoals()[0].status, "completato");

  // Eliminazione
  reloaded.saveMissions([]);
  reloaded.saveGrowthGoals(deleteGrowthGoal(reloaded.getGrowthGoals(), goal.id));

  const afterDelete = new DataRepository(storage);
  assert.equal(afterDelete.getMissions().length, 0);
  assert.equal(afterDelete.getGrowthGoals().length, 0);
});

test("V2.7 & V2.8. Migrazione legacy (plans, missions, growthGoals), idempotenza e prevenzione duplicati", () => {
  const storage = new MemoryStorageAdapter();

  const legacyPlan = createPlan({
    declaredGoal: "Piano legacy V1",
    horizon: "weekly",
    consentEnabled: true,
  });
  const legacyMission = generateAdaptiveMissionsLocal(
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
  const legacyGoal = createGrowthGoal({ title: "Obiettivo legacy V1" });
  assert.ok(legacyGoal);

  // Popoliamo tutte e 3 le chiavi legacy (includendo un duplicato intenzionale)
  storage.setItem(PLANS_STORAGE_KEY, JSON.stringify([legacyPlan, legacyPlan]));
  storage.setItem(MEMORY_STORAGE_KEYS.missions, JSON.stringify([legacyMission, legacyMission]));
  storage.setItem(MEMORY_STORAGE_KEYS.growthGoals, JSON.stringify([legacyGoal, legacyGoal]));

  const repo = new DataRepository(storage);
  const firstLoad = repo.loadSnapshot();
  assert.equal(firstLoad.schemaVersion, CURRENT_SCHEMA_VERSION);
  assert.equal(firstLoad.legacyMigrationCompleted, true);
  assert.equal(firstLoad.plans.length, 1);
  assert.equal(firstLoad.missions.length, 1);
  assert.equal(firstLoad.growthGoals.length, 1);

  // Idempotenza: se l'utente elimina l'obiettivo, un reload successivo NON deve re-importarlo dalla chiave legacy
  repo.saveGrowthGoals([]);
  const secondLoad = new DataRepository(storage).loadSnapshot();
  assert.equal(secondLoad.growthGoals.length, 0);
  assert.equal(secondLoad.plans.length, 1);
  assert.equal(secondLoad.missions.length, 1);
});

test("V2.9. Ripristino sicuro dopo dati corrotti in chiavi legacy e nello storage operativo", () => {
  const storage = new MemoryStorageAdapter();
  const validGoal = createGrowthGoal({ title: "Obiettivo valido superstite" });
  assert.ok(validGoal);

  // Legacy missions con JSON corrotto, legacy goals con 1 record valido e 2 corrotti
  storage.setItem(MEMORY_STORAGE_KEYS.missions, "{broken-json");
  storage.setItem(
    MEMORY_STORAGE_KEYS.growthGoals,
    JSON.stringify([validGoal, { broken: true }, null])
  );

  const repo = new DataRepository(storage);
  const migrated = repo.loadSnapshot();
  assert.equal(migrated.growthGoals.length, 1);
  assert.equal(migrated.growthGoals[0].id, validGoal.id);
  assert.equal(migrated.missions.length, 0);

  // Corrompiamo lo storage operativo principale: deve recuperare dal backup senza crash
  storage.setItem(OPERATIONAL_STORAGE_KEY, "{not-valid-json");
  const recovered = new DataRepository(storage).loadSnapshot();
  assert.ok(Array.isArray(recovered.plans));
  assert.ok(Array.isArray(recovered.missions));
  assert.ok(Array.isArray(recovered.growthGoals));
});

test("V2.10. Compatibilità con Planning, Missions, Growth e Proactivity", () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage);

  const plan = createPlan({
    declaredGoal: "Preparare presentazione settimanale",
    horizon: "weekly",
    consentEnabled: false,
  });
  const mission = generateAdaptiveMissionsLocal(
    {
      availableMinutes: 10,
      energyLevel: "bassa",
      goals: ["Ridurre stress serale"],
      preferences: [],
      consentEnabled: false,
      existingMissions: [],
    },
    1
  ).missions[0];
  const goal = createGrowthGoal({ title: "Ridurre stress serale" });
  assert.ok(goal);

  repo.savePlans([plan]);
  repo.saveMissions([mission]);
  repo.saveGrowthGoals([goal]);

  const snap = new DataRepository(storage).loadSnapshot();
  const proactive = analyzeProactiveOpportunities({
    plans: snap.plans,
    missions: snap.missions,
    growthGoals: snap.growthGoals,
    consentEnabled: false,
    crisisBlocked: false,
  });

  assert.equal(proactive.safetyBlocked, false);
  assert.ok(Array.isArray(proactive.suggestions));
});

test("V2.11. Revoca consenso memoria AI senza perdita dei dati operativi", () => {
  const storage = new MemoryStorageAdapter();
  const memoryStore = new AuraMemoryStore(storage);
  const repo = new DataRepository(storage);

  // Utente attiva consenso AI e salva dati operativi + memoria AI
  memoryStore.setConsent(true);
  memoryStore.saveLongTermMemory({
    ...createEmptyLongTermMemory(),
    preferences: ["Preferisco sessioni brevi"],
    updatedAt: new Date().toISOString(),
  });

  const plan = createPlan({
    declaredGoal: "Piano operativo protetto",
    horizon: "daily",
    consentEnabled: true,
  });
  const mission = generateAdaptiveMissionsLocal(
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
  const goal = createGrowthGoal({ title: "Obiettivo operativo protetto" });
  assert.ok(goal);

  repo.savePlans([plan]);
  repo.saveMissions([mission]);
  repo.saveGrowthGoals([goal]);

  // Revoca consenso memoria AI
  memoryStore.setConsent(false);

  // Memoria AI cancellata
  assert.equal(memoryStore.getConsent().enabled, false);
  assert.deepEqual(memoryStore.getLongTermMemory().preferences, []);

  // Dati operativi completamente preservati dopo revoca e refresh
  const afterRevoke = new DataRepository(storage);
  assert.equal(afterRevoke.getPlans().length, 1);
  assert.equal(afterRevoke.getPlans()[0].id, plan.id);
  assert.equal(afterRevoke.getMissions().length, 1);
  assert.equal(afterRevoke.getMissions()[0].id, mission.id);
  assert.equal(afterRevoke.getGrowthGoals().length, 1);
  assert.equal(afterRevoke.getGrowthGoals()[0].id, goal.id);
});

test("C3-B.1. StorageAdapter distingue scrittura riuscita, fallita (Quota/Security) e non verificabile", () => {
  const map = new Map<string, string>();
  let mode: "ok" | "quota" | "security" = "ok";

  const webStorage: MinimalWebStorage = {
    get length() {
      return map.size;
    },
    key: (i) => Array.from(map.keys())[i] ?? null,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      if (k !== "__aura_storage_probe__") {
        if (mode === "quota") {
          const err = new Error("QuotaExceededError: storage is full");
          err.name = "QuotaExceededError";
          throw err;
        }
        if (mode === "security") {
          const err = new Error("SecurityError: blocked");
          err.name = "SecurityError";
          throw err;
        }
      }
      map.set(k, v);
    },
    removeItem: (k) => {
      if (mode === "security") {
        const err = new Error("SecurityError: remove blocked");
        err.name = "SecurityError";
        throw err;
      }
      map.delete(k);
    },
  };

  const adapter = new LocalStorageAdapter(webStorage);
  assert.equal(adapter.trySetItem("k1", "v1").status, "succeeded");

  mode = "quota";
  const quotaRes = adapter.trySetItem("k2", "v2");
  assert.equal(quotaRes.ok, false);
  assert.equal(quotaRes.status, "failed");
  assert.equal(quotaRes.errorCode, "QUOTA_EXCEEDED");

  mode = "security";
  const secWrite = adapter.trySetItem("k2", "v2");
  assert.equal(secWrite.ok, false);
  assert.equal(secWrite.status, "failed");
  assert.equal(secWrite.errorCode, "SECURITY_ERROR");
  const secRemove = adapter.tryRemoveItem("k1");
  assert.equal(secRemove.ok, false);
  assert.equal(secRemove.status, "failed");
  assert.equal(secRemove.errorCode, "SECURITY_ERROR");

  const unavailableAdapter = new LocalStorageAdapter(null);
  const unvSet = safeAdapterSetItem(unavailableAdapter, "k", "v");
  assert.equal(unvSet.ok, false);
  assert.equal(unvSet.status, "unverifiable");
  assert.equal(unvSet.errorCode, "STORAGE_UNAVAILABLE");

  const unvDel = safeAdapterRemoveItem(unavailableAdapter, "k");
  assert.equal(unvDel.ok, false);
  assert.equal(unvDel.status, "unverifiable");
  assert.equal(unvDel.errorCode, "STORAGE_UNAVAILABLE");
});

test("C3-B.2. DataRepository preserva la copia precedente valida e mantiene coerenza tra backup e dato principale su QuotaExceededError", () => {
  const backing = new Map<string, string>();
  let failPrimaryWrites = false;
  let failBackupWrites = false;

  const adapter: StorageAdapter = {
    name: "QuotaTestAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_STORAGE_KEY && failPrimaryWrites) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      if (k === OPERATIONAL_BACKUP_KEY && failBackupWrites) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      backing.set(k, v);
    },
    removeItem: (k) => backing.delete(k),
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(adapter);
  const planA = createPlan({
    declaredGoal: "Piano valido iniziale",
    horizon: "weekly",
    consentEnabled: false,
  });
  const savedA = repo.savePlans([planA]);
  assert.equal(repo.getLastWriteResult()?.ok, true);
  assert.equal(repo.getPlans().length, 1);

  // Ora simuliamo QuotaExceededError sul salvataggio del secondo piano
  failPrimaryWrites = true;
  const planB = createPlan({
    declaredGoal: "Piano che supera la quota",
    horizon: "daily",
    consentEnabled: false,
  });
  const afterFailedSave = repo.savePlans([planA, planB]);
  assert.equal(afterFailedSave.revision, savedA.revision);
  assert.equal(repo.getLastWriteResult()?.ok, false);
  assert.equal(repo.getLastWriteResult()?.errorCode, "QUOTA_EXCEEDED");
  assert.ok(repo.getTechnicalLogs().some((l) => l.event === "snapshot_write_failed"));

  // La copia precedente valida in primario E backup resta intatta e coerente
  const reloaded = new DataRepository(adapter).getPlans();
  assert.equal(reloaded.length, 1);
  assert.equal(reloaded[0].id, planA.id);
  const rawBackup = backing.get(OPERATIONAL_BACKUP_KEY);
  assert.ok(rawBackup);
  assert.ok(rawBackup.includes(planA.id));
  assert.equal(rawBackup.includes(planB.id), false);

  // Un import fallito su quota non dichiara successo e non sovrascrive i dati esistenti
  const importer = new DataImportManager();
  const preview = importer.previewImport(
    JSON.stringify({
      exportType: "aura_operational_data",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      data: { ...savedA, plans: [planB] },
    }),
    savedA
  );
  assert.equal(preview.valid, true);
  assert.throws(() => {
    importer.applyImport(repo, preview, { mode: "overwrite", confirmed: true });
  }, /QUOTA_EXCEEDED/);
  assert.equal(repo.getPlans()[0].id, planA.id);

  // Un primario corrotto non sovrascrive il backup valido durante persistSnapshot
  failPrimaryWrites = false;
  failBackupWrites = false;
  backing.set(OPERATIONAL_STORAGE_KEY, "{corrupted-json");
  failPrimaryWrites = true;
  repo.persistSnapshot(savedA);
  const recovered = new DataRepository(adapter).loadSnapshot();
  assert.equal(recovered.plans.length, 1);
  assert.equal(recovered.plans[0].id, planA.id);
});

test("C3-B.3. DataMigrationManager e deleteOperationalData gestiscono errori storage senza crash", () => {
  const backing = new Map<string, string>();
  const legacyPlan = createPlan({
    declaredGoal: "Piano legacy protetto",
    horizon: "weekly",
    consentEnabled: false,
  });
  backing.set(PLANS_STORAGE_KEY, JSON.stringify([legacyPlan]));

  const adapter: StorageAdapter = {
    name: "FaultyBackupAndDeleteAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_BACKUP_KEY) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      if (k === OPERATIONAL_STORAGE_KEY) {
        const err = new Error("SecurityError");
        err.name = "SecurityError";
        throw err;
      }
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(adapter);
  const migrated = repo.loadSnapshot();
  assert.equal(migrated.plans.length, 1);
  assert.equal(migrated.plans[0].id, legacyPlan.id);

  // Se la cancellazione fallisce per SecurityError, deleteOperationalData ritorna false
  assert.equal(repo.deleteOperationalData(true), false);
  assert.equal(repo.getLastWriteResult()?.errorCode, "SECURITY_ERROR");
});

function buildRichOperationalFixture() {
  const baseGoal = createGrowthGoal(
    { title: "Leggere 20 pagine al giorno", description: "Lettura serale" },
    "2026-12-10T08:00:00.000Z"
  )!;
  const goalWithStep = addGrowthGoalStep(
    baseGoal,
    "Tenere il libro sul comodino",
    "2026-12-10T08:05:00.000Z"
  );
  const goal = updateGrowthGoal(
    goalWithStep,
    { title: "Leggere 25 pagine al giorno", description: "Lettura serale estesa" },
    "2026-12-12T09:30:00.000Z"
  );
  const goalPaused = setGrowthGoalStatus(goal, "in_pausa", "2026-12-13T10:00:00.000Z");

  const plan = createPlan({
    declaredGoal: "Studiare TypeScript",
    desiredOutcome: "Completare la guida base",
    horizon: "weekly",
    dailyMinutesLimit: 35,
    consentEnabled: false,
  });

  const generated = generateAdaptiveMissionsLocal({
    availableMinutes: 15,
    energyLevel: "media",
    goals: [goalPaused.title],
    preferences: [],
    consentEnabled: false,
    existingMissions: [],
  });
  const mission = transitionMissionStatus(generated.missions[0], "accettata");

  const preferences = {
    voiceModeEnabled: true,
    autoSpeakResponses: false,
    defaultPlanHorizon: "weekly" as const,
  };

  return { goal: goalPaused, plan, mission, preferences };
}

test("Fase 2 (1-3) - Round-trip export SHA-256 -> wipe sandbox -> import con preservazione completa ed esclusione dati sensibili", async () => {
  const sourceStorage = new MemoryStorageAdapter();
  const sourceRepo = new DataRepository(sourceStorage, {
    disableIndexedDb: true,
    isolated: true,
  });
  // Simula dati AI Memory, credenziali e recent ref presenti nello stesso browser
  sourceStorage.setItem(MEMORY_STORAGE_KEYS.consent, JSON.stringify({ enabled: false }));
  sourceStorage.setItem(MEMORY_STORAGE_KEYS.longTerm, JSON.stringify({ notes: ["segreto"] }));
  sourceStorage.setItem(
    OPERATIONAL_RECENT_REF_STORAGE_KEY,
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: "goal-ref-1",
      recordedAt: "2026-12-20T10:00:00.000Z",
    })
  );

  const fixture = buildRichOperationalFixture();
  sourceRepo.persistSnapshot({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    updatedAt: "2026-12-20T10:00:00.000Z",
    revision: 1,
    legacyMigrationCompleted: true,
    plans: [fixture.plan],
    missions: [fixture.mission],
    growthGoals: [fixture.goal],
    preferences: fixture.preferences,
  });

  const exporter = new DataExportManager();
  const exportRes = await exporter.exportOperationalWithIntegrity(sourceRepo, {
    bootRecoveryCompleted: true,
  });
  assert.equal(exportRes.ok, true);
  assert.ok(exportRes.json);
  assert.equal(exportRes.digestStatus, "computed");
  assert.equal(exportRes.integrityAlgorithm, OPERATIONAL_DIGEST_ALGORITHM);
  assert.match(exportRes.integrityDigest!, /^[0-9a-f]{64}$/);
  assert.deepEqual(exportRes.counts, { plans: 1, missions: 1, growthGoals: 1 });

  // Esclusione assoluta di AI Memory, consensi, tombstone, guardie, proposte, nonce, credenziali e recent ref
  const raw = exportRes.json!;
  for (const forbidden of [
    OPERATIONAL_RECENT_REF_STORAGE_KEY,
    "aura.memory.",
    "longTermMemory",
    "shortTermMemory",
    "checkIns",
    "segreto",
    OPERATIONAL_TOMBSTONE_KEY,
    OPERATIONAL_DELETION_GUARD_KEY,
    "singleUseNonce",
    "proposalDigest",
    "apiKey",
    "credentials",
  ]) {
    assert.equal(raw.includes(forbidden), false, `Il backup non deve contenere "${forbidden}"`);
  }

  // Wipe completo sandbox (nuovo storage vuoto)
  const freshStorage = new MemoryStorageAdapter();
  const freshRepo = new DataRepository(freshStorage, {
    disableIndexedDb: true,
    isolated: true,
  });
  const importer = new DataImportManager();
  const preview = await importer.previewImportWithIntegrity(raw, freshRepo.loadSnapshot());
  assert.equal(preview.valid, true);
  assert.equal(preview.digestStatus, "verified");
  assert.equal(preview.incomingGoals, 1);
  assert.equal(preview.incomingPlans, 1);
  assert.equal(preview.incomingMissions, 1);

  const imported = importer.applyImport(freshRepo, preview, {
    mode: "overwrite",
    confirmed: true,
    bootRecoveryCompleted: true,
  });
  const expectedGoal = JSON.parse(JSON.stringify(fixture.goal));
  const expectedPlan = JSON.parse(JSON.stringify(fixture.plan));
  const expectedMission = JSON.parse(JSON.stringify(fixture.mission));
  assert.deepEqual(imported.growthGoals, [expectedGoal]);
  assert.deepEqual(imported.plans, [expectedPlan]);
  assert.deepEqual(imported.missions, [expectedMission]);
  assert.deepEqual(imported.preferences, fixture.preferences);

  // Rilettura da nuovo DataRepository sul nuovo storage: preservazione bit-per-bit
  const reloaded = new DataRepository(freshStorage, {
    disableIndexedDb: true,
    isolated: true,
  }).loadSnapshot();
  assert.deepEqual(reloaded.growthGoals[0], expectedGoal);
  assert.equal(reloaded.growthGoals[0].id, expectedGoal.id);
  assert.equal(reloaded.growthGoals[0].createdAt, expectedGoal.createdAt);
  assert.equal(reloaded.growthGoals[0].updatedAt, expectedGoal.updatedAt);
  assert.equal(reloaded.growthGoals[0].status, "in_pausa");
  assert.deepEqual(reloaded.growthGoals[0].steps, expectedGoal.steps);
  assert.deepEqual(reloaded.growthGoals[0].history, expectedGoal.history);
  assert.deepEqual(reloaded.plans[0].tasks, expectedPlan.tasks);
  assert.deepEqual(reloaded.plans[0].revisions, expectedPlan.revisions);
  assert.deepEqual(reloaded.missions[0], expectedMission);
  assert.deepEqual(reloaded.preferences, fixture.preferences);
});

test("Fase 2 (4-8) - Rifiuto JSON troncato, aura-memory-v1, schemaVersion 3, digest SHA-256 alterato e preferenze non autorizzate", async () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage, { disableIndexedDb: true, isolated: true });
  const fixture = buildRichOperationalFixture();
  repo.persistSnapshot({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    updatedAt: "2026-12-20T10:00:00.000Z",
    revision: 1,
    legacyMigrationCompleted: true,
    plans: [fixture.plan],
    missions: [fixture.mission],
    growthGoals: [fixture.goal],
    preferences: fixture.preferences,
  });

  const exporter = new DataExportManager();
  const importer = new DataImportManager();
  const validExport = await exporter.exportOperationalWithIntegrity(repo, {
    bootRecoveryCompleted: true,
  });
  assert.equal(validExport.ok, true);
  const parsedValid = JSON.parse(validExport.json!) as Record<string, unknown>;
  const emptySnap = new DataRepository(new MemoryStorageAdapter(), {
    disableIndexedDb: true,
    isolated: true,
  }).loadSnapshot();

  // 4. JSON corrotto o troncato
  const truncated = validExport.json!.slice(0, Math.floor(validExport.json!.length / 2));
  assert.equal((await importer.previewImportWithIntegrity(truncated, emptySnap)).valid, false);
  assert.equal((await importer.previewImportWithIntegrity("{bad", emptySnap)).valid, false);

  // 5. aura-memory-v1 e aura_ai_personal_memory (anche con missions/growthGoals presenti)
  const memoryBundle = JSON.stringify({
    version: "aura-memory-v1",
    exportedAt: "2026-12-20T10:00:00.000Z",
    consent: { enabled: true },
    longTermMemory: {},
    shortTermMemory: { messages: [] },
    checkIns: [],
    emotionalTrends: [],
    missions: [fixture.mission],
    growthGoals: [fixture.goal],
  });
  const memPreview = await importer.previewImportWithIntegrity(memoryBundle, emptySnap);
  assert.equal(memPreview.valid, false);
  assert.match(memPreview.error!, /memoria personale AI/i);

  const memExportV2 = exporter.exportAiMemoryJson(true, {
    missions: [fixture.mission],
    growthGoals: [fixture.goal],
  });
  assert.equal((await importer.previewImportWithIntegrity(memExportV2, emptySnap)).valid, false);

  // 6. schemaVersion: 3 (superiore a CURRENT_SCHEMA_VERSION)
  const futureTop = JSON.stringify({
    ...parsedValid,
    schemaVersion: 3,
  });
  const futurePreview = await importer.previewImportWithIntegrity(futureTop, emptySnap);
  assert.equal(futurePreview.valid, false);
  assert.match(futurePreview.error!, /v3/);

  const futureInner = JSON.stringify({
    ...parsedValid,
    data: { ...(parsedValid.data as Record<string, unknown>), schemaVersion: 3 },
  });
  assert.equal((await importer.previewImportWithIntegrity(futureInner, emptySnap)).valid, false);

  // 7. Digest SHA-256 alterato (contenuto manomesso dopo esportazione)
  const tamperedData = structuredClone(parsedValid) as {
    integrityDigest: string;
    data: { growthGoals: Array<{ title: string }> };
  };
  tamperedData.data.growthGoals[0].title = "Titolo manomesso";
  const tamperedPreview = await importer.previewImportWithIntegrity(
    JSON.stringify(tamperedData),
    emptySnap
  );
  assert.equal(tamperedPreview.valid, false);
  assert.equal(tamperedPreview.digestStatus, "mismatch");

  // Digest malformato / algoritmo non supportato
  const badAlg = JSON.stringify({ ...parsedValid, integrityAlgorithm: "MD5" });
  assert.equal((await importer.previewImportWithIntegrity(badAlg, emptySnap)).valid, false);
  const badHex = JSON.stringify({ ...parsedValid, integrityDigest: "1234" });
  assert.equal((await importer.previewImportWithIntegrity(badHex, emptySnap)).valid, false);

  // 7c. Web Crypto non disponibile -> nessun falso checksum e nessuna falsa verifica
  const origCryptoDesc = Object.getOwnPropertyDescriptor(globalThis, "crypto");
  Object.defineProperty(globalThis, "crypto", {
    configurable: true,
    value: { ...(globalThis.crypto ?? {}), subtle: undefined },
  });
  try {
    const noCryptoExport = await exporter.exportOperationalWithIntegrity(repo, {
      bootRecoveryCompleted: true,
    });
    assert.equal(noCryptoExport.ok, true);
    assert.equal(noCryptoExport.digestStatus, "unavailable");
    assert.equal(noCryptoExport.integrityDigest, undefined);
    assert.ok(noCryptoExport.warning);

    const noCryptoPreview = await importer.previewImportWithIntegrity(
      validExport.json!,
      emptySnap
    );
    assert.equal(noCryptoPreview.valid, false);
    assert.equal(noCryptoPreview.digestStatus, "unavailable");
  } finally {
    if (origCryptoDesc) {
      Object.defineProperty(globalThis, "crypto", origCryptoDesc);
    }
  }

  // 7b. Backup precedente privo di digest resta compatibile con avviso esplicito
  const legacyNoDigest = JSON.stringify({
    exportType: OPERATIONAL_EXPORT_TYPE,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    exportedAt: "2026-12-20T10:00:00.000Z",
    data: parsedValid.data,
  });
  const legacyPreview = await importer.previewImportWithIntegrity(legacyNoDigest, emptySnap);
  assert.equal(legacyPreview.valid, true);
  assert.equal(legacyPreview.digestStatus, "missing_legacy");
  assert.ok(legacyPreview.warnings && legacyPreview.warnings.length > 0);

  // 8. Preferenze non autorizzate e proprietà sconosciute rifiutate
  const badPrefKey = JSON.stringify({
    exportType: OPERATIONAL_EXPORT_TYPE,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    exportedAt: "2026-12-20T10:00:00.000Z",
    data: {
      ...(parsedValid.data as Record<string, unknown>),
      preferences: { voiceModeEnabled: true, apiKey: "sk-fake" },
    },
  });
  const badPrefPreview = await importer.previewImportWithIntegrity(badPrefKey, emptySnap);
  assert.equal(badPrefPreview.valid, false);
  assert.match(badPrefPreview.error!, /apiKey/);

  const unknownTop = JSON.stringify({
    exportType: OPERATIONAL_EXPORT_TYPE,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    data: parsedValid.data,
    extraField: 123,
  });
  assert.equal((await importer.previewImportWithIntegrity(unknownTop, emptySnap)).valid, false);

  const unknownGoalProp = structuredClone(parsedValid) as {
    data: { growthGoals: Array<Record<string, unknown>> };
  };
  delete (unknownGoalProp as Record<string, unknown>).integrityAlgorithm;
  delete (unknownGoalProp as Record<string, unknown>).integrityDigest;
  unknownGoalProp.data.growthGoals[0].rogue = true;
  assert.equal(
    (await importer.previewImportWithIntegrity(JSON.stringify(unknownGoalProp), emptySnap)).valid,
    false
  );
});

test("Fase 2 (9-10) - MERGE preserva record e preferenze esistenti; OVERWRITE richiede conferma e invalida aura_operational_recent_ref_v1", async () => {
  const storage = new MemoryStorageAdapter();
  const repo = new DataRepository(storage, { disableIndexedDb: true, isolated: true });
  const fixtureA = buildRichOperationalFixture();
  const goalExisting = { ...fixtureA.goal, title: "Obiettivo ESISTENTE da preservare" };
  repo.persistSnapshot({
    schemaVersion: CURRENT_SCHEMA_VERSION,
    updatedAt: "2026-12-20T10:00:00.000Z",
    revision: 1,
    legacyMigrationCompleted: true,
    plans: [fixtureA.plan],
    missions: [fixtureA.mission],
    growthGoals: [goalExisting],
    preferences: { voiceModeEnabled: false, autoSpeakResponses: true },
  });

  // Backup entrante contiene lo stesso ID obiettivo con titolo diverso + un secondo obiettivo nuovo
  const newGoal = createGrowthGoal({ title: "Nuovo obiettivo importato" }, "2026-12-21T09:00:00.000Z")!;
  const incomingGoalConflict = { ...fixtureA.goal, title: "Obiettivo ENTRANTE NON deve sovrascrivere" };
  const incomingJson = JSON.stringify({
    exportType: OPERATIONAL_EXPORT_TYPE,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    exportedAt: "2026-12-21T09:00:00.000Z",
    data: {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt: "2026-12-21T09:00:00.000Z",
      revision: 2,
      legacyMigrationCompleted: true,
      plans: [],
      missions: [],
      growthGoals: [incomingGoalConflict, newGoal],
      preferences: { voiceModeEnabled: true, defaultPlanHorizon: "monthly" },
    },
  });

  const importer = new DataImportManager();
  const preview = await importer.previewImportWithIntegrity(incomingJson, repo.loadSnapshot());
  assert.equal(preview.valid, true);
  assert.deepEqual(preview.duplicateGoalIds, [goalExisting.id]);

  // 9. MERGE preserva il record esistente e le preferenze già impostate, aggiungendo il nuovo
  const merged = importer.applyImport(repo, preview, {
    mode: "merge",
    confirmed: true,
    bootRecoveryCompleted: true,
  });
  assert.equal(merged.growthGoals.length, 2);
  assert.equal(
    merged.growthGoals.find((g) => g.id === goalExisting.id)?.title,
    "Obiettivo ESISTENTE da preservare"
  );
  assert.equal(
    merged.growthGoals.find((g) => g.id === newGoal.id)?.title,
    "Nuovo obiettivo importato"
  );
  assert.equal(merged.preferences.voiceModeEnabled, false);
  assert.equal(merged.preferences.autoSpeakResponses, true);
  assert.equal(merged.preferences.defaultPlanHorizon, "monthly");

  // 10. OVERWRITE rifiutato senza conferma esplicita
  assert.throws(() => {
    importer.applyImport(repo, preview, {
      mode: "overwrite",
      confirmed: false,
      bootRecoveryCompleted: true,
    });
  }, /Conferma esplicita/i);

  // Simulazione riferimento operativo persistito attivo prima dell'overwrite
  const refMap = new Map<string, string>();
  const refStorage: RecentOperationalRefStoragePort = {
    load: () => refMap.get(OPERATIONAL_RECENT_REF_STORAGE_KEY) ?? null,
    save: (v) => {
      refMap.set(OPERATIONAL_RECENT_REF_STORAGE_KEY, v);
    },
    clear: () => {
      refMap.delete(OPERATIONAL_RECENT_REF_STORAGE_KEY);
    },
  };
  refStorage.save(
    JSON.stringify({
      schemaVersion: 1,
      domain: "goal",
      entityId: goalExisting.id,
      recordedAt: "2026-12-21T09:05:00.000Z",
    })
  );
  const orchestrator = new ConversationalV2ChatOrchestrator(undefined, {
    recentRefStorage: refStorage,
  });
  assert.ok(
    orchestrator.hydrateRecentVerifiedEntity(repo, {
      bootRecoveryCompleted: true,
      nowIso: "2026-12-21T09:06:00.000Z",
    })
  );

  // OVERWRITE confermato sostituisce i dati e (come in App.tsx) resetSessionState() invalida aura_operational_recent_ref_v1
  const overwritten = importer.applyImport(repo, preview, {
    mode: "overwrite",
    confirmed: true,
    bootRecoveryCompleted: true,
  });
  orchestrator.resetSessionState();
  assert.equal(overwritten.growthGoals.length, 2);
  assert.equal(
    overwritten.growthGoals.find((g) => g.id === incomingGoalConflict.id)?.title,
    "Obiettivo ENTRANTE NON deve sovrascrivere"
  );
  assert.equal(refStorage.load(), null);
  assert.equal(orchestrator.getStateSnapshot().recentVerifiedEntity, null);

  // Nessun accesso alla memoria AI richiesto
  const consentService = new ConsentLifecycleService({ storage });
  assert.equal(consentService.getSnapshot({ crisisBlocked: false }).consentState.aiMemoryConsent, false);
});

test("Fase 2 (11-13) - Blocco boot recovery/gate/tombstone, gestione QUOTA_EXCEEDED e zero falsi successi", async () => {
  const exporter = new DataExportManager();
  const importer = new DataImportManager();
  const fixture = buildRichOperationalFixture();

  // 11a. bootRecoveryCompleted: false blocca export e import
  const cleanStorage = new MemoryStorageAdapter();
  const cleanRepo = new DataRepository(cleanStorage, { disableIndexedDb: true, isolated: true });
  const blockedExport = await exporter.exportOperationalWithIntegrity(cleanRepo, {
    bootRecoveryCompleted: false,
  });
  assert.equal(blockedExport.ok, false);
  assert.match(blockedExport.error!, /boot recovery/i);

  const validJson = JSON.stringify({
    exportType: OPERATIONAL_EXPORT_TYPE,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    exportedAt: "2026-12-21T10:00:00.000Z",
    data: {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt: "2026-12-21T10:00:00.000Z",
      revision: 1,
      legacyMigrationCompleted: true,
      plans: [fixture.plan],
      missions: [fixture.mission],
      growthGoals: [fixture.goal],
      preferences: fixture.preferences,
    },
  });
  const preview = await importer.previewImportWithIntegrity(validJson, cleanRepo.loadSnapshot());
  assert.equal(preview.valid, true);
  assert.throws(() => {
    importer.applyImport(cleanRepo, preview, {
      mode: "overwrite",
      confirmed: true,
      bootRecoveryCompleted: false,
    });
  }, /boot recovery/i);
  assert.equal(cleanRepo.getGrowthGoals().length, 0);

  // 11b. Tombstone attivo impedisce aggiramento via export/import
  cleanRepo.deleteOperationalData(true);
  const tombExport = await exporter.exportOperationalWithIntegrity(cleanRepo, {
    bootRecoveryCompleted: true,
  });
  assert.equal(tombExport.ok, false);
  assert.throws(() => {
    importer.applyImport(cleanRepo, preview, {
      mode: "overwrite",
      confirmed: true,
      bootRecoveryCompleted: true,
    });
  });

  // 11c. Archivio corrotto blocca export e import
  const corruptStorage = new MemoryStorageAdapter();
  corruptStorage.setItem(OPERATIONAL_STORAGE_KEY, "{non-valido");
  const corruptRepo = new DataRepository(corruptStorage, { disableIndexedDb: true, isolated: true });
  const corruptExport = await exporter.exportOperationalWithIntegrity(corruptRepo, {
    bootRecoveryCompleted: true,
  });
  assert.equal(corruptExport.ok, false);
  assert.throws(() => {
    importer.applyImport(corruptRepo, preview, {
      mode: "merge",
      confirmed: true,
      bootRecoveryCompleted: true,
    });
  });

  // 12 & 13. QUOTA_EXCEEDED su scrittura import: errore esplicito, dati preesistenti intatti, nessun falso successo
  const backing = new Map<string, string>();
  let failPrimary = false;
  const quotaAdapter: StorageAdapter = {
    name: "QuotaFailPhase2Adapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (failPrimary && k === OPERATIONAL_STORAGE_KEY) {
        const err = new Error("QuotaExceededError");
        err.name = "QuotaExceededError";
        throw err;
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };
  const quotaRepo = new DataRepository(quotaAdapter, { disableIndexedDb: true, isolated: true });
  const initialGoal = createGrowthGoal({ title: "Obiettivo intatto" }, "2026-12-20T08:00:00.000Z")!;
  quotaRepo.saveGrowthGoals([initialGoal]);
  const beforeSnap = structuredClone(quotaRepo.loadSnapshot());

  failPrimary = true;
  assert.throws(() => {
    importer.applyImport(quotaRepo, preview, {
      mode: "overwrite",
      confirmed: true,
      bootRecoveryCompleted: true,
    });
  }, /QUOTA_EXCEEDED/);

  failPrimary = false;
  const afterSnap = quotaRepo.loadSnapshot();
  assert.deepEqual(afterSnap.growthGoals, beforeSnap.growthGoals);
  assert.equal(afterSnap.plans.length, 0);
});

