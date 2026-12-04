import assert from "node:assert/strict";
import test from "node:test";
import {
  buildAppOperationalDeletionFeedback,
  executeAppBootVerification,
  executeAppOperationalDeletion,
  type AppBootRecoveryFeedback,
  type AppOperationalDeletionFeedback,
} from "../App";
import { ASSOCIATIVE_GRAPH_STORAGE_KEYS } from "../cognitive/associativeTypes";
import {
  AI_MEMORY_CONSENT_STORAGE_KEY,
  ConsentLifecycleService,
  LEARNING_CONSENT_STORAGE_KEY,
} from "../cognitive/consentLifecycleService";
import { KNOWLEDGE_EVOLUTION_STORAGE_KEY } from "../cognitive/knowledgeEvolutionStore";
import {
  buildOperationalSnapshotFingerprint,
  createOrchestrationDashboardRegistry,
  executeOrchestrationDashboardRequest,
  hasCompletedVerifiedMutatingStep,
} from "../components/OrchestrationDashboard";
import { AuraMemoryStore, MEMORY_STORAGE_KEYS } from "../memory/storage";
import { runOrchestration } from "../orchestration/orchestrationEngine";
import { createDefaultAuraToolRegistry } from "../orchestration/toolRegistry";
import { createPlan, PLANS_STORAGE_KEY } from "../planning/planningEngine";
import {
  DataRepository,
  OPERATIONAL_BACKUP_KEY,
  OPERATIONAL_DELETION_GUARD_KEY,
  OPERATIONAL_STORAGE_KEY,
  OPERATIONAL_TOMBSTONE_KEY,
} from "./dataManagement";
import {
  ALLOWED_OPERATIONAL_IDB_KEY,
  ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
  IndexedDbMirror,
  LocalStorageAdapter,
  safeAdapterGetItem,
  type MinimalWebStorage,
} from "./storageAdapters";
import {
  CURRENT_SCHEMA_VERSION,
  type IndexedDbMirrorPort,
  type IndexedDbMirrorReadResult,
  type IndexedDbMirrorWriteResult,
  type OperationalDataSnapshot,
} from "./types";

function makeDomLikeError(name: string, message = `${name} occurred`, code?: number): Error {
  const err = new Error(message) as Error & { code?: number };
  err.name = name;
  if (code !== undefined) err.code = code;
  return err;
}

function createCapture<T>() {
  let value: T | null = null;
  return {
    set: (next: T) => {
      value = next;
    },
    get: (): T => {
      assert.ok(value !== null, "Expected captured callback value to be set");
      return value;
    },
  };
}

function createMemoryWebStorage(initial?: Record<string, string>): {
  storage: MinimalWebStorage;
  backingMap: Map<string, string>;
} {
  const backingMap = new Map<string, string>(Object.entries(initial ?? {}));
  const storage: MinimalWebStorage = {
    get length() {
      return backingMap.size;
    },
    key: (index: number) => Array.from(backingMap.keys())[index] ?? null,
    getItem: (key: string) => backingMap.get(key) ?? null,
    setItem: (key: string, value: string) => {
      backingMap.set(key, value);
    },
    removeItem: (key: string) => {
      backingMap.delete(key);
    },
  };
  return { storage, backingMap };
}

function makeEnvelopeString(params: {
  revision: number;
  updatedAt?: string;
  planTitle?: string;
  missionTitle?: string;
  goalTitle?: string;
}): string {
  const updatedAt = params.updatedAt ?? "2026-12-03T10:00:00.000Z";
  return JSON.stringify({
    id: ALLOWED_OPERATIONAL_IDB_KEY,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: updatedAt,
    updatedAt,
    revision: params.revision,
    source: "user",
    status: "active",
    domain: "operational",
    payload: {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt,
      revision: params.revision,
      legacyMigrationCompleted: true,
      plans: params.planTitle
        ? [
            {
              id: `plan-rev-${params.revision}`,
              title: params.planTitle,
              declaredGoal: params.planTitle,
              horizon: "weekly",
              dailyMinutesLimit: 30,
              paused: false,
              tasks: [
                {
                  id: `task-rev-${params.revision}-1`,
                  title: "Step 1",
                  estimatedMinutes: 15,
                  status: "da_fare",
                  priority: "media",
                },
              ],
            },
          ]
        : [],
      missions: params.missionTitle
        ? [
            {
              id: `mission-rev-${params.revision}`,
              title: params.missionTitle,
              description: "Descrizione missione di test",
              category: "focus",
              estimatedMinutes: 10,
              status: "accettata",
              createdAt: updatedAt,
            },
          ]
        : [],
      growthGoals: params.goalTitle
        ? [
            {
              id: `goal-rev-${params.revision}`,
              title: params.goalTitle,
              status: "attivo",
              createdAt: updatedAt,
              updatedAt,
              steps: [],
            },
          ]
        : [],
      preferences: {},
    },
  });
}

function makeTombstoneString(params: {
  deletedRevision: number;
  deletedAt?: string;
}): string {
  return JSON.stringify({
    id: ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
    recordType: "operational_tombstone",
    schemaVersion: CURRENT_SCHEMA_VERSION,
    domain: "operational",
    status: "archived",
    deletedAt: params.deletedAt ?? "2026-12-03T10:05:00.000Z",
    deletedRevision: params.deletedRevision,
    source: "user",
    scope: "operational_only",
    reason: "user_delete",
  });
}

function createMockIdbFactory(options?: {
  openDelayMs?: number;
  txDelayMs?: (op: "get" | "put" | "delete", key: string) => number;
  asyncOpenError?: Error | null;
}) {
  const stores = new Map<string, Map<string, unknown>>();
  let openCounter = 0;

  const factory = {
    open(name: string, _version?: number): IDBOpenDBRequest {
      openCounter += 1;
      const objectStoreNames = new Set<string>();
      if (stores.has(name)) {
        objectStoreNames.add("kv_store");
      }

      const req: Record<string, unknown> = {
        result: undefined,
        error: null,
        transaction: null,
        onsuccess: null,
        onerror: null,
        onblocked: null,
        onupgradeneeded: null,
      };

      const dbObj: Record<string, unknown> = {
        name,
        version: 1,
        objectStoreNames: {
          contains: (storeName: string) => objectStoreNames.has(storeName),
        },
        createObjectStore: (storeName: string) => {
          objectStoreNames.add(storeName);
          if (!stores.has(name)) {
            stores.set(name, new Map());
          }
          return {};
        },
        onversionchange: null,
        onclose: null,
        close: () => undefined,
        transaction: (_storeName: string, mode: IDBTransactionMode) => {
          const txObj: Record<string, unknown> = {
            mode,
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: () => ({
              put: (value: unknown, key: string) => scheduleOp("put", key, value),
              get: (key: string) => scheduleOp("get", key),
              delete: (key: string) => scheduleOp("delete", key),
            }),
          };

          const scheduleOp = (
            op: "get" | "put" | "delete",
            key: string,
            value?: unknown
          ): IDBRequest<unknown> => {
            const opReq: Record<string, unknown> = {
              result: undefined,
              error: null,
              onsuccess: null,
              onerror: null,
            };
            const delay = options?.txDelayMs ? options.txDelayMs(op, key) : 2;
            setTimeout(() => {
              if (!stores.has(name)) {
                stores.set(name, new Map());
              }
              const kv = stores.get(name)!;
              if (op === "put") {
                kv.set(key, value);
                opReq.result = key;
              } else if (op === "get") {
                opReq.result = kv.get(key);
              } else if (op === "delete") {
                kv.delete(key);
                opReq.result = undefined;
              }
              (opReq.onsuccess as (() => void) | null)?.();
              (txObj.oncomplete as (() => void) | null)?.();
            }, delay);
            return opReq as unknown as IDBRequest<unknown>;
          };

          return txObj as unknown as IDBTransaction;
        },
      };

      setTimeout(() => {
        if (options?.asyncOpenError) {
          req.error = options.asyncOpenError;
          (req.onerror as (() => void) | null)?.();
          return;
        }
        req.result = dbObj;
        if (!objectStoreNames.has("kv_store")) {
          (req.onupgradeneeded as (() => void) | null)?.();
        }
        (req.onsuccess as (() => void) | null)?.();
      }, options?.openDelayMs ?? 2);

      return req as unknown as IDBOpenDBRequest;
    },
  };

  return {
    factory: factory as unknown as IDBFactory,
    stores,
    getOpenCount: () => openCounter,
  };
}

function createHarness(params?: {
  initialLocal?: Record<string, string>;
  dbName?: string;
  idbFactory?: IDBFactory | null;
  idbEnabled?: boolean;
}) {
  const { storage, backingMap } = createMemoryWebStorage(params?.initialLocal);
  const mirror =
    params?.idbEnabled === false
      ? null
      : new IndexedDbMirror({
          dbName: params?.dbName ?? `c3c2bj_db_${Math.random().toString(36).slice(2, 8)}`,
          idbFactory: params?.idbFactory ?? null,
          enabled: params?.idbEnabled ?? true,
        });
  const dataRepository = new DataRepository(storage, {
    idbMirror: mirror,
    disableIndexedDb: params?.idbEnabled === false,
  });
  const memoryStore = new AuraMemoryStore(storage);
  const consentService = new ConsentLifecycleService({
    storage,
    memoryStore,
  });

  return {
    storage,
    backingMap,
    mirror,
    dataRepository,
    memoryStore,
    consentService,
  };
}

test("C3-C2b-J.1: Recovery da IndexedDB quando localStorage operativo è vuoto", async () => {
  const mockIdb = createMockIdbFactory();
  const dbName = "c3c2bj_test_1_recovery";
  mockIdb.stores.set(
    dbName,
    new Map([
      [
        ALLOWED_OPERATIONAL_IDB_KEY,
        makeEnvelopeString({
          revision: 4,
          planTitle: "Piano Recuperato da Mirror",
          missionTitle: "Missione Mirror",
          goalTitle: "Obiettivo Mirror",
        }),
      ],
    ])
  );

  const { dataRepository, consentService, memoryStore, backingMap } = createHarness({
    dbName,
    idbFactory: mockIdb.factory,
  });

  // Prima della verifica asincrona, il gate deve restare in protection_unknown e non avere dati locali
  assert.equal(dataRepository.getBootProtectionGateStatus(), "protection_unknown");
  assert.equal(dataRepository.getPlans().length, 0);

  const appliedCapture = createCapture<OperationalDataSnapshot>();
  const feedbackCapture = createCapture<AppBootRecoveryFeedback>();

  const feedback = await executeAppBootVerification({
    dataRepository,
    consentService,
    memoryStore,
    crisisBlocked: false,
    onApplySnapshot: appliedCapture.set,
    onBootFeedback: feedbackCapture.set,
  });

  assert.equal(feedback.status, "recovered");
  assert.equal(feedback.gateStatus, "safe_to_load");
  assert.equal(feedback.recoveryStatus, "recovered_from_mirror");
  assert.equal(feedbackCapture.get().status, "recovered");
  const appliedSnapshot = appliedCapture.get();
  assert.equal(appliedSnapshot.plans.length, 1);
  assert.equal(appliedSnapshot.plans[0].title, "Piano Recuperato da Mirror");
  assert.equal(appliedSnapshot.missions.length, 1);
  assert.equal(appliedSnapshot.missions[0].title, "Missione Mirror");
  assert.equal(appliedSnapshot.growthGoals.length, 1);
  assert.equal(appliedSnapshot.growthGoals[0].title, "Obiettivo Mirror");
  assert.ok(backingMap.has(OPERATIONAL_STORAGE_KEY));
});

test("C3-C2b-J.2: Chiavi legacy presenti + IDB non verificato -> nessuna lettura/migrazione sincrona prematura", async () => {
  const mockIdb = createMockIdbFactory({ openDelayMs: 25 });
  const dbName = "c3c2bj_test_2_gate_sync";
  const legacyPlan = createPlan({
    declaredGoal: "Piano Legacy In Attesa Verifica",
    horizon: "weekly",
    consentEnabled: false,
  });

  const { dataRepository, consentService, memoryStore, backingMap } = createHarness({
    dbName,
    idbFactory: mockIdb.factory,
    initialLocal: {
      [PLANS_STORAGE_KEY]: JSON.stringify([legacyPlan]),
      [MEMORY_STORAGE_KEYS.missions]: JSON.stringify([
        {
          id: "legacy-mission-1",
          title: "Missione Legacy",
          description: "Descrizione",
          category: "focus",
          estimatedMinutes: 5,
          status: "proposta",
          createdAt: "2026-12-03T09:00:00.000Z",
        },
      ]),
      [AI_MEMORY_CONSENT_STORAGE_KEY]: JSON.stringify({
        enabled: true,
        updatedAt: "2026-12-03T09:00:00.000Z",
      }),
      [MEMORY_STORAGE_KEYS.longTerm]: JSON.stringify({
        goalsAndStrategies: ["Obiettivo Consensato Legacy"],
        recurringTopics: [],
        preferences: [],
        completedMilestones: [],
        emotionalPatterns: [],
        updatedAt: "2026-12-03T09:00:00.000Z",
      }),
    },
  });

  // Boot sincrono iniziale identico agli initializer di App: deve restare vuoto finché IDB non è verificato
  assert.equal(dataRepository.getBootProtectionGateStatus(), "protection_unknown");
  assert.deepEqual(dataRepository.getPlans(), []);
  assert.deepEqual(dataRepository.getMissions(), []);
  assert.deepEqual(dataRepository.getGrowthGoals(), []);
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);

  // Se in IDB esisteva un tombstone remoto, la verifica asincrona blocca definitivamente la migrazione legacy
  mockIdb.stores.set(
    dbName,
    new Map([[ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY, makeTombstoneString({ deletedRevision: 3 })]])
  );

  const appliedCapture = createCapture<OperationalDataSnapshot>();
  const feedback = await executeAppBootVerification({
    dataRepository,
    consentService,
    memoryStore,
    crisisBlocked: false,
    onApplySnapshot: appliedCapture.set,
  });

  assert.equal(feedback.status, "blocked");
  assert.equal(feedback.gateStatus, "blocked_by_tombstone");
  assert.equal(feedback.migratedConsentGoalsCount, 0);
  const appliedSnapshot = appliedCapture.get();
  assert.deepEqual(appliedSnapshot.plans, []);
  assert.deepEqual(appliedSnapshot.missions, []);
  assert.deepEqual(appliedSnapshot.growthGoals, []);
});

test("C3-C2b-J.3: Migrazione legacy autorizzata e goalsAndStrategies con source='migration' solo dopo verifica positiva IDB", async () => {
  const mockIdb = createMockIdbFactory();
  const dbName = "c3c2bj_test_3_verified_migration";
  const legacyPlan = createPlan({
    declaredGoal: "Piano Legacy Valido",
    horizon: "weekly",
    consentEnabled: true,
  });

  const { dataRepository, consentService, memoryStore, backingMap } = createHarness({
    dbName,
    idbFactory: mockIdb.factory,
    initialLocal: {
      [PLANS_STORAGE_KEY]: JSON.stringify([legacyPlan]),
      [AI_MEMORY_CONSENT_STORAGE_KEY]: JSON.stringify({
        enabled: true,
        updatedAt: "2026-12-03T09:00:00.000Z",
      }),
      [MEMORY_STORAGE_KEYS.longTerm]: JSON.stringify({
        goalsAndStrategies: ["Meditare 10 minuti", "Scrivere diario serale"],
        recurringTopics: [],
        preferences: [],
        completedMilestones: [],
        emotionalPatterns: [],
        updatedAt: "2026-12-03T09:00:00.000Z",
      }),
    },
  });

  assert.equal(dataRepository.getPlans().length, 0);

  const appliedCapture = createCapture<OperationalDataSnapshot>();
  const feedback = await executeAppBootVerification({
    dataRepository,
    consentService,
    memoryStore,
    crisisBlocked: false,
    onApplySnapshot: appliedCapture.set,
  });

  assert.equal(feedback.status, "verified");
  assert.equal(feedback.gateStatus, "safe_to_load");
  assert.equal(feedback.migratedConsentGoalsCount, 2);
  const appliedSnapshot = appliedCapture.get();
  assert.equal(appliedSnapshot.plans.length, 1);
  assert.equal(appliedSnapshot.plans[0].title, legacyPlan.title);
  assert.deepEqual(
    appliedSnapshot.growthGoals.map((g) => g.title),
    ["Meditare 10 minuti", "Scrivere diario serale"]
  );

  // Verifica che l'envelope salvato da goalsAndStrategies abbia source='migration'
  const rawOperational = backingMap.get(OPERATIONAL_STORAGE_KEY);
  assert.ok(rawOperational);
  const parsedEnvelope = JSON.parse(rawOperational) as { source: string };
  assert.equal(parsedEnvelope.source, "migration");
});

test("C3-C2b-J.4: Tombstone locale presente al boot -> blocca migrazione legacy, recovery backup e goalsAndStrategies", async () => {
  const mockIdb = createMockIdbFactory();
  const dbName = "c3c2bj_test_4_local_tombstone";
  const legacyPlan = createPlan({
    declaredGoal: "Piano Legacy Da Non Risorgere",
    horizon: "daily",
    consentEnabled: true,
  });

  // Anche un backup legacy o uno snapshot backup stale devono restare bloccati
  const { dataRepository, consentService, memoryStore } = createHarness({
    dbName,
    idbFactory: mockIdb.factory,
    initialLocal: {
      [OPERATIONAL_TOMBSTONE_KEY]: makeTombstoneString({ deletedRevision: 7 }),
      [PLANS_STORAGE_KEY]: JSON.stringify([legacyPlan]),
      [OPERATIONAL_BACKUP_KEY]: JSON.stringify({
        plans: [legacyPlan],
        missions: [],
        growthGoals: [],
      }),
      [AI_MEMORY_CONSENT_STORAGE_KEY]: JSON.stringify({
        enabled: true,
        updatedAt: "2026-12-03T09:00:00.000Z",
      }),
      [MEMORY_STORAGE_KEYS.longTerm]: JSON.stringify({
        goalsAndStrategies: ["Goal Da Bloccare Con Tombstone"],
        recurringTopics: [],
        preferences: [],
        completedMilestones: [],
        emotionalPatterns: [],
        updatedAt: "2026-12-03T09:00:00.000Z",
      }),
    },
  });

  const appliedCapture = createCapture<OperationalDataSnapshot>();
  const feedback = await executeAppBootVerification({
    dataRepository,
    consentService,
    memoryStore,
    crisisBlocked: false,
    onApplySnapshot: appliedCapture.set,
  });

  assert.equal(feedback.status, "blocked");
  assert.equal(feedback.gateStatus, "blocked_by_tombstone");
  assert.equal(feedback.migratedConsentGoalsCount, 0);
  const appliedSnapshot = appliedCapture.get();
  assert.deepEqual(appliedSnapshot.plans, []);
  assert.deepEqual(appliedSnapshot.missions, []);
  assert.deepEqual(appliedSnapshot.growthGoals, []);
});

test("C3-C2b-J.5: Tombstone presente solo su IndexedDB al boot -> blocco e riparazione protezione locale senza resurrezione", async () => {
  const mockIdb = createMockIdbFactory();
  const dbName = "c3c2bj_test_5_idb_only_tombstone";
  mockIdb.stores.set(
    dbName,
    new Map([
      [
        ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
        makeTombstoneString({ deletedRevision: 9, deletedAt: "2026-12-03T11:00:00.000Z" }),
      ],
      [
        ALLOWED_OPERATIONAL_IDB_KEY,
        makeEnvelopeString({
          revision: 5,
          updatedAt: "2026-12-03T10:00:00.000Z",
          planTitle: "Piano Pre-Cancellazione Da Bloccare",
        }),
      ],
    ])
  );

  const staleLegacyPlan = createPlan({
    declaredGoal: "Piano Residuo Legacy",
    horizon: "monthly",
    consentEnabled: false,
  });

  const { dataRepository, consentService, memoryStore, backingMap } = createHarness({
    dbName,
    idbFactory: mockIdb.factory,
    initialLocal: {
      [PLANS_STORAGE_KEY]: JSON.stringify([staleLegacyPlan]),
    },
  });

  const appliedCapture = createCapture<OperationalDataSnapshot>();
  const feedback = await executeAppBootVerification({
    dataRepository,
    consentService,
    memoryStore,
    crisisBlocked: false,
    onApplySnapshot: appliedCapture.set,
  });

  assert.equal(feedback.status, "blocked");
  assert.equal(feedback.gateStatus, "blocked_by_tombstone");
  assert.equal(feedback.recoveryStatus, "blocked_by_tombstone");
  const appliedSnapshot = appliedCapture.get();
  assert.deepEqual(appliedSnapshot.plans, []);
  assert.deepEqual(appliedSnapshot.missions, []);
  assert.deepEqual(appliedSnapshot.growthGoals, []);
  // Il tombstone locale deve risultare propagato/riparato in locale
  assert.ok(backingMap.has(OPERATIONAL_TOMBSTONE_KEY));
  assert.equal(dataRepository.getPlans().length, 0);
});

test("C3-C2b-J.6: Guard/tombstone corrotto e storage bloccato (SecurityError selettivo su LocalStorageAdapter.getItem) -> fail-closed", async () => {
  // Parte A: LocalStorageAdapter.getItem su SecurityError selettivo deve propagare e safeAdapterGetItem classificare SECURITY_ERROR
  const securityBacking = createMemoryWebStorage().backingMap;
  const selectiveSecurityStorage: MinimalWebStorage = {
    get length() {
      return securityBacking.size;
    },
    key: (idx: number) => Array.from(securityBacking.keys())[idx] ?? null,
    getItem: (key: string) => {
      if (key === OPERATIONAL_TOMBSTONE_KEY) {
        throw makeDomLikeError("SecurityError", "Accesso negato alla chiave tombstone", 18);
      }
      return securityBacking.get(key) ?? null;
    },
    setItem: (key: string, val: string) => {
      securityBacking.set(key, val);
    },
    removeItem: (key: string) => {
      securityBacking.delete(key);
    },
  };

  const adapter = new LocalStorageAdapter(selectiveSecurityStorage);
  assert.throws(
    () => adapter.getItem(OPERATIONAL_TOMBSTONE_KEY),
    (err: unknown) => err instanceof Error && err.name === "SecurityError"
  );
  const safeRead = safeAdapterGetItem(adapter, OPERATIONAL_TOMBSTONE_KEY);
  assert.equal(safeRead.ok, false);
  assert.equal(safeRead.errorCode, "SECURITY_ERROR");

  const repoBlocked = new DataRepository(adapter, { disableIndexedDb: true });
  assert.equal(repoBlocked.getBootProtectionGateStatus(), "protection_unavailable");
  assert.deepEqual(repoBlocked.getPlans(), []);

  // Parte B: Guard / Tombstone corrotto in locale -> protection_corrupted + feedback corrupted e stato vuoto
  const mockIdb = createMockIdbFactory();
  const corruptedHarness = createHarness({
    dbName: "c3c2bj_test_6_corrupted",
    idbFactory: mockIdb.factory,
    initialLocal: {
      [OPERATIONAL_TOMBSTONE_KEY]: "{not-valid-tombstone-json",
      [OPERATIONAL_DELETION_GUARD_KEY]: "{broken-guard",
      [PLANS_STORAGE_KEY]: JSON.stringify([
        createPlan({ declaredGoal: "Piano Non Migra Se Corrotto", horizon: "weekly", consentEnabled: false }),
      ]),
    },
  });

  const appliedCapture = createCapture<OperationalDataSnapshot>();
  const bootFeedback = await executeAppBootVerification({
    dataRepository: corruptedHarness.dataRepository,
    consentService: corruptedHarness.consentService,
    memoryStore: corruptedHarness.memoryStore,
    crisisBlocked: false,
    onApplySnapshot: appliedCapture.set,
  });

  assert.equal(bootFeedback.status, "corrupted");
  assert.equal(bootFeedback.gateStatus, "protection_corrupted");
  const appliedSnapshot = appliedCapture.get();
  assert.deepEqual(appliedSnapshot.plans, []);
  assert.deepEqual(appliedSnapshot.missions, []);
  assert.deepEqual(appliedSnapshot.growthGoals, []);
});

test("C3-C2b-J.7: Eliminazione asincrona da UI attende il completamento reale e blocca doppi click concorrenti", async () => {
  const slowIdb = createMockIdbFactory({
    txDelayMs: (op) => (op === "put" || op === "delete" ? 30 : 2),
  });
  const dbName = "c3c2bj_test_7_async_delete";
  const { dataRepository } = createHarness({
    dbName,
    idbFactory: slowIdb.factory,
  });

  await dataRepository.ensureBootRecoveryVerifiedAsync();
  dataRepository.savePlans([
    createPlan({ declaredGoal: "Piano Da Eliminare Async", horizon: "weekly", consentEnabled: false }),
  ]);
  assert.equal(dataRepository.getPlans().length, 1);

  let inFlight = false;
  const feedbackEvents: AppOperationalDeletionFeedback[] = [];
  const appliedCapture = createCapture<OperationalDataSnapshot>();

  const firstDeletePromise = executeAppOperationalDeletion({
    dataRepository,
    isInFlight: () => inFlight,
    setInFlight: (active) => {
      inFlight = active;
    },
    onApplySnapshot: appliedCapture.set,
    onFeedback: (fb) => {
      feedbackEvents.push(fb);
    },
  });

  // Subito dopo il click iniziale, inFlight deve essere attivo e un secondo click concorrente deve essere ignorato
  assert.equal(inFlight, true);
  assert.equal(feedbackEvents[0]?.variant, "pending");

  const secondClickResult = await executeAppOperationalDeletion({
    dataRepository,
    isInFlight: () => inFlight,
    setInFlight: (active) => {
      inFlight = active;
    },
    onFeedback: (fb) => {
      feedbackEvents.push(fb);
    },
  });
  assert.equal(secondClickResult, null);

  const firstResult = await firstDeletePromise;
  assert.ok(firstResult);
  assert.equal(firstResult.status, "completed");
  assert.equal(firstResult.deletedLocal, true);
  assert.equal(firstResult.durableGuarantee, true);
  assert.equal(inFlight, false);
  const appliedSnap = appliedCapture.get();
  assert.deepEqual(appliedSnap.plans, []);
  assert.deepEqual(appliedSnap.missions, []);
  assert.deepEqual(appliedSnap.growthGoals, []);
  assert.equal(feedbackEvents[feedbackEvents.length - 1]?.variant, "success");
});

test("C3-C2b-J.8: Cancellazione parziale o solo runtime_only senza falso successo positivo", async () => {
  // Caso A: Storage completamente non scrivibile (neanche guard locale, ne' IndexedDB) -> partial_failure + runtime_only (warning)
  const runtimeOnlyBacking = createMemoryWebStorage().backingMap;
  const initialPlan = createPlan({
    declaredGoal: "Piano Locale Non Scrivibile Tombstone",
    horizon: "daily",
    consentEnabled: false,
  });
  const seedRepo = new DataRepository(createMemoryWebStorage().storage, { disableIndexedDb: true });
  seedRepo.savePlans([initialPlan]);
  // Usiamo storage dove la chiave operativa è cancellabile ma tombstone e guard falliscono QUOTA_EXCEEDED
  const selectiveQuotaStorage: MinimalWebStorage = {
    get length() {
      return runtimeOnlyBacking.size;
    },
    key: (i: number) => Array.from(runtimeOnlyBacking.keys())[i] ?? null,
    getItem: (k: string) => runtimeOnlyBacking.get(k) ?? null,
    setItem: (k: string, v: string) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY) {
        throw makeDomLikeError("QuotaExceededError", "Quota esaurita per protezione", 22);
      }
      runtimeOnlyBacking.set(k, v);
    },
    removeItem: (k: string) => {
      runtimeOnlyBacking.delete(k);
    },
  };
  const repoRuntimeOnly = new DataRepository(selectiveQuotaStorage, { disableIndexedDb: true });
  repoRuntimeOnly.savePlans([initialPlan]);

  let inFlight = false;
  const feedbackCapture = createCapture<AppOperationalDeletionFeedback>();
  const resRuntimeOnly = await executeAppOperationalDeletion({
    dataRepository: repoRuntimeOnly,
    isInFlight: () => inFlight,
    setInFlight: (v) => {
      inFlight = v;
    },
    onFeedback: feedbackCapture.set,
  });

  assert.ok(resRuntimeOnly);
  assert.equal(resRuntimeOnly.status, "partial_failure");
  assert.equal(resRuntimeOnly.protectionLevel, "runtime_only");
  assert.equal(resRuntimeOnly.durableGuarantee, false);
  const finalFeedback = feedbackCapture.get();
  assert.equal(finalFeedback.variant, "warning");
  assert.match(finalFeedback.title, /runtime_only|solo in sessione/i);

  // Caso B: Mirror IndexedDB fallisce in delete/tombstone put -> partial_failure (non completed!)
  const failingMirror: IndexedDbMirrorPort = {
    getDbName: () => "failing_mirror",
    getLastResult: () => null,
    isSupported: () => true,
    async get(key: string): Promise<IndexedDbMirrorReadResult> {
      return {
        ok: true,
        operation: "get",
        key,
        status: "not_found",
        found: false,
        value: null,
      };
    },
    async put(key: string): Promise<IndexedDbMirrorWriteResult> {
      return {
        ok: false,
        operation: "put",
        key,
        status: "failed",
        errorCode: "ABORT_ERROR",
        message: "Mirror write aborted during test",
      };
    },
    async delete(key: string): Promise<IndexedDbMirrorWriteResult> {
      return {
        ok: false,
        operation: "delete",
        key,
        status: "failed",
        errorCode: "ABORT_ERROR",
        message: "Mirror delete aborted during test",
      };
    },
  };

  const { storage } = createMemoryWebStorage();
  const repoMirrorFail = new DataRepository(storage, { idbMirror: failingMirror });
  await repoMirrorFail.ensureBootRecoveryVerifiedAsync();
  repoMirrorFail.savePlans([initialPlan]);

  const resMirrorFail = await repoMirrorFail.deleteOperationalDataAsync(true);
  const mirrorFeedback = buildAppOperationalDeletionFeedback(resMirrorFail);
  assert.equal(resMirrorFail.status, "partial_failure");
  assert.equal(mirrorFeedback.variant, "warning");
  assert.notEqual(mirrorFeedback.title, "Dati operativi eliminati definitivamente");
});

test("C3-C2b-J.9: Nessuna ricreazione automatica di missioni predefinite dopo cancellazione", async () => {
  const mockIdb = createMockIdbFactory();
  const dbName = "c3c2bj_test_9_no_default_missions";
  const { storage, dataRepository, consentService, memoryStore } = createHarness({
    dbName,
    idbFactory: mockIdb.factory,
  });

  await dataRepository.ensureBootRecoveryVerifiedAsync();
  dataRepository.saveMissions([
    {
      id: "m-custom-1",
      title: "Missione Utente Reale",
      description: "Test",
      category: "Organizzazione quotidiana",
      estimatedMinutes: 10,
      durationLabel: "10 min",
      effortLevel: "basso",
      goal: "Testare persistenza missioni",
      instructions: ["Passo 1"],
      status: "accettata",
      source: "manual",
      createdAt: "2026-12-03T10:00:00.000Z",
    },
  ]);
  assert.equal(dataRepository.getMissions().length, 1);

  let inFlight = false;
  const postDeleteCapture = createCapture<OperationalDataSnapshot>();
  const deleteRes = await executeAppOperationalDeletion({
    dataRepository,
    isInFlight: () => inFlight,
    setInFlight: (v) => {
      inFlight = v;
    },
    onApplySnapshot: postDeleteCapture.set,
  });
  assert.ok(deleteRes);
  assert.equal(deleteRes.status, "completed");
  assert.deepEqual(postDeleteCapture.get().missions, []);

  // Simula riavvio completo con nuova istanza DataRepository su stesso storage + IDB
  const repoAfterRestart = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mockIdb.factory }),
  });
  assert.deepEqual(repoAfterRestart.getMissions(), []);

  const rebootCapture = createCapture<OperationalDataSnapshot>();
  const rebootFeedback = await executeAppBootVerification({
    dataRepository: repoAfterRestart,
    consentService,
    memoryStore,
    crisisBlocked: false,
    onApplySnapshot: rebootCapture.set,
  });
  assert.equal(rebootFeedback.status, "blocked");
  assert.deepEqual(rebootCapture.get().missions, []);
  assert.deepEqual(repoAfterRestart.getMissions(), []);
});

test("C3-C2b-J.10: Tool Registry con Boot Gate non verificato o fallito attende verifica o blocca fail-closed", async () => {
  // Caso A: Boot Gate in protection_unavailable -> tutti i tool operativi (planning, growth, mission) bloccano fail-closed
  const blockedStorage: MinimalWebStorage = {
    get length() {
      return 0;
    },
    key: () => null,
    getItem: () => {
      throw makeDomLikeError("SecurityError", "Storage bloccato per tool test", 18);
    },
    setItem: () => {
      throw makeDomLikeError("SecurityError", "Storage bloccato per tool test", 18);
    },
    removeItem: () => {
      throw makeDomLikeError("SecurityError", "Storage bloccato per tool test", 18);
    },
  };

  const planRunBlocked = await runOrchestration({
    request: "Mostra i miei piani",
    consentEnabled: false,
    storage: blockedStorage,
  });
  assert.equal(planRunBlocked.steps[0].toolId, "planning_engine");
  assert.equal(planRunBlocked.steps[0].result?.ok, false);
  assert.equal(planRunBlocked.steps[0].result?.verified, false);
  assert.equal(planRunBlocked.status, "failed");

  const growthRunBlocked = await runOrchestration({
    request: "Visualizza i miei obiettivi di crescita",
    consentEnabled: false,
    storage: blockedStorage,
  });
  assert.equal(growthRunBlocked.steps[0].toolId, "growth_engine");
  assert.equal(growthRunBlocked.steps[0].result?.ok, false);
  assert.equal(growthRunBlocked.steps[0].result?.verified, false);
  assert.equal(growthRunBlocked.status, "failed");

  const missionRunBlocked = await runOrchestration({
    request: "Mostrami le mie missioni",
    consentEnabled: false,
    storage: blockedStorage,
  });
  assert.equal(missionRunBlocked.steps[0].toolId, "mission_engine");
  assert.equal(missionRunBlocked.steps[0].result?.ok, false);
  assert.equal(missionRunBlocked.steps[0].result?.verified, false);
  assert.equal(missionRunBlocked.status, "failed");

  // Caso B: Repo iniettabile con tombstone locale -> il READ dai tool non resuscita chiavi legacy
  const legacyPlan = createPlan({
    declaredGoal: "Piano Legacy Da Non Leggere Da Tool",
    horizon: "weekly",
    consentEnabled: false,
  });
  const { storage: tombstoneStorage } = createMemoryWebStorage({
    [OPERATIONAL_TOMBSTONE_KEY]: makeTombstoneString({ deletedRevision: 3 }),
    [PLANS_STORAGE_KEY]: JSON.stringify([legacyPlan]),
  });

  const tombstonePlanRun = await runOrchestration({
    request: "Mostra i miei piani",
    consentEnabled: false,
    storage: tombstoneStorage,
  });
  assert.equal(tombstonePlanRun.status, "completed");
  assert.equal(tombstonePlanRun.steps[0].result?.ok, true);
  const planData = tombstonePlanRun.steps[0].result?.data as { plans: unknown[] };
  assert.deepEqual(planData.plans, []);
});

test("C3-C2b-J.11: Tool Registry READ / CREATE / UPDATE / DELETE su storage verificato mantengono coerenza senza perdite", async () => {
  const { storage } = createMemoryWebStorage();

  // CREATE con approvazione esplicita
  const createRun = await runOrchestration({
    request: "Crea un piano settimanale per studiare TypeScript",
    consentEnabled: false,
    storage,
    explicitSteps: [
      {
        id: "create-1",
        toolId: "planning_engine",
        operation: "CREATE",
        input: { declaredGoal: "Studiare TypeScript avanzato", horizon: "weekly" },
      },
    ],
    approvedStepIds: ["create-1"],
  });
  assert.equal(createRun.status, "completed");
  const createdPlan = createRun.steps[0].result?.data as { id: string; title: string };
  assert.ok(createdPlan?.id);

  // READ riutilizza lo stesso repository coerente
  const readRun = await runOrchestration({
    request: "Mostrami i miei piani",
    consentEnabled: false,
    storage,
  });
  assert.equal(readRun.status, "completed");
  const readPlans = (readRun.steps[0].result?.data as { plans: Array<{ id: string }> }).plans;
  assert.equal(readPlans.length, 1);
  assert.equal(readPlans[0].id, createdPlan.id);

  // UPDATE con approvazione esplicita
  const updateRun = await runOrchestration({
    request: "Aggiorna il piano",
    consentEnabled: false,
    storage,
    explicitSteps: [
      {
        id: "upd-1",
        toolId: "planning_engine",
        operation: "UPDATE",
        input: { planId: createdPlan.id, title: "TypeScript Avanzato Aggiornato" },
      },
    ],
    approvedStepIds: ["upd-1"],
  });
  assert.equal(updateRun.status, "completed");

  const repoCheck = new DataRepository(storage, { disableIndexedDb: true });
  assert.equal(repoCheck.getPlans()[0].title, "TypeScript Avanzato Aggiornato");

  // DELETE con approvazione esplicita
  const deleteRun = await runOrchestration({
    request: "Elimina il piano",
    consentEnabled: false,
    storage,
    explicitSteps: [
      {
        id: "del-1",
        toolId: "planning_engine",
        operation: "DELETE",
        input: { planId: createdPlan.id },
      },
    ],
    approvedStepIds: ["del-1"],
  });
  assert.equal(deleteRun.status, "completed");
  assert.equal(repoCheck.getPlans().length, 0);
});

test("C3-C2b-J.12: StrictMode double-invoke deduplication, unmount guard e timeout limitato", async () => {
  // Parte A: Double-invoke (React StrictMode) deve coalizzare verso una sola apertura IndexedDB e ignorare mount cancellato
  const delayedIdb = createMockIdbFactory({ openDelayMs: 25 });
  const dbName = "c3c2bj_test_12_strictmode";
  delayedIdb.stores.set(
    dbName,
    new Map([[ALLOWED_OPERATIONAL_IDB_KEY, makeEnvelopeString({ revision: 2, planTitle: "Piano StrictMode" })]])
  );

  const { dataRepository, consentService, memoryStore } = createHarness({
    dbName,
    idbFactory: delayedIdb.factory,
  });

  let mount1Cancelled = false;
  let mount1Applied = 0;
  let mount2Applied = 0;

  const p1 = executeAppBootVerification({
    dataRepository,
    consentService,
    memoryStore,
    crisisBlocked: false,
    isCancelled: () => mount1Cancelled,
    onApplySnapshot: () => {
      mount1Applied += 1;
    },
  });

  // Simula Cleanup 1 prima del completamento
  mount1Cancelled = true;

  // Simula Mount 2 immediato
  const p2 = executeAppBootVerification({
    dataRepository,
    consentService,
    memoryStore,
    crisisBlocked: false,
    isCancelled: () => false,
    onApplySnapshot: () => {
      mount2Applied += 1;
    },
  });

  const [fb1, fb2] = await Promise.all([p1, p2]);
  assert.equal(mount1Applied, 0);
  assert.equal(mount2Applied, 1);
  assert.equal(fb2.status, "recovered");
  assert.ok(fb1);
  // getOpenCount <= 2 (1 get per operational/tombstone nella singola run coalesced, non raddoppiata tra p1 e p2)
  assert.ok(delayedIdb.getOpenCount() <= 2);

  // Parte B: Timeout limitato non lascia Promise appesa
  const verySlowIdb = createMockIdbFactory({ openDelayMs: 200 });
  const slowHarness = createHarness({
    dbName: "c3c2bj_test_12_timeout",
    idbFactory: verySlowIdb.factory,
  });
  let timeoutFeedback: AppBootRecoveryFeedback | null = null;
  const timedOutResult = await executeAppBootVerification({
    dataRepository: slowHarness.dataRepository,
    consentService: slowHarness.consentService,
    memoryStore: slowHarness.memoryStore,
    crisisBlocked: false,
    timeoutMs: 15,
    onBootFeedback: (fb) => {
      timeoutFeedback = fb;
    },
  });
  assert.equal(timedOutResult.status, "timeout");
  assert.equal(timedOutResult.gateStatus, "protection_unknown");
  assert.ok(timeoutFeedback);

  // Parte C: Unmount durante delete async non invoca callback di stato su componente smontato
  const delIdb = createMockIdbFactory({ txDelayMs: () => 25 });
  const delHarness = createHarness({
    dbName: "c3c2bj_test_12_unmount_del",
    idbFactory: delIdb.factory,
  });
  await delHarness.dataRepository.ensureBootRecoveryVerifiedAsync();

  let mounted = true;
  let inFlight = false;
  let postUnmountCalls = 0;

  const delPromise = executeAppOperationalDeletion({
    dataRepository: delHarness.dataRepository,
    isInFlight: () => inFlight,
    setInFlight: (v) => {
      inFlight = v;
    },
    isMounted: () => mounted,
    onApplySnapshot: () => {
      postUnmountCalls += 1;
    },
    onFeedback: (fb) => {
      if (fb.variant !== "pending") {
        postUnmountCalls += 1;
      }
    },
  });
  mounted = false;
  await delPromise;
  assert.equal(postUnmountCalls, 0);
  assert.equal(inFlight, false);
});

test("C3-C2b-J.13: Integrità byte-for-byte di tutte le chiavi Memoria AI attraverso recovery, migrazione, tool e delete", async () => {
  const mockIdb = createMockIdbFactory();
  const dbName = "c3c2bj_test_13_ai_memory_integrity";
  const protectedPayload: Record<string, string> = {
    [MEMORY_STORAGE_KEYS.consent]: JSON.stringify({
      enabled: true,
      updatedAt: "2026-12-03T08:00:00.000Z",
    }),
    [MEMORY_STORAGE_KEYS.shortTerm]: JSON.stringify({
      messages: [{ role: "user", text: "Messaggio personale protetto", time: "08:01" }],
      updatedAt: "2026-12-03T08:01:00.000Z",
    }),
    [MEMORY_STORAGE_KEYS.longTerm]: JSON.stringify({
      goalsAndStrategies: ["Obiettivo personale intatto"],
      recurringTopics: ["equilibrio"],
      preferences: ["mattina"],
      completedMilestones: ["prima settimana"],
      emotionalPatterns: ["calma"],
      updatedAt: "2026-12-03T08:02:00.000Z",
    }),
    [MEMORY_STORAGE_KEYS.checkIns]: JSON.stringify([
      { date: "2026-12-03T08:03:00.000Z", stress: 3, mood: "Sereno" },
    ]),
    [MEMORY_STORAGE_KEYS.emotionalTrends]: JSON.stringify([
      {
        id: "emo-1",
        date: "2026-12-03T08:04:00.000Z",
        primaryEmotion: "Serenità",
        secondaryEmotions: [],
        intensity: 3,
        confidence: 0.9,
        uncertain: false,
        stressSignals: [],
        source: "checkin",
      },
    ]),
    [MEMORY_STORAGE_KEYS.legacyCheckIns]: JSON.stringify([{ stress: 3, mood: "Sereno" }]),
    [ASSOCIATIVE_GRAPH_STORAGE_KEYS.aiMemory]: JSON.stringify({ nodes: [], edges: [] }),
    [LEARNING_CONSENT_STORAGE_KEY]: JSON.stringify({
      learningConsent: true,
      updatedAt: "2026-12-03T08:05:00.000Z",
    }),
    [KNOWLEDGE_EVOLUTION_STORAGE_KEY]: JSON.stringify({ version: 1, entries: [] }),
    [PLANS_STORAGE_KEY]: JSON.stringify([
      createPlan({ declaredGoal: "Piano Operativo Isolato", horizon: "weekly", consentEnabled: true }),
    ]),
  };

  const { dataRepository, consentService, memoryStore, backingMap, storage } = createHarness({
    dbName,
    idbFactory: mockIdb.factory,
    initialLocal: protectedPayload,
  });

  const beforeSnapshots = new Map<string, string | undefined>();
  const protectedKeys = [
    MEMORY_STORAGE_KEYS.consent,
    MEMORY_STORAGE_KEYS.shortTerm,
    MEMORY_STORAGE_KEYS.longTerm,
    MEMORY_STORAGE_KEYS.checkIns,
    MEMORY_STORAGE_KEYS.emotionalTrends,
    MEMORY_STORAGE_KEYS.legacyCheckIns,
    ASSOCIATIVE_GRAPH_STORAGE_KEYS.aiMemory,
    LEARNING_CONSENT_STORAGE_KEY,
    KNOWLEDGE_EVOLUTION_STORAGE_KEY,
  ];
  for (const key of protectedKeys) {
    beforeSnapshots.set(key, backingMap.get(key));
  }

  // 1) Boot recovery + migrazione legacy
  await executeAppBootVerification({
    dataRepository,
    consentService,
    memoryStore,
    crisisBlocked: false,
  });

  // 2) Esecuzione tool operativi READ e CREATE
  await runOrchestration({
    request: "Mostra i miei piani",
    consentEnabled: true,
    storage,
  });

  // 3) Cancellazione operativa asincrona
  let inFlight = false;
  await executeAppOperationalDeletion({
    dataRepository,
    isInFlight: () => inFlight,
    setInFlight: (v) => {
      inFlight = v;
    },
  });

  // Tutte le 9 chiavi AI Memory / personali devono restare intatte byte-for-byte
  for (const key of protectedKeys) {
    assert.equal(backingMap.get(key), beforeSnapshots.get(key), `Chiave protetta alterata: ${key}`);
  }
  // E i dati operativi devono essere eliminati
  assert.equal(dataRepository.getPlans().length, 0);
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
});

test("C3-C2b-L.1: OrchestrationDashboard riceve e usa esattamente la stessa istanza DataRepository di App.tsx", async () => {
  const mockIdb = createMockIdbFactory();
  const dbName = "c3c2bl_test_1_shared_repo";
  const { dataRepository: appRepository } = createHarness({
    dbName,
    idbFactory: mockIdb.factory,
  });

  await appRepository.ensureBootRecoveryVerifiedAsync();

  const appRegistry = createDefaultAuraToolRegistry(appRepository);
  const dashboardRegistry = createOrchestrationDashboardRegistry(appRepository);

  // Inserimento diretto su appRepository senza usare storage condiviso con altre istanze
  const directPlan = createPlan({
    declaredGoal: "Piano creato su istanza condivisa App",
    horizon: "weekly",
    consentEnabled: false,
  });
  appRepository.savePlans([directPlan]);

  // Il registro della Dashboard deve leggere immediatamente dalla stessa istanza in-memory (anche senza toccare IDB)
  const controller = new AbortController();
  const readOutcome = await executeOrchestrationDashboardRequest({
    requestText: "Mostrami i miei piani",
    consent: false,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository: appRepository,
    signal: controller.signal,
  });

  assert.equal(readOutcome.skipped, false);
  assert.equal(readOutcome.run?.status, "completed");
  const readPlans = (
    readOutcome.run?.steps[0]?.result?.data as { plans: Array<{ id: string; title: string }> }
  )?.plans;
  assert.equal(readPlans.length, 1);
  assert.equal(readPlans[0].id, directPlan.id);

  // Una mutazione tramite Dashboard aggiorna la stessa revisione e gate state di appRepository e appRegistry
  const createOutcome = await executeOrchestrationDashboardRequest({
    requestText: "Crea piano condiviso",
    consent: false,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository: appRepository,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "shared-create-1",
        toolId: "planning_engine",
        operation: "CREATE",
        input: { declaredGoal: "Piano condiviso Dashboard->App", horizon: "weekly" },
      },
    ],
    approvedStepIds: ["shared-create-1"],
  });

  assert.equal(createOutcome.run?.status, "completed");
  assert.equal(appRepository.getPlans().length, 2);

  const appReadRun = await runOrchestration(
    {
      request: "Mostra i miei piani",
      consentEnabled: false,
    },
    appRegistry
  );
  const appPlans = (appReadRun.steps[0]?.result?.data as { plans: unknown[] })?.plans;
  assert.equal(appPlans.length, 2);
});

test("C3-C2b-L.2: Un CREATE riuscito tramite OrchestrationDashboard aggiorna subito lo stato principale di App", async () => {
  const mockIdb = createMockIdbFactory();
  const { dataRepository } = createHarness({
    dbName: "c3c2bl_test_2_create_sync",
    idbFactory: mockIdb.factory,
  });
  await dataRepository.ensureBootRecoveryVerifiedAsync();

  const dashboardRegistry = createOrchestrationDashboardRegistry(dataRepository);
  let mainAppState = dataRepository.loadSnapshot();
  let syncCalls = 0;
  const syncOperationalStateFromRepository = () => {
    syncCalls += 1;
    mainAppState = dataRepository.loadSnapshot();
  };

  // Percorso A: con consenso attivo (rischio MEDIO + plan_write), la prima chiamata chiede approvazione e NON notifica
  const awaitingOutcome = await executeOrchestrationDashboardRequest({
    requestText: "Crea un piano settimanale per correre tre volte a settimana",
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    onOperationalDataChanged: syncOperationalStateFromRepository,
  });

  assert.equal(awaitingOutcome.run?.status, "awaiting_approval");
  assert.equal(awaitingOutcome.notifiedOperationalChange, false);
  assert.equal(syncCalls, 0);
  assert.equal(mainAppState.plans.length, 0);

  const approvalStepId = awaitingOutcome.run?.steps.find(
    (s) => s.status === "awaiting_approval"
  )?.id;
  assert.ok(approvalStepId);

  // Dopo approvazione esplicita, CREATE completa e notifica subito lo stato principale
  const approvedOutcome = await executeOrchestrationDashboardRequest({
    requestText: "Crea un piano settimanale per correre tre volte a settimana",
    approvedStepIds: [approvalStepId],
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    onOperationalDataChanged: syncOperationalStateFromRepository,
  });

  assert.equal(approvedOutcome.run?.status, "completed");
  assert.equal(approvedOutcome.notifiedOperationalChange, true);
  assert.equal(approvedOutcome.snapshotChanged, true);
  assert.equal(syncCalls, 1);
  assert.equal(mainAppState.plans.length, 1);
  assert.match(mainAppState.plans[0].title, /correre/i);
});

test("C3-C2b-L.3: Un UPDATE riuscito tramite OrchestrationDashboard aggiorna subito lo stato principale di App", async () => {
  const mockIdb = createMockIdbFactory();
  const { dataRepository } = createHarness({
    dbName: "c3c2bl_test_3_update_sync",
    idbFactory: mockIdb.factory,
  });
  await dataRepository.ensureBootRecoveryVerifiedAsync();

  const initialPlan = createPlan({
    declaredGoal: "Titolo Originale Piano",
    horizon: "weekly",
    consentEnabled: true,
  });
  dataRepository.savePlans([initialPlan]);

  const dashboardRegistry = createOrchestrationDashboardRegistry(dataRepository);
  let mainAppState = dataRepository.loadSnapshot();
  let syncCalls = 0;
  const syncOperationalStateFromRepository = () => {
    syncCalls += 1;
    mainAppState = dataRepository.loadSnapshot();
  };

  // Senza approvazione -> awaiting_approval, nessuna notifica
  const pendingUpdate = await executeOrchestrationDashboardRequest({
    requestText: "Aggiorna titolo piano",
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "upd-plan-1",
        toolId: "planning_engine",
        operation: "UPDATE",
        input: {
          planId: initialPlan.id,
          title: "Titolo Aggiornato Immediatamente",
          dailyMinutesLimit: 45,
        },
      },
    ],
    onOperationalDataChanged: syncOperationalStateFromRepository,
  });
  assert.equal(pendingUpdate.run?.status, "awaiting_approval");
  assert.equal(pendingUpdate.notifiedOperationalChange, false);
  assert.equal(syncCalls, 0);

  // Con approvazione -> aggiorna subito stato principale
  const completedUpdate = await executeOrchestrationDashboardRequest({
    requestText: "Aggiorna titolo piano",
    approvedStepIds: ["upd-plan-1"],
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "upd-plan-1",
        toolId: "planning_engine",
        operation: "UPDATE",
        input: {
          planId: initialPlan.id,
          title: "Titolo Aggiornato Immediatamente",
          dailyMinutesLimit: 45,
        },
      },
    ],
    onOperationalDataChanged: syncOperationalStateFromRepository,
  });

  assert.equal(completedUpdate.run?.status, "completed");
  assert.equal(completedUpdate.notifiedOperationalChange, true);
  assert.equal(syncCalls, 1);
  assert.equal(mainAppState.plans[0].title, "Titolo Aggiornato Immediatamente");
  assert.equal(mainAppState.plans[0].dailyMinutesLimit, 45);
});

test("C3-C2b-L.4: Un DELETE riuscito tramite OrchestrationDashboard aggiorna subito lo stato principale di App", async () => {
  const mockIdb = createMockIdbFactory();
  const { dataRepository } = createHarness({
    dbName: "c3c2bl_test_4_delete_sync",
    idbFactory: mockIdb.factory,
  });
  await dataRepository.ensureBootRecoveryVerifiedAsync();

  const planToDelete = createPlan({
    declaredGoal: "Piano da eliminare",
    horizon: "weekly",
    consentEnabled: true,
  });
  const planToKeep = createPlan({
    declaredGoal: "Piano da mantenere",
    horizon: "daily",
    consentEnabled: true,
  });
  dataRepository.savePlans([planToDelete, planToKeep]);

  const dashboardRegistry = createOrchestrationDashboardRegistry(dataRepository);
  let mainAppState = dataRepository.loadSnapshot();
  let syncCalls = 0;
  const syncOperationalStateFromRepository = () => {
    syncCalls += 1;
    mainAppState = dataRepository.loadSnapshot();
  };

  const deletedOutcome = await executeOrchestrationDashboardRequest({
    requestText: "Elimina piano selezionato",
    approvedStepIds: ["del-plan-1"],
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "del-plan-1",
        toolId: "planning_engine",
        operation: "DELETE",
        input: { planId: planToDelete.id },
      },
    ],
    onOperationalDataChanged: syncOperationalStateFromRepository,
  });

  assert.equal(deletedOutcome.run?.status, "completed");
  assert.equal(deletedOutcome.notifiedOperationalChange, true);
  assert.equal(syncCalls, 1);
  assert.equal(mainAppState.plans.length, 1);
  assert.equal(mainAppState.plans[0].id, planToKeep.id);
});

test("C3-C2b-L.5: Operazioni READ e ANALYZE generano zero notifiche di modifica", async () => {
  const mockIdb = createMockIdbFactory();
  const dbName = "c3c2bl_test_5_read_no_notify";
  mockIdb.stores.set(
    dbName,
    new Map([
      [
        ALLOWED_OPERATIONAL_IDB_KEY,
        makeEnvelopeString({ revision: 2, planTitle: "Piano Esistente IDB" }),
      ],
    ])
  );
  const { dataRepository } = createHarness({
    dbName,
    idbFactory: mockIdb.factory,
  });
  const dashboardRegistry = createOrchestrationDashboardRegistry(dataRepository);

  let syncCalls = 0;
  const notify = () => {
    syncCalls += 1;
  };

  // Anche se il primo READ esegue boot recovery su IDB, non è una mutazione di tool -> 0 notifiche di modifica tool
  const planRead = await executeOrchestrationDashboardRequest({
    requestText: "Mostrami i miei piani",
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    onOperationalDataChanged: notify,
  });
  assert.equal(planRead.run?.status, "completed");
  assert.equal(planRead.notifiedOperationalChange, false);

  const growthRead = await executeOrchestrationDashboardRequest({
    requestText: "Visualizza i miei obiettivi di crescita",
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    onOperationalDataChanged: notify,
  });
  assert.equal(growthRead.run?.status, "completed");
  assert.equal(growthRead.notifiedOperationalChange, false);

  const missionRead = await executeOrchestrationDashboardRequest({
    requestText: "Mostra le mie missioni",
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    onOperationalDataChanged: notify,
  });
  assert.equal(missionRead.run?.status, "completed");
  assert.equal(missionRead.notifiedOperationalChange, false);

  const reasoningRead = await executeOrchestrationDashboardRequest({
    requestText: "Analizza la mia situazione attuale",
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    onOperationalDataChanged: notify,
  });
  assert.equal(reasoningRead.run?.status, "completed");
  assert.equal(reasoningRead.notifiedOperationalChange, false);

  assert.equal(syncCalls, 0);
});

test("C3-C2b-L.6: Operazioni fallite o bloccate non generano alcuna notifica", async () => {
  const mockIdb = createMockIdbFactory();
  const { dataRepository, backingMap } = createHarness({
    dbName: "c3c2bl_test_6_failed_blocked",
    idbFactory: mockIdb.factory,
  });
  await dataRepository.ensureBootRecoveryVerifiedAsync();

  const dashboardRegistry = createOrchestrationDashboardRegistry(dataRepository);
  let syncCalls = 0;
  const notify = () => {
    syncCalls += 1;
  };

  // 1) Crisis blocked
  const crisisOutcome = await executeOrchestrationDashboardRequest({
    requestText: "Crea un piano settimanale",
    consent: false,
    crisisBlocked: true,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    onOperationalDataChanged: notify,
  });
  assert.equal(crisisOutcome.skipped, true);
  assert.equal(crisisOutcome.notifiedOperationalChange, false);

  // 2) Target mancante su UPDATE/DELETE
  const missingPlanOutcome = await executeOrchestrationDashboardRequest({
    requestText: "Aggiorna piano inesistente",
    approvedStepIds: ["missing-upd"],
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "missing-upd",
        toolId: "planning_engine",
        operation: "UPDATE",
        input: { planId: "non-esiste", title: "Nuovo" },
      },
    ],
    onOperationalDataChanged: notify,
  });
  assert.equal(missingPlanOutcome.run?.status, "failed");
  assert.equal(missingPlanOutcome.notifiedOperationalChange, false);

  // 3) Memory Engine bloccato per consenso OFF
  const blockedMemory = await executeOrchestrationDashboardRequest({
    requestText: "Leggi memoria personale",
    consent: false,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "mem-blocked",
        toolId: "memory_engine",
        operation: "READ",
        input: {},
      },
    ],
    onOperationalDataChanged: notify,
  });
  assert.equal(blockedMemory.run?.status, "failed");
  assert.equal(blockedMemory.notifiedOperationalChange, false);

  // 4) Fallimento silenzioso di scrittura (QuotaExceededError su setItem nonostante il tool ritorni summary positivo)
  const quotaStorage: MinimalWebStorage = {
    get length() {
      return backingMap.size;
    },
    key: (idx) => Array.from(backingMap.keys())[idx] ?? null,
    getItem: (key) => backingMap.get(key) ?? null,
    setItem: (key, value) => {
      if (key === OPERATIONAL_STORAGE_KEY || key === OPERATIONAL_BACKUP_KEY) {
        throw makeDomLikeError("QuotaExceededError", "Quota piena", 22);
      }
      backingMap.set(key, value);
    },
    removeItem: (key) => {
      backingMap.delete(key);
    },
  };
  const quotaRepo = new DataRepository(quotaStorage, { disableIndexedDb: true });
  await quotaRepo.ensureBootRecoveryVerifiedAsync();
  const quotaRegistry = createOrchestrationDashboardRegistry(quotaRepo);

  const quotaOutcome = await executeOrchestrationDashboardRequest({
    requestText: "Crea piano su quota piena",
    approvedStepIds: ["quota-create"],
    consent: false,
    crisisBlocked: false,
    registry: quotaRegistry,
    dataRepository: quotaRepo,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "quota-create",
        toolId: "planning_engine",
        operation: "CREATE",
        input: { declaredGoal: "Piano destinato a fallire in scrittura", horizon: "weekly" },
      },
    ],
    onOperationalDataChanged: notify,
  });
  assert.equal(quotaRepo.getLastWriteResult()?.ok, false);
  assert.equal(quotaOutcome.snapshotChanged, false);
  assert.equal(quotaOutcome.notifiedOperationalChange, false);
  assert.equal(syncCalls, 0);
});

test("C3-C2b-L.7: Operazioni annullate o post-unmount non generano notifiche tardive né aggiornamenti UI", async () => {
  const delayedIdb = createMockIdbFactory({ openDelayMs: 30 });
  const { dataRepository } = createHarness({
    dbName: "c3c2bl_test_7_cancelled_unmounted",
    idbFactory: delayedIdb.factory,
  });
  const dashboardRegistry = createOrchestrationDashboardRegistry(dataRepository);

  let syncCalls = 0;
  let applyRunCalls = 0;

  // Caso A: Abort prima che l'operazione completi
  const abortController = new AbortController();
  const cancelledPromise = executeOrchestrationDashboardRequest({
    requestText: "Crea un piano settimanale durante abort",
    approvedStepIds: ["abort-create"],
    consent: false,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: abortController.signal,
    explicitSteps: [
      {
        id: "abort-create",
        toolId: "planning_engine",
        operation: "CREATE",
        input: { declaredGoal: "Piano da annullare", horizon: "weekly" },
      },
    ],
    onApplyRunResult: () => {
      applyRunCalls += 1;
    },
    onOperationalDataChanged: () => {
      syncCalls += 1;
    },
  });
  abortController.abort();
  const cancelledOutcome = await cancelledPromise;

  assert.equal(cancelledOutcome.run?.status, "cancelled");
  assert.equal(cancelledOutcome.notifiedOperationalChange, false);
  assert.equal(syncCalls, 0);
  assert.equal(applyRunCalls, 1);

  // Caso B: Unmount mentre una richiesta è in volo (nessuna notifica né callback UI dopo unmount)
  let mounted = true;
  let postUnmountCallbacks = 0;
  const controllerUnmount = new AbortController();
  const unmountPromise = executeOrchestrationDashboardRequest({
    requestText: "Crea piano pre-unmount",
    approvedStepIds: ["unmount-create"],
    consent: false,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: controllerUnmount.signal,
    isMounted: () => mounted,
    explicitSteps: [
      {
        id: "unmount-create",
        toolId: "planning_engine",
        operation: "CREATE",
        input: { declaredGoal: "Piano durante unmount", horizon: "weekly" },
      },
    ],
    onApplyRunResult: () => {
      postUnmountCallbacks += 1;
    },
    onOperationalDataChanged: () => {
      postUnmountCallbacks += 1;
    },
  });
  mounted = false;
  controllerUnmount.abort();
  const unmountOutcome = await unmountPromise;

  assert.equal(unmountOutcome.notifiedOperationalChange, false);
  assert.equal(postUnmountCallbacks, 0);
});

test("C3-C2b-L.8: Operazioni concorrenti multiple mantengono stato consistente senza notifiche stantie", async () => {
  // Parte A: Superseding concorrente in stile Dashboard (Richiesta 2 sostituisce Richiesta 1 abortendola)
  const slowIdb = createMockIdbFactory({ openDelayMs: 25 });
  const harnessA = createHarness({
    dbName: "c3c2bl_test_8_superseding",
    idbFactory: slowIdb.factory,
  });
  await harnessA.dataRepository.ensureBootRecoveryVerifiedAsync();
  const registryA = createOrchestrationDashboardRegistry(harnessA.dataRepository);

  // Strumento asincrono lento per simulare una mutazione sostituita prima che scriva
  let releaseDelayedStep!: () => void;
  const delayedStepStarted = new Promise<void>((resolve) => {
    registryA.register({
      id: "slow_probe_engine",
      name: "Slow Probe",
      description: "Attende prima dello step successivo",
      category: "reasoning",
      riskLevel: "BASSO",
      requiredPermissions: ["internal_read"],
      supportedOperations: ["ANALYZE"],
      readOnly: true,
      modifiesData: false,
      requiresConsent: false,
      requiresConfirmation: false,
      timeoutMs: 2000,
      maxRetries: 0,
      implemented: true,
      validateInput: () => ({ valid: true }),
      execute: async () => {
        resolve();
        await new Promise<void>((done) => {
          releaseDelayedStep = done;
        });
        return { verified: true, data: { ok: true }, summary: "Completato" };
      },
    });
  });

  let currentSeq = 0;
  const appliedIds: string[] = [];
  let mainPlansA = harnessA.dataRepository.getPlans();
  let syncCallsA = 0;

  const ctrl1 = new AbortController();
  const token1 = ++currentSeq;
  const req1 = executeOrchestrationDashboardRequest({
    requestText: "Primo piano annullato da richiesta concorrente",
    approvedStepIds: ["conc-1-mut"],
    consent: false,
    crisisBlocked: false,
    registry: registryA,
    dataRepository: harnessA.dataRepository,
    signal: ctrl1.signal,
    isCurrentExecution: () => currentSeq === token1,
    explicitSteps: [
      {
        id: "conc-1-wait",
        toolId: "slow_probe_engine",
        operation: "ANALYZE",
        input: {},
      },
      {
        id: "conc-1-mut",
        toolId: "planning_engine",
        operation: "CREATE",
        input: { declaredGoal: "Piano Superseded", horizon: "weekly" },
        dependsOn: ["conc-1-wait"],
      },
    ],
    onApplyRunResult: (run, isCurrent) => {
      if (isCurrent) appliedIds.push(run.id);
    },
    onOperationalDataChanged: () => {
      syncCallsA += 1;
      mainPlansA = harnessA.dataRepository.getPlans();
    },
  });

  await delayedStepStarted;

  // La seconda richiesta abortisce la prima mentre è ancora in corso e procede subito
  ctrl1.abort();
  releaseDelayedStep();

  const ctrl2 = new AbortController();
  const token2 = ++currentSeq;
  const req2 = executeOrchestrationDashboardRequest({
    requestText: "Secondo piano vincente",
    approvedStepIds: ["conc-2"],
    consent: false,
    crisisBlocked: false,
    registry: registryA,
    dataRepository: harnessA.dataRepository,
    signal: ctrl2.signal,
    isCurrentExecution: () => currentSeq === token2,
    explicitSteps: [
      {
        id: "conc-2",
        toolId: "planning_engine",
        operation: "CREATE",
        input: { declaredGoal: "Piano Finale Coerente", horizon: "weekly" },
      },
    ],
    onApplyRunResult: (run, isCurrent) => {
      if (isCurrent) appliedIds.push(run.id);
    },
    onOperationalDataChanged: () => {
      syncCallsA += 1;
      mainPlansA = harnessA.dataRepository.getPlans();
    },
  });

  const [out1, out2] = await Promise.all([req1, req2]);
  assert.equal(out1.run?.status, "cancelled");
  assert.equal(out1.notifiedOperationalChange, false);
  assert.equal(out2.notifiedOperationalChange, true);
  assert.equal(syncCallsA, 1);
  assert.equal(appliedIds.length, 1);
  assert.equal(appliedIds[0], out2.run?.id);
  assert.equal(mainPlansA.length, 1);
  assert.match(mainPlansA[0].title, /Finale Coerente/i);

  // Parte B: Due mutazioni sovrapposte non abortite che terminano in ordine arbitrario convergono allo stesso snapshot autorevole
  const mockIdbB = createMockIdbFactory({ txDelayMs: () => 10 });
  const harnessB = createHarness({
    dbName: "c3c2bl_test_8_overlapping",
    idbFactory: mockIdbB.factory,
  });
  await harnessB.dataRepository.ensureBootRecoveryVerifiedAsync();
  const registryB = createOrchestrationDashboardRegistry(harnessB.dataRepository);

  let mainSnapshotB = harnessB.dataRepository.loadSnapshot();
  let syncCallsB = 0;
  const syncB = () => {
    syncCallsB += 1;
    mainSnapshotB = harnessB.dataRepository.loadSnapshot();
  };

  const [overlapA, overlapB] = await Promise.all([
    executeOrchestrationDashboardRequest({
      requestText: "Piano Concorrente A",
      approvedStepIds: ["ov-a"],
      consent: false,
      crisisBlocked: false,
      registry: registryB,
      dataRepository: harnessB.dataRepository,
      signal: new AbortController().signal,
      explicitSteps: [
        {
          id: "ov-a",
          toolId: "planning_engine",
          operation: "CREATE",
          input: { declaredGoal: "Obiettivo Concorrente Alpha", horizon: "weekly" },
        },
      ],
      onOperationalDataChanged: syncB,
    }),
    executeOrchestrationDashboardRequest({
      requestText: "Piano Concorrente B",
      approvedStepIds: ["ov-b"],
      consent: false,
      crisisBlocked: false,
      registry: registryB,
      dataRepository: harnessB.dataRepository,
      signal: new AbortController().signal,
      explicitSteps: [
        {
          id: "ov-b",
          toolId: "planning_engine",
          operation: "CREATE",
          input: { declaredGoal: "Obiettivo Concorrente Beta", horizon: "daily" },
        },
      ],
      onOperationalDataChanged: syncB,
    }),
  ]);

  assert.equal(overlapA.notifiedOperationalChange, true);
  assert.equal(overlapB.notifiedOperationalChange, true);
  assert.equal(syncCallsB, 2);
  assert.equal(
    buildOperationalSnapshotFingerprint(mainSnapshotB),
    buildOperationalSnapshotFingerprint(harnessB.dataRepository.loadSnapshot())
  );
  assert.equal(mainSnapshotB.plans.length, 2);
});

test("C3-C2b-L.9: Boot Protection Gate continua a bloccare accessi non verificati e tombstone", async () => {
  // Caso 1: IndexedDB fallisce in apertura -> Boot Protection Gate in protection_unavailable -> tool fail-closed e 0 notifiche
  const failingIdb = createMockIdbFactory({
    asyncOpenError: makeDomLikeError("SecurityError", "IndexedDB non accessibile"),
  });
  const { dataRepository: blockedRepo } = createHarness({
    dbName: "c3c2bl_test_9_gate_unavailable",
    idbFactory: failingIdb.factory,
  });
  const blockedRegistry = createOrchestrationDashboardRegistry(blockedRepo);

  let syncCalls = 0;
  const blockedOutcome = await executeOrchestrationDashboardRequest({
    requestText: "Crea piano nonostante gate bloccato",
    approvedStepIds: ["blocked-gate-1"],
    consent: false,
    crisisBlocked: false,
    registry: blockedRegistry,
    dataRepository: blockedRepo,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "blocked-gate-1",
        toolId: "planning_engine",
        operation: "CREATE",
        input: { declaredGoal: "Piano vietato", horizon: "weekly" },
      },
    ],
    onOperationalDataChanged: () => {
      syncCalls += 1;
    },
  });

  assert.equal(blockedOutcome.run?.status, "failed");
  assert.equal(blockedOutcome.run?.steps[0]?.result?.verified, false);
  assert.equal(blockedOutcome.notifiedOperationalChange, false);
  assert.equal(syncCalls, 0);
  assert.equal(
    blockedRepo.getBootProtectionGateReport().status,
    "protection_unavailable"
  );

  // Caso 2: Tombstone presente in IndexedDB + dato legacy locale -> READ dalla Dashboard non resuscita i dati legacy
  const tombstoneIdb = createMockIdbFactory();
  const dbTombName = "c3c2bl_test_9_gate_tombstone";
  tombstoneIdb.stores.set(
    dbTombName,
    new Map([[ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY, makeTombstoneString({ deletedRevision: 4 })]])
  );
  const legacyPlan = createPlan({
    declaredGoal: "Piano Legacy Da Bloccare",
    horizon: "weekly",
    consentEnabled: false,
  });
  const { dataRepository: tombRepo } = createHarness({
    dbName: dbTombName,
    idbFactory: tombstoneIdb.factory,
    initialLocal: {
      [PLANS_STORAGE_KEY]: JSON.stringify([legacyPlan]),
    },
  });
  const tombRegistry = createOrchestrationDashboardRegistry(tombRepo);

  assert.equal(tombRepo.getBootProtectionGateReport().status, "protection_unknown");
  assert.deepEqual(tombRepo.getPlans(), []);

  const readUnderTombstone = await executeOrchestrationDashboardRequest({
    requestText: "Mostra i miei piani",
    consent: false,
    crisisBlocked: false,
    registry: tombRegistry,
    dataRepository: tombRepo,
    signal: new AbortController().signal,
    onOperationalDataChanged: () => {
      syncCalls += 1;
    },
  });
  assert.equal(readUnderTombstone.run?.status, "completed");
  assert.equal(readUnderTombstone.notifiedOperationalChange, false);
  assert.deepEqual(
    (readUnderTombstone.run?.steps[0]?.result?.data as { plans: unknown[] })?.plans,
    []
  );
  assert.equal(
    tombRepo.getBootProtectionGateReport().status,
    "blocked_by_tombstone"
  );
  assert.equal(hasCompletedVerifiedMutatingStep(readUnderTombstone.run!, tombRegistry), false);
});

test("C3-C2b-L.10: I dati della Memoria AI restano completamente invariati dopo cicli CREATE/UPDATE/DELETE/READ su repository condiviso", async () => {
  const mockIdb = createMockIdbFactory();
  const initialMemoryData: Record<string, string> = {
    [MEMORY_STORAGE_KEYS.consent]: JSON.stringify({
      enabled: true,
      updatedAt: "2026-12-03T09:00:00.000Z",
    }),
    [MEMORY_STORAGE_KEYS.shortTerm]: JSON.stringify({
      messages: [{ role: "user", text: "Ricordo protetto C3-C2b-L", time: "09:01" }],
      updatedAt: "2026-12-03T09:01:00.000Z",
    }),
    [MEMORY_STORAGE_KEYS.longTerm]: JSON.stringify({
      goalsAndStrategies: ["Proteggere memoria personale"],
      recurringTopics: ["chiarezza"],
      preferences: ["mattina"],
      completedMilestones: ["milestone-1"],
      emotionalPatterns: ["stabile"],
      updatedAt: "2026-12-03T09:02:00.000Z",
    }),
    [MEMORY_STORAGE_KEYS.checkIns]: JSON.stringify([
      { date: "2026-12-03T09:03:00.000Z", stress: 2, mood: "Bene" },
    ]),
    [MEMORY_STORAGE_KEYS.emotionalTrends]: JSON.stringify([
      {
        id: "emo-l-1",
        date: "2026-12-03T09:04:00.000Z",
        primaryEmotion: "Serenità",
        secondaryEmotions: [],
        intensity: 2,
        confidence: 0.95,
        uncertain: false,
        stressSignals: [],
        source: "checkin",
      },
    ]),
    [MEMORY_STORAGE_KEYS.legacyCheckIns]: JSON.stringify([{ stress: 2, mood: "Bene" }]),
    [ASSOCIATIVE_GRAPH_STORAGE_KEYS.aiMemory]: JSON.stringify({ nodes: [], edges: [] }),
    [LEARNING_CONSENT_STORAGE_KEY]: JSON.stringify({
      learningConsent: true,
      updatedAt: "2026-12-03T09:05:00.000Z",
    }),
    [KNOWLEDGE_EVOLUTION_STORAGE_KEY]: JSON.stringify({ version: 1, entries: [] }),
  };

  const { dataRepository, backingMap, storage } = createHarness({
    dbName: "c3c2bl_test_10_ai_memory_intact",
    idbFactory: mockIdb.factory,
    initialLocal: initialMemoryData,
  });
  await dataRepository.ensureBootRecoveryVerifiedAsync();

  const memoryKeys = Object.keys(initialMemoryData);
  const beforeValues = new Map(memoryKeys.map((k) => [k, backingMap.get(k)]));
  const dashboardRegistry = createOrchestrationDashboardRegistry(dataRepository);
  let syncedSnapshot = dataRepository.loadSnapshot();
  const sync = () => {
    syncedSnapshot = dataRepository.loadSnapshot();
  };

  // 1) CREATE via Dashboard
  const createRes = await executeOrchestrationDashboardRequest({
    requestText: "Crea piano con memoria attiva",
    approvedStepIds: ["mem-safe-create"],
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "mem-safe-create",
        toolId: "planning_engine",
        operation: "CREATE",
        input: { declaredGoal: "Piano Operativo Isolato L10", horizon: "weekly" },
      },
    ],
    storage,
    onOperationalDataChanged: sync,
  });
  assert.equal(createRes.notifiedOperationalChange, true);
  const createdId = syncedSnapshot.plans[0].id;

  // 2) UPDATE via Dashboard
  const updateRes = await executeOrchestrationDashboardRequest({
    requestText: "Aggiorna piano",
    approvedStepIds: ["mem-safe-update"],
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "mem-safe-update",
        toolId: "planning_engine",
        operation: "UPDATE",
        input: { planId: createdId, title: "Piano Operativo Isolato L10 V2" },
      },
    ],
    storage,
    onOperationalDataChanged: sync,
  });
  assert.equal(updateRes.notifiedOperationalChange, true);
  assert.equal(syncedSnapshot.plans[0].title, "Piano Operativo Isolato L10 V2");

  // 3) READ Memory + Planning via Dashboard
  const readRes = await executeOrchestrationDashboardRequest({
    requestText: "Leggi riepilogo memoria",
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "mem-safe-read",
        toolId: "memory_engine",
        operation: "READ",
        input: {},
      },
    ],
    storage,
    onOperationalDataChanged: sync,
  });
  assert.equal(readRes.run?.status, "completed");
  assert.equal(readRes.notifiedOperationalChange, false);

  // 4) DELETE via Dashboard
  const deleteRes = await executeOrchestrationDashboardRequest({
    requestText: "Elimina piano",
    approvedStepIds: ["mem-safe-delete"],
    consent: true,
    crisisBlocked: false,
    registry: dashboardRegistry,
    dataRepository,
    signal: new AbortController().signal,
    explicitSteps: [
      {
        id: "mem-safe-delete",
        toolId: "planning_engine",
        operation: "DELETE",
        input: { planId: createdId },
      },
    ],
    storage,
    onOperationalDataChanged: sync,
  });
  assert.equal(deleteRes.notifiedOperationalChange, true);
  assert.equal(syncedSnapshot.plans.length, 0);

  // Verifica integrità byte-for-byte di tutte le 9 chiavi della Memoria AI
  for (const key of memoryKeys) {
    assert.equal(
      backingMap.get(key),
      beforeValues.get(key),
      `Chiave Memoria AI alterata: ${key}`
    );
  }
});
