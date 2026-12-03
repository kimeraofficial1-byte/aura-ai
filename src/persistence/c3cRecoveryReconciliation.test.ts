import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { MEMORY_STORAGE_KEYS } from "../memory/storage";
import { createPlan, PLANS_STORAGE_KEY } from "../planning/planningEngine";
import {
  DataExportManager,
  DataImportManager,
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
  MemoryStorageAdapter,
  type MinimalWebStorage,
} from "./storageAdapters";
import {
  CURRENT_SCHEMA_VERSION,
  type BootProtectionGateStatus,
  type IndexedDbMirrorPort,
  type StorageAdapter,
} from "./types";

function makeDomLikeError(name: string, message = `${name} occurred`, code?: number): Error {
  const err = new Error(message) as Error & { code?: number };
  err.name = name;
  if (code !== undefined) err.code = code;
  return err;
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
  schemaVersion?: number;
  payloadSchemaVersion?: number;
  status?: string;
  domain?: string;
  planTitle?: string;
  extraPayloadFields?: Record<string, unknown>;
  extraRootFields?: Record<string, unknown>;
}): string {
  const updatedAt = params.updatedAt ?? "2026-12-02T10:00:00.000Z";
  const schemaVersion = params.schemaVersion ?? CURRENT_SCHEMA_VERSION;
  const payloadSchemaVersion = params.payloadSchemaVersion ?? schemaVersion;
  return JSON.stringify({
    id: ALLOWED_OPERATIONAL_IDB_KEY,
    schemaVersion,
    createdAt: updatedAt,
    updatedAt,
    revision: params.revision,
    source: "user",
    status: params.status ?? "active",
    domain: params.domain ?? "operational",
    ...(params.extraRootFields ?? {}),
    payload: {
      schemaVersion: payloadSchemaVersion,
      updatedAt,
      revision: params.revision,
      legacyMigrationCompleted: true,
      plans: [
        {
          id: `plan-rev-${params.revision}`,
          title: params.planTitle ?? `Piano Rev ${params.revision}`,
          declaredGoal: params.planTitle ?? `Piano Rev ${params.revision}`,
          tasks: [],
        },
      ],
      missions: [],
      growthGoals: [],
      preferences: {},
      ...(params.extraPayloadFields ?? {}),
    },
  });
}

function makeTombstoneString(params: {
  deletedRevision: number;
  deletedAt?: string;
  schemaVersion?: number;
}): string {
  return JSON.stringify({
    id: ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
    recordType: "operational_tombstone",
    schemaVersion: params.schemaVersion ?? CURRENT_SCHEMA_VERSION,
    domain: "operational",
    status: "archived",
    deletedAt: params.deletedAt ?? "2026-12-02T10:05:00.000Z",
    deletedRevision: params.deletedRevision,
    source: "user",
    scope: "operational_only",
    reason: "user_delete",
  });
}

interface MockIdbFactoryOptions {
  openDelayMs?: (openIndex: number) => number;
  txDelayMs?: (txIndex: number, op: "get" | "put" | "delete", key: string) => number;
  syncOpenError?: Error | ((openIndex: number) => Error | null);
  asyncOpenError?: Error | ((openIndex: number) => Error | null);
  txError?: Error | ((txIndex: number, op: "get" | "put" | "delete", key: string) => Error | null);
  onOp?: (event: { txIndex: number; op: "get" | "put" | "delete"; key: string }) => void;
}

function createMockIdbFactory(options: MockIdbFactoryOptions = {}) {
  const stores = new Map<string, Map<string, unknown>>();
  const touchedKeys: Array<{ op: "get" | "put" | "delete"; key: string }> = [];
  let openCounter = 0;
  let txCounter = 0;
  let activeConnections = 0;

  const factory = {
    open(name: string, _version?: number): IDBOpenDBRequest {
      openCounter += 1;
      const myOpenIndex = openCounter;

      const syncErr =
        typeof options.syncOpenError === "function"
          ? options.syncOpenError(myOpenIndex)
          : options.syncOpenError ?? null;
      if (syncErr) {
        throw syncErr;
      }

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

      let closed = false;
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
        close: () => {
          if (!closed) {
            closed = true;
            activeConnections = Math.max(0, activeConnections - 1);
          }
        },
        transaction: (_storeName: string, mode: IDBTransactionMode) => {
          txCounter += 1;
          const myTxIndex = txCounter;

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
            touchedKeys.push({ op, key });
            options.onOp?.({ txIndex: myTxIndex, op, key });

            const opReq: Record<string, unknown> = {
              result: undefined,
              error: null,
              onsuccess: null,
              onerror: null,
            };

            const delay = options.txDelayMs ? options.txDelayMs(myTxIndex, op, key) : 1;
            setTimeout(() => {
              const err =
                typeof options.txError === "function"
                  ? options.txError(myTxIndex, op, key)
                  : options.txError ?? null;
              if (err) {
                txObj.error = err;
                opReq.error = err;
                const onReqErr = opReq.onerror as (() => void) | null;
                if (onReqErr) {
                  onReqErr();
                } else {
                  const onTxErr = txObj.onerror as (() => void) | null;
                  onTxErr?.();
                }
                return;
              }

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

      const openDelay = options.openDelayMs ? options.openDelayMs(myOpenIndex) : 1;
      setTimeout(() => {
        const asyncErr =
          typeof options.asyncOpenError === "function"
            ? options.asyncOpenError(myOpenIndex)
            : options.asyncOpenError ?? null;
        if (asyncErr) {
          req.error = asyncErr;
          (req.onerror as (() => void) | null)?.();
          return;
        }
        activeConnections += 1;
        req.result = dbObj;
        if (!objectStoreNames.has("kv_store")) {
          (req.onupgradeneeded as (() => void) | null)?.();
        }
        (req.onsuccess as (() => void) | null)?.();
      }, openDelay);

      return req as unknown as IDBOpenDBRequest;
    },
  };

  return {
    factory: factory as unknown as IDBFactory,
    stores,
    touchedKeys,
    getOpenCount: () => openCounter,
    getActiveConnections: () => activeConnections,
  };
}

test("C3-C2b.1. Recovery da IndexedDB quando localStorage è assente", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_1";
  const mirrorEnv = makeEnvelopeString({ revision: 3, planTitle: "Piano Recuperato IDB" });
  mock.stores.set(dbName, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, mirrorEnv]]));

  const { storage, backingMap } = createMemoryWebStorage();
  const mirror = new IndexedDbMirror({ dbName, idbFactory: mock.factory });
  const repo = new DataRepository(storage, { idbMirror: mirror });

  const recovery = await repo.recoverFromMirrorAsync();
  assert.equal(recovery.ok, true);
  assert.equal(recovery.applied, true);
  assert.equal(recovery.status, "recovered_from_mirror");
  assert.equal(recovery.sourceWinner, "mirror");
  assert.equal(recovery.recordKind, "active_snapshot");
  assert.equal(recovery.snapshot?.revision, 3);
  assert.equal(recovery.snapshot?.plans[0]?.title, "Piano Recuperato IDB");
  assert.ok(backingMap.has(OPERATIONAL_STORAGE_KEY));
  assert.equal(repo.getPlans()[0]?.title, "Piano Recuperato IDB");
  assert.equal(mock.getActiveConnections(), 0);
});

test("C3-C2b.2. localStorage valido prevale su mirror assente (Regola A)", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_2";
  const localEnv = makeEnvelopeString({
    revision: 2,
    updatedAt: "2026-12-02T11:00:00.000Z",
    planTitle: "Piano Locale Valido",
  });
  const { storage } = createMemoryWebStorage({
    [OPERATIONAL_STORAGE_KEY]: localEnv,
  });

  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  const recovery = await repo.recoverFromMirrorAsync();
  assert.equal(recovery.ok, true);
  assert.equal(recovery.applied, false);
  assert.equal(recovery.status, "kept_local");
  assert.equal(recovery.sourceWinner, "local");
  assert.equal(recovery.snapshot?.plans[0]?.title, "Piano Locale Valido");

  // Verifica anche already_in_sync quando entrambe le copie sono uguali
  mock.stores.set(dbName, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, localEnv]]));
  const inSyncRecovery = await repo.recoverFromMirrorAsync();
  assert.equal(inSyncRecovery.ok, true);
  assert.equal(inSyncRecovery.applied, false);
  assert.equal(inSyncRecovery.status, "already_in_sync");
  assert.equal(inSyncRecovery.sourceWinner, "local");
});

test("C3-C2b.3. localStorage corrotto + mirror valido ripristina da mirror o backup più recente (Regola C)", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_3";
  const mirrorEnv = makeEnvelopeString({
    revision: 4,
    updatedAt: "2026-12-02T11:20:00.000Z",
    planTitle: "Mirror Rev 4",
  });
  const staleBackupEnv = makeEnvelopeString({
    revision: 2,
    updatedAt: "2026-12-02T10:00:00.000Z",
    planTitle: "Backup Rev 2",
  });
  mock.stores.set(dbName, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, mirrorEnv]]));

  const { storage } = createMemoryWebStorage({
    [OPERATIONAL_STORAGE_KEY]: "{corrupted-json",
    [OPERATIONAL_BACKUP_KEY]: staleBackupEnv,
  });

  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  const recovery = await repo.recoverFromMirrorAsync();
  assert.equal(recovery.ok, true);
  assert.equal(recovery.applied, true);
  assert.equal(recovery.status, "recovered_from_mirror");
  assert.equal(recovery.sourceWinner, "mirror");
  assert.equal(repo.getPlans()[0]?.title, "Mirror Rev 4");

  // Caso inverso: backup locale più recente del mirror
  const newerBackupEnv = makeEnvelopeString({
    revision: 6,
    updatedAt: "2026-12-02T12:00:00.000Z",
    planTitle: "Backup Rev 6",
  });
  const { storage: storage2 } = createMemoryWebStorage({
    [OPERATIONAL_STORAGE_KEY]: "not-valid-json",
    [OPERATIONAL_BACKUP_KEY]: newerBackupEnv,
  });
  const repo2 = new DataRepository(storage2, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });
  const backupRecovery = await repo2.recoverFromMirrorAsync();
  assert.equal(backupRecovery.ok, true);
  assert.equal(backupRecovery.applied, true);
  assert.equal(backupRecovery.status, "recovered_from_backup");
  assert.equal(backupRecovery.sourceWinner, "backup");
  assert.equal(repo2.getPlans()[0]?.title, "Backup Rev 6");
});

test("C3-C2b.4. Mirror corrotto o status='corrupted' viene rifiutato senza sovrascrivere localStorage valido (Regola D)", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_4";
  const localEnv = makeEnvelopeString({ revision: 3, planTitle: "Locale Integro" });

  // 4a. JSON non valido in IDB
  mock.stores.set(dbName, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, "{broken-idb-json"]]));
  const { storage } = createMemoryWebStorage({ [OPERATIONAL_STORAGE_KEY]: localEnv });
  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  const r1 = await repo.recoverFromMirrorAsync();
  assert.equal(r1.ok, false);
  assert.equal(r1.applied, false);
  assert.equal(r1.status, "validation_error");
  assert.equal(r1.sourceWinner, "local");
  assert.equal(repo.getPlans()[0]?.title, "Locale Integro");

  // 4b. Envelope con status: 'corrupted' in IDB
  mock.stores.set(
    dbName,
    new Map([[ALLOWED_OPERATIONAL_IDB_KEY, makeEnvelopeString({ revision: 9, status: "corrupted" })]])
  );
  const r2 = await repo.recoverFromMirrorAsync();
  assert.equal(r2.ok, false);
  assert.equal(r2.applied, false);
  assert.equal(r2.status, "validation_error");
  assert.equal(r2.validationErrorCode, "REJECTED_STATUS");
  assert.equal(repo.getPlans()[0]?.title, "Locale Integro");
});

test("C3-C2b.5. Schema futuro in IndexedDB rifiutato con UNSUPPORTED_FUTURE_SCHEMA", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_5";
  const futureEnv = makeEnvelopeString({
    revision: 10,
    schemaVersion: CURRENT_SCHEMA_VERSION + 3,
    planTitle: "Piano Futuro",
  });
  mock.stores.set(dbName, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, futureEnv]]));

  const { storage, backingMap } = createMemoryWebStorage();
  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  const recovery = await repo.recoverFromMirrorAsync();
  assert.equal(recovery.ok, false);
  assert.equal(recovery.applied, false);
  assert.equal(recovery.status, "validation_error");
  assert.equal(recovery.validationErrorCode, "UNSUPPORTED_FUTURE_SCHEMA");
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
  assert.deepEqual(repo.getPlans(), []);
});

test("C3-C2b.6. Entrambe le copie assenti restituisce stato vuoto pulito senza dati sintetici (Regola E)", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_6";
  const { storage, backingMap } = createMemoryWebStorage();
  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  const recovery = await repo.recoverFromMirrorAsync();
  assert.equal(recovery.ok, true);
  assert.equal(recovery.applied, false);
  assert.equal(recovery.status, "no_action_needed");
  assert.equal(recovery.sourceWinner, "none");
  assert.deepEqual(recovery.snapshot?.plans, []);
  assert.deepEqual(recovery.snapshot?.missions, []);
  assert.deepEqual(recovery.snapshot?.growthGoals, []);
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
});

test("C3-C2b.7. Entrambe le copie corrotte restituisce stato vuoto sicuro e zero crash (Regola F)", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_7";
  mock.stores.set(
    dbName,
    new Map([
      [
        ALLOWED_OPERATIONAL_IDB_KEY,
        JSON.stringify({ id: ALLOWED_OPERATIONAL_IDB_KEY, domain: "operational", status: "corrupted" }),
      ],
    ])
  );

  const { storage } = createMemoryWebStorage({
    [OPERATIONAL_STORAGE_KEY]: "<<<corrupted-local>>>",
    [OPERATIONAL_BACKUP_KEY]: "<<<corrupted-backup>>>",
  });
  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  const recovery = await repo.recoverFromMirrorAsync();
  assert.equal(recovery.ok, false);
  assert.equal(recovery.applied, false);
  assert.equal(recovery.status, "validation_error");
  assert.equal(recovery.sourceWinner, "none");
  assert.deepEqual(recovery.snapshot?.plans, []);
  assert.deepEqual(repo.getPlans(), []);
});

test("C3-C2b.8. Tombstone impedisce il ripristino dallo snapshot precedente in IndexedDB (Regola G)", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_8";
  const staleMirrorEnv = makeEnvelopeString({
    revision: 2,
    updatedAt: "2026-12-02T09:00:00.000Z",
    planTitle: "Dato Precedente Eliminato",
  });
  const mirrorTombstone = makeTombstoneString({
    deletedRevision: 2,
    deletedAt: "2026-12-02T09:05:00.000Z",
  });

  // Scenario A: localStorage cancellato, ma in IDB c'è sia il tombstone che una copia stale non eliminata
  mock.stores.set(
    dbName,
    new Map([
      [ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY, mirrorTombstone],
      [ALLOWED_OPERATIONAL_IDB_KEY, staleMirrorEnv],
    ])
  );
  const { storage, backingMap } = createMemoryWebStorage();
  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  const rA = await repo.recoverFromMirrorAsync();
  assert.equal(rA.ok, true);
  assert.equal(rA.applied, false);
  assert.equal(rA.status, "blocked_by_tombstone");
  assert.equal(rA.sourceWinner, "tombstone");
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
  assert.deepEqual(repo.getPlans(), []);

  // Scenario B: tombstone locale presente mentre IDB ha un dato stale senza tombstone IDB
  mock.stores.set(dbName, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, staleMirrorEnv]]));
  const { storage: storageB, backingMap: mapB } = createMemoryWebStorage({
    [OPERATIONAL_TOMBSTONE_KEY]: makeTombstoneString({
      deletedRevision: 2,
      deletedAt: "2026-12-02T09:05:00.000Z",
    }),
  });
  const repoB = new DataRepository(storageB, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2b_test_8b", idbFactory: mock.factory }),
  });
  // Usa db con dato stale senza tombstone IDB
  mock.stores.set("c3c2b_test_8b", new Map([[ALLOWED_OPERATIONAL_IDB_KEY, staleMirrorEnv]]));

  const rB = await repoB.recoverFromMirrorAsync();
  assert.equal(rB.ok, true);
  assert.equal(rB.applied, false);
  assert.equal(rB.status, "blocked_by_tombstone");
  assert.equal(mapB.has(OPERATIONAL_STORAGE_KEY), false);
  assert.deepEqual(repoB.getPlans(), []);
});

test("C3-C2b.9. Tombstone impedisce la riesecuzione della migrazione legacy senza cancellare AI Memory", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_9";
  const aiShortTerm = JSON.stringify([{ role: "user", content: "nota personale" }]);
  const aiConsent = JSON.stringify({ enabled: true });

  const { storage, backingMap } = createMemoryWebStorage({
    [MEMORY_STORAGE_KEYS.missions]: JSON.stringify([
      { id: "m-legacy-1", title: "Missione Legacy", status: "active" },
    ]),
    [MEMORY_STORAGE_KEYS.growthGoals]: JSON.stringify([
      { id: "g-legacy-1", title: "Obiettivo Legacy", status: "active" },
    ]),
    [PLANS_STORAGE_KEY]: JSON.stringify([
      { id: "p-legacy-1", title: "Piano Legacy", declaredGoal: "Goal", tasks: [] },
    ]),
    [MEMORY_STORAGE_KEYS.shortTerm]: aiShortTerm,
    [MEMORY_STORAGE_KEYS.consent]: aiConsent,
  });

  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  // Prima dell'eliminazione, loadSnapshot migrerebbe; ma l'utente elimina i dati operativi:
  const delResult = await repo.deleteOperationalDataAsync(true);
  assert.equal(delResult.ok, true);
  assert.equal(delResult.status, "completed");

  // Le chiavi di memoria personale AI NON devono essere state toccate né cancellate
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.shortTerm), aiShortTerm);
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.consent), aiConsent);
  // aura.memory.missions.v1 e growth_goals.v1 non devono essere cancellate da deleteOperationalData
  assert.ok(backingMap.has(MEMORY_STORAGE_KEYS.missions));
  assert.ok(backingMap.has(MEMORY_STORAGE_KEYS.growthGoals));
  // aura_planning_v1_plans invece è operativa ed è stata eliminata
  assert.equal(backingMap.has(PLANS_STORAGE_KEY), false);

  // Riavvio (nuova istanza DataRepository sullo stesso storage e stesso IDB):
  const repoRestart = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });
  const loaded = repoRestart.loadSnapshot();
  assert.deepEqual(loaded.plans, []);
  assert.deepEqual(loaded.missions, []);
  assert.deepEqual(loaded.growthGoals, []);

  const rec = await repoRestart.recoverFromMirrorAsync();
  assert.equal(rec.status, "blocked_by_tombstone");
  assert.deepEqual(repoRestart.getPlans(), []);
  assert.deepEqual(repoRestart.getMissions(), []);
  assert.deepEqual(repoRestart.getGrowthGoals(), []);
  // AI memory sempre intatta
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.shortTerm), aiShortTerm);
});

test("C3-C2b.10. Cancellazione con errore IndexedDB rispetta ordine Tombstone->Delete e gestisce partial_failure", async () => {
  // Caso A: put(tombstone) in IndexedDB fallisce -> delete(data) NON viene chiamata, rollback mancante su dato remoto gestito da tombstone locale
  let deletedDataCalled = false;
  const failPutTombstoneMock = createMockIdbFactory({
    onOp: ({ op, key }) => {
      if (op === "delete" && key === ALLOWED_OPERATIONAL_IDB_KEY) {
        deletedDataCalled = true;
      }
    },
    txError: (_txIdx, op, key) => {
      if (op === "put" && key === ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY) {
        return makeDomLikeError("QuotaExceededError", "IDB quota full for tombstone", 22);
      }
      return null;
    },
  });
  const dbA = "c3c2b_test_10a";
  failPutTombstoneMock.stores.set(
    dbA,
    new Map([[ALLOWED_OPERATIONAL_IDB_KEY, makeEnvelopeString({ revision: 2, planTitle: "Remoto Stale" })]])
  );
  const { storage: storageA } = createMemoryWebStorage();
  const repoA = new DataRepository(storageA, {
    idbMirror: new IndexedDbMirror({ dbName: dbA, idbFactory: failPutTombstoneMock.factory }),
  });
  repoA.savePlans([createPlan({ declaredGoal: "Locale", horizon: "daily", consentEnabled: false })]);
  // Attendi drenaggio put precedente in IDB
  await new IndexedDbMirror({ dbName: dbA, idbFactory: failPutTombstoneMock.factory }).get(
    ALLOWED_OPERATIONAL_IDB_KEY
  );

  const resA = await repoA.deleteOperationalDataAsync(true);
  assert.equal(resA.ok, false);
  assert.equal(resA.status, "partial_failure");
  assert.equal(resA.deletedLocal, true);
  assert.equal(resA.tombstonePersistedLocal, true);
  assert.equal(resA.tombstonePersistedMirror, false);
  assert.equal(resA.deletedMirror, false);
  assert.equal(deletedDataCalled, false);

  // Al recovery, tombstone locale protegge dalla resurrezione dello snapshot in IDB
  const recA = await repoA.recoverFromMirrorAsync();
  assert.equal(recA.status, "blocked_by_tombstone");
  assert.deepEqual(repoA.getPlans(), []);

  // Caso B: put(tombstone) in IDB riesce, ma delete(data) in IDB fallisce -> tombstone IDB protegge anche dopo wipe locale
  const failDeleteMock = createMockIdbFactory({
    txError: (_txIdx, op, key) => {
      if (op === "delete" && key === ALLOWED_OPERATIONAL_IDB_KEY) {
        return makeDomLikeError("AbortError", "Delete aborted");
      }
      return null;
    },
  });
  const dbB = "c3c2b_test_10b";
  const { storage: storageB, backingMap: mapB } = createMemoryWebStorage();
  const repoB = new DataRepository(storageB, {
    idbMirror: new IndexedDbMirror({ dbName: dbB, idbFactory: failDeleteMock.factory }),
  });
  repoB.savePlans([createPlan({ declaredGoal: "Dato da Cancellare", horizon: "daily", consentEnabled: false })]);
  await new IndexedDbMirror({ dbName: dbB, idbFactory: failDeleteMock.factory }).get(
    ALLOWED_OPERATIONAL_IDB_KEY
  );

  const resB = await repoB.deleteOperationalDataAsync(true);
  assert.equal(resB.ok, false);
  assert.equal(resB.status, "partial_failure");
  assert.equal(resB.deletedLocal, true);
  assert.equal(resB.tombstonePersistedLocal, true);
  assert.equal(resB.tombstonePersistedMirror, true);
  assert.equal(resB.deletedMirror, false);

  // Simula wipe totale localStorage prima del riavvio: il tombstone in IDB blocca comunque la copia non cancellata
  mapB.clear();
  const repoBRestart = new DataRepository(storageB, {
    idbMirror: new IndexedDbMirror({ dbName: dbB, idbFactory: failDeleteMock.factory }),
  });
  const recB = await repoBRestart.recoverFromMirrorAsync();
  assert.equal(recB.status, "blocked_by_tombstone");
  assert.deepEqual(repoBRestart.getPlans(), []);
});

test("C3-C2b.11. Cancellazione con scrittura IndexedDB ritardata evita resurrezioni (FIFO)", async () => {
  const opOrder: string[] = [];
  const slowMirrorMock = createMockIdbFactory({
    txDelayMs: (_idx, op, key) => {
      if (op === "put" && key === ALLOWED_OPERATIONAL_IDB_KEY) return 35;
      return 2;
    },
    onOp: ({ op, key }) => opOrder.push(`${op}:${key}`),
  });
  const dbName = "c3c2b_test_11";
  const { storage } = createMemoryWebStorage();
  const mirror = new IndexedDbMirror({ dbName, idbFactory: slowMirrorMock.factory });
  const repo = new DataRepository(storage, { idbMirror: mirror });

  // savePlans accoda put lento su IDB in background
  repo.savePlans([createPlan({ declaredGoal: "Scrittura Lenta", horizon: "daily", consentEnabled: false })]);
  // L'utente cancella subito mentre la put precedente è ancora in coda
  const delRes = await repo.deleteOperationalDataAsync(true);
  assert.equal(delRes.ok, true);
  assert.equal(delRes.status, "completed");

  // Verifica ordine FIFO: put(data) -> delete(tombstone opzionale dalla save) -> put(tombstone) -> delete(data)
  const putTombIdx = opOrder.lastIndexOf(`put:${ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY}`);
  const delDataIdx = opOrder.lastIndexOf(`delete:${ALLOWED_OPERATIONAL_IDB_KEY}`);
  assert.ok(putTombIdx !== -1 && delDataIdx > putTombIdx);

  const rec = await repo.recoverFromMirrorAsync();
  assert.equal(rec.status, "blocked_by_tombstone");
  assert.deepEqual(repo.getPlans(), []);
});

test("C3-C2b.12. Nuovo salvataggio esplicito dopo cancellazione prevale sul tombstone senza resurrezioni", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_12";
  const { storage, backingMap } = createMemoryWebStorage();
  const mirror = new IndexedDbMirror({ dbName, idbFactory: mock.factory });
  const repo = new DataRepository(storage, { idbMirror: mirror });

  const oldPlan = createPlan({ declaredGoal: "Vecchio Piano", horizon: "daily", consentEnabled: false });
  repo.savePlans([oldPlan]);
  await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);

  const delRes = await repo.deleteOperationalDataAsync(true);
  assert.equal(delRes.ok, true);
  assert.deepEqual(repo.getPlans(), []);

  // Nuovo salvataggio esplicito (anche nello stesso millisecondo: revision aumenta oltre deletedRevision)
  const newPlan = createPlan({ declaredGoal: "Nuovo Piano Post Delete", horizon: "weekly", consentEnabled: false });
  const saved = repo.savePlans([newPlan]);
  assert.ok(saved.revision > (delRes.tombstone?.deletedRevision ?? 0));
  assert.equal(backingMap.has(OPERATIONAL_TOMBSTONE_KEY), false);

  // Attende il drenaggio della coda IDB (put nuovo snapshot + delete tombstone)
  const idbRead = await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);
  assert.equal(idbRead.found, true);

  // Riavvio completo: nessun ritorno del vecchio piano, mantiene Nuovo Piano Post Delete
  const repoRestart = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });
  const rec = await repoRestart.recoverFromMirrorAsync();
  assert.equal(rec.ok, true);
  assert.notEqual(rec.status, "blocked_by_tombstone");
  const plans = repoRestart.getPlans();
  assert.equal(plans.length, 1);
  assert.equal(plans[0].declaredGoal, "Nuovo Piano Post Delete");
});

test("C3-C2b.13. Fallimento rimozione tombstone su localStorage/IDB dopo nuovo salvataggio: nuovo snapshot prevale comunque", async () => {
  const mock = createMockIdbFactory({
    txError: (_txIdx, op, key) => {
      if (op === "delete" && key === ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY) {
        return makeDomLikeError("AbortError", "Cannot remove tombstone from IDB");
      }
      return null;
    },
  });
  const dbName = "c3c2b_test_13";
  const backingMap = new Map<string, string>();
  const stubbornStorage: MinimalWebStorage = {
    get length() {
      return backingMap.size;
    },
    key: (i) => Array.from(backingMap.keys())[i] ?? null,
    getItem: (k) => backingMap.get(k) ?? null,
    setItem: (k, v) => {
      backingMap.set(k, v);
    },
    removeItem: (k) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY && backingMap.has(OPERATIONAL_STORAGE_KEY)) {
        // Fallisce la rimozione del tombstone durante persistSnapshot successivo, ma riesce quando non c'è snapshot
        throw makeDomLikeError("SecurityError", "Cannot delete local tombstone");
      }
      backingMap.delete(k);
    },
  };

  const mirror = new IndexedDbMirror({ dbName, idbFactory: mock.factory });
  const repo = new DataRepository(stubbornStorage, { idbMirror: mirror });

  repo.savePlans([createPlan({ declaredGoal: "Prima", horizon: "daily", consentEnabled: false })]);
  await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);

  await repo.deleteOperationalDataAsync(true);
  assert.ok(backingMap.has(OPERATIONAL_TOMBSTONE_KEY));

  // Nuovo salvataggio mentre removeItem(tombstone) e idb.delete(tombstone) falliscono entrambi
  const afterPlan = createPlan({ declaredGoal: "Dopo Fallimento Rimozione", horizon: "daily", consentEnabled: false });
  const savedAfter = repo.savePlans([afterPlan]);
  assert.equal(repo.getLastWriteResult()?.ok, true);
  assert.ok(backingMap.has(OPERATIONAL_TOMBSTONE_KEY)); // Tombstone residuo ancora presente!

  await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);

  // Nonostante i tombstone residui sia in localStorage che in IDB, rev(new) > deletedRevision prevale
  const repoRestart = new DataRepository(stubbornStorage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });
  assert.equal(repoRestart.loadSnapshot().plans[0]?.declaredGoal, "Dopo Fallimento Rimozione");
  assert.equal(savedAfter.revision > 1, true);

  const rec = await repoRestart.recoverFromMirrorAsync();
  assert.equal(rec.ok, true);
  assert.equal(rec.status, "kept_local");
  assert.equal(rec.snapshot?.plans[0]?.declaredGoal, "Dopo Fallimento Rimozione");
});

test("C3-C2b.14. Mutazione locale concorrente durante recoverFromMirrorAsync() impedisce sovrascrittura (race protection)", async () => {
  const mirrorSnapshot = makeEnvelopeString({
    revision: 1,
    updatedAt: "2026-12-02T09:00:00.000Z",
    planTitle: "Vecchio Snapshot Mirror",
  });

  // 14a. Scrittura concorrente durante await della lettura IndexedDB
  const slowReadMock = createMockIdbFactory({
    txDelayMs: () => 40,
  });
  const dbNameA = "c3c2b_test_14a";
  slowReadMock.stores.set(dbNameA, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, mirrorSnapshot]]));
  const { storage: storageA } = createMemoryWebStorage();
  const repoA = new DataRepository(storageA, {
    idbMirror: new IndexedDbMirror({ dbName: dbNameA, idbFactory: slowReadMock.factory }),
  });

  const recoveryPromiseA = repoA.recoverFromMirrorAsync();
  // API sincrona eseguita subito durante l'await asincrono (non deve essere bloccata da writeLock)
  const freshPlan = createPlan({ declaredGoal: "Nuovo Piano Concorrente", horizon: "daily", consentEnabled: false });
  const syncSaved = repoA.savePlans([freshPlan]);
  assert.equal(syncSaved.plans[0]?.declaredGoal, "Nuovo Piano Concorrente");
  assert.equal(repoA.getLastWriteResult()?.ok, true);

  const recA = await recoveryPromiseA;
  assert.equal(recA.ok, false);
  assert.equal(recA.applied, false);
  assert.equal(recA.status, "concurrent_mutation_conflict");
  assert.equal(recA.concurrentMutationDetected, true);
  assert.equal(repoA.getPlans()[0]?.declaredGoal, "Nuovo Piano Concorrente");

  // 14b. Cancellazione concorrente durante await della lettura IndexedDB
  const dbNameB = "c3c2b_test_14b";
  slowReadMock.stores.set(dbNameB, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, mirrorSnapshot]]));
  const { storage: storageB } = createMemoryWebStorage();
  const repoB = new DataRepository(storageB, {
    idbMirror: new IndexedDbMirror({ dbName: dbNameB, idbFactory: slowReadMock.factory }),
  });

  const recoveryPromiseB = repoB.recoverFromMirrorAsync();
  assert.equal(repoB.deleteOperationalData(true), true);

  const recB = await recoveryPromiseB;
  assert.equal(recB.ok, false);
  assert.equal(recB.applied, false);
  assert.equal(recB.status, "concurrent_mutation_conflict");
  assert.equal(recB.concurrentMutationDetected, true);
  assert.deepEqual(repoB.getPlans(), []);
});

test("C3-C2b.15. QuotaExceededError in localStorage durante recovery: nessuna eccezione e getLastWriteResult() invariato", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_15";
  const mirrorEnv = makeEnvelopeString({ revision: 5, planTitle: "Piano da IDB" });
  mock.stores.set(dbName, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, mirrorEnv]]));

  let rejectQuotaWrites = false;
  const backingMap = new Map<string, string>();
  const quotaWebStorage: MinimalWebStorage = {
    get length() {
      return backingMap.size;
    },
    key: (i) => Array.from(backingMap.keys())[i] ?? null,
    getItem: (k) => backingMap.get(k) ?? null,
    setItem: (k, v) => {
      if (rejectQuotaWrites && k !== "__aura_storage_probe__") {
        throw makeDomLikeError("QuotaExceededError", "Local storage quota exceeded", 22);
      }
      backingMap.set(k, v);
    },
    removeItem: (k) => {
      backingMap.delete(k);
    },
  };

  const repo = new DataRepository(quotaWebStorage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  // Simula una precedente scrittura applicativa riuscita per verificare che getLastWriteResult() non venga alterato dal recovery
  repo.savePlans([createPlan({ declaredGoal: "Prima Scrittura", horizon: "daily", consentEnabled: false })]);
  assert.equal(repo.getLastWriteResult()?.ok, true);
  // Ora svuotiamo primary senza alterare repo.lastWriteResult e attiviamo quota exceeded
  backingMap.delete(OPERATIONAL_STORAGE_KEY);
  backingMap.delete(OPERATIONAL_BACKUP_KEY);
  rejectQuotaWrites = true;

  const rec = await repo.recoverFromMirrorAsync();
  assert.equal(rec.ok, false);
  assert.equal(rec.applied, false);
  assert.equal(rec.status, "storage_write_failed");
  assert.equal(rec.localWriteResult?.errorCode, "QUOTA_EXCEEDED");
  // DataRepository.getLastWriteResult() non deve essere stato sovrascritto dal fallimento di recovery
  assert.equal(repo.getLastWriteResult()?.ok, true);
});

test("C3-C2b.16. SecurityError su localStorage e IndexedDB gestito in fail-safe senza Promise rifiutate", async () => {
  // SecurityError su IndexedDB open + LocalStorage bloccato da SecurityError
  const secIdbMock = createMockIdbFactory({
    syncOpenError: makeDomLikeError("SecurityError", "IDB blocked in origin", 18),
  });
  const blockedLocal: MinimalWebStorage = {
    getItem: () => {
      throw makeDomLikeError("SecurityError", "localStorage get blocked", 18);
    },
    setItem: () => {
      throw makeDomLikeError("SecurityError", "localStorage set blocked", 18);
    },
    removeItem: () => {
      throw makeDomLikeError("SecurityError", "localStorage remove blocked", 18);
    },
  };
  const localAdapter = new LocalStorageAdapter(blockedLocal);
  const mirror = new IndexedDbMirror({ dbName: "c3c2b_test_16", idbFactory: secIdbMock.factory });
  const repo = new DataRepository(localAdapter, { idbMirror: mirror });

  const rec = await repo.recoverFromMirrorAsync();
  assert.equal(rec.ok, false);
  assert.equal(rec.applied, false);
  assert.equal(rec.status, "mirror_unavailable");
  assert.equal(rec.mirrorResult?.errorCode, "SECURITY_ERROR");
  assert.deepEqual(rec.snapshot?.plans, []);

  // Anche deleteOperationalDataAsync in questo contesto fallisce in modo controllato senza lanciare
  const del = await repo.deleteOperationalDataAsync(true);
  assert.equal(del.ok, false);
  assert.equal(del.status, "failed");
});

test("C3-C2b.17. MemoryStorageAdapter e opzioni di isolamento DI non toccano IndexedDB globale", async () => {
  const globalMock = createMockIdbFactory();
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: globalMock.factory,
  });

  try {
    const repoDisabled = new DataRepository(new MemoryStorageAdapter(), { idbMirror: null });
    assert.equal(repoDisabled.isIndexedDbEnabled(), false);
    repoDisabled.savePlans([createPlan({ declaredGoal: "Solo Memoria", horizon: "daily", consentEnabled: false })]);
    const recDisabled = await repoDisabled.recoverFromMirrorAsync();
    assert.equal(recDisabled.status, "mirror_unavailable");
    assert.equal(globalMock.getOpenCount(), 0);

    const repoIsolated = new DataRepository(new MemoryStorageAdapter(), { isolated: true });
    assert.equal(repoIsolated.isIndexedDbEnabled(), false);
    repoIsolated.savePlans([createPlan({ declaredGoal: "Isolato", horizon: "daily", consentEnabled: false })]);
    await repoIsolated.deleteOperationalDataAsync(true);
    assert.equal(globalMock.getOpenCount(), 0);

    // Con custom port iniettato per test isolati
    const calls: string[] = [];
    const customPort: IndexedDbMirrorPort = {
      getDbName: () => "custom_port_db",
      getLastResult: () => null,
      isSupported: () => true,
      get: async (key) => {
        calls.push(`get:${key}`);
        return {
          ok: true,
          operation: "get",
          key,
          status: "not_found",
          found: false,
          value: null,
        };
      },
      put: async (key) => {
        calls.push(`put:${key}`);
        return { ok: true, operation: "put", key, status: "succeeded" };
      },
      delete: async (key) => {
        calls.push(`delete:${key}`);
        return { ok: true, operation: "delete", key, status: "succeeded" };
      },
    };
    const repoPort = new DataRepository(new MemoryStorageAdapter(), { idbMirror: customPort });
    assert.equal(repoPort.isIndexedDbEnabled(), true);
    await repoPort.recoverFromMirrorAsync();
    assert.deepEqual(calls, [
      `get:${ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY}`,
      `get:${ALLOWED_OPERATIONAL_IDB_KEY}`,
    ]);
    assert.equal(globalMock.getOpenCount(), 0);
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "indexedDB", originalDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).indexedDB;
    }
  }
});

test("C3-C2b.18. IndexedDB non riceve mai chiavi personali AI o cognitive durante save/delete/recovery", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2b_test_18";
  const mirror = new IndexedDbMirror({ dbName, idbFactory: mock.factory });
  const { storage } = createMemoryWebStorage({
    [MEMORY_STORAGE_KEYS.shortTerm]: JSON.stringify([{ text: "segreto personale" }]),
    aura_learning_consent_v1: JSON.stringify({ enabled: true }),
    aura_knowledge_evolution_v1: JSON.stringify({ entries: [] }),
  });

  const repo = new DataRepository(storage, { idbMirror: mirror });
  repo.savePlans([createPlan({ declaredGoal: "Operativo", horizon: "daily", consentEnabled: false })]);
  await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);
  await repo.recoverFromMirrorAsync();
  await repo.deleteOperationalDataAsync(true);

  const allowedKeys = new Set([ALLOWED_OPERATIONAL_IDB_KEY, ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY]);
  assert.ok(mock.touchedKeys.length > 0);
  for (const op of mock.touchedKeys) {
    assert.equal(
      allowedKeys.has(op.key),
      true,
      `Chiave non operativa toccata in IndexedDB: ${op.key}`
    );
  }
});

test("C3-C2b.19. Regressione API sincrone, verifyIntegrity, DataExportManager e DataImportManager", () => {
  const { storage } = createMemoryWebStorage();
  const repo = new DataRepository(storage, { isolated: true });

  const plan = createPlan({ declaredGoal: "Piano Sync", horizon: "weekly", consentEnabled: false });
  const saved = repo.savePlans([plan]);
  assert.equal((saved as unknown) instanceof Promise, false);
  assert.equal((repo.loadSnapshot() as unknown) instanceof Promise, false);
  assert.equal((repo.getPlans() as unknown) instanceof Promise, false);
  assert.equal((repo.verifyIntegrity() as unknown) instanceof Promise, false);

  const integrity = repo.verifyIntegrity();
  assert.equal(integrity.valid, true);
  assert.equal(integrity.validRecords, 1);

  const exporter = new DataExportManager();
  const exportedJson = exporter.exportOperationalJson(repo);
  const importer = new DataImportManager();
  const preview = importer.previewImport(exportedJson, repo.loadSnapshot());
  assert.equal(preview.valid, true);
  assert.equal(preview.incomingPlans, 1);

  assert.equal(repo.deleteOperationalData(false), false);
  assert.equal(repo.deleteOperationalData(true), true);
  assert.deepEqual(repo.getPlans(), []);
});

test("C3-C2b-F.1. Tombstone locale corrotto e snapshot IndexedDB precedente: recovery bloccata fail-closed", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bf_test_1";
  const oldIdbSnapshot = makeEnvelopeString({
    revision: 8,
    updatedAt: "2026-12-03T10:00:00.000Z",
    planTitle: "Vecchio Snapshot IDB da NON recuperare",
  });
  mock.stores.set(dbName, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, oldIdbSnapshot]]));

  const corruptedTombstones = [
    "{broken-tombstone-json",
    JSON.stringify({
      id: ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
      recordType: "operational_tombstone",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      domain: "operational",
      status: "corrupted",
      deletedAt: "2026-12-03T09:00:00.000Z",
      deletedRevision: 1,
      source: "user",
      scope: "operational_only",
    }),
    JSON.stringify({
      id: ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
      recordType: "operational_tombstone",
      schemaVersion: CURRENT_SCHEMA_VERSION + 5,
      domain: "operational",
      status: "archived",
      deletedAt: "2026-12-03T09:00:00.000Z",
      deletedRevision: 1,
      source: "user",
      scope: "operational_only",
    }),
  ];

  for (const rawCorruptTomb of corruptedTombstones) {
    const { storage, backingMap } = createMemoryWebStorage({
      [OPERATIONAL_TOMBSTONE_KEY]: rawCorruptTomb,
    });
    const repo = new DataRepository(storage, {
      idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
    });

    assert.equal(repo.getLocalTombstoneState().status, "corrupted");

    const rec = await repo.recoverFromMirrorAsync();
    assert.equal(rec.ok, false);
    assert.equal(rec.applied, false);
    assert.equal(rec.status, "blocked_by_tombstone");
    assert.equal(rec.sourceWinner, "tombstone");
    assert.equal(rec.localTombstoneStatus, "corrupted");
    assert.deepEqual(rec.snapshot?.plans, []);
    // Non ripristina primary e NON cancella automaticamente il tombstone corrotto
    assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
    assert.equal(backingMap.get(OPERATIONAL_TOMBSTONE_KEY), rawCorruptTomb);
    assert.deepEqual(repo.getPlans(), []);
  }
});

test("C3-C2b-F.2. Tombstone locale corrotto e backup precedente: recovery e load bloccati fail-closed", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bf_test_2";
  const oldBackup = makeEnvelopeString({
    revision: 5,
    updatedAt: "2026-12-03T09:30:00.000Z",
    planTitle: "Backup Precedente da NON recuperare",
  });
  const corruptedTomb = "{not-valid-tombstone";

  const { storage, backingMap } = createMemoryWebStorage({
    [OPERATIONAL_BACKUP_KEY]: oldBackup,
    [OPERATIONAL_TOMBSTONE_KEY]: corruptedTomb,
  });

  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  // loadSnapshot sincrono non deve recuperare dal backup
  assert.deepEqual(repo.loadSnapshot().plans, []);
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);

  // recoverFromMirrorAsync non deve applicare il backup neppure con IDB disabilitato o vuoto
  const rec = await repo.recoverFromMirrorAsync();
  assert.equal(rec.ok, false);
  assert.equal(rec.applied, false);
  assert.equal(rec.status, "blocked_by_tombstone");
  assert.equal(rec.localTombstoneStatus, "corrupted");
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
  assert.equal(backingMap.get(OPERATIONAL_TOMBSTONE_KEY), corruptedTomb);

  // Verifica anche con IndexedDB disabilitato
  const repoNoIdb = new DataRepository(storage, { idbMirror: null });
  const recNoIdb = await repoNoIdb.recoverFromMirrorAsync();
  assert.equal(recNoIdb.ok, false);
  assert.equal(recNoIdb.applied, false);
  assert.equal(recNoIdb.status, "blocked_by_tombstone");
  assert.equal(recNoIdb.localTombstoneStatus, "corrupted");
});

test("C3-C2b-F.3. Tombstone locale corrotto e chiavi legacy presenti: migrazione bloccata senza toccare AI Memory", () => {
  const legacyMissions = JSON.stringify([
    { id: "m-leg-1", title: "Missione Legacy", status: "active" },
  ]);
  const legacyGoals = JSON.stringify([
    { id: "g-leg-1", title: "Obiettivo Legacy", status: "active" },
  ]);
  const legacyPlans = JSON.stringify([
    { id: "p-leg-1", title: "Piano Legacy", declaredGoal: "Goal Legacy", tasks: [] },
  ]);
  const aiShortTerm = JSON.stringify([{ role: "user", text: "memoria AI intatta" }]);
  const corruptedTomb = "corrupted_tombstone_payload";

  const { storage, backingMap } = createMemoryWebStorage({
    [PLANS_STORAGE_KEY]: legacyPlans,
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
    [MEMORY_STORAGE_KEYS.growthGoals]: legacyGoals,
    [MEMORY_STORAGE_KEYS.shortTerm]: aiShortTerm,
    [OPERATIONAL_TOMBSTONE_KEY]: corruptedTomb,
  });

  const repo = new DataRepository(storage, { isolated: true });
  assert.equal(repo.getLocalTombstoneState().status, "corrupted");

  const snap = repo.loadSnapshot();
  assert.deepEqual(snap.plans, []);
  assert.deepEqual(snap.missions, []);
  assert.deepEqual(snap.growthGoals, []);
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
  assert.equal(backingMap.has(OPERATIONAL_BACKUP_KEY), false);
  assert.equal(backingMap.get(OPERATIONAL_TOMBSTONE_KEY), corruptedTomb);
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.shortTerm), aiShortTerm);
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.missions), legacyMissions);
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.growthGoals), legacyGoals);
});

test("C3-C2b-F.4. Tombstone locale non leggibile per SecurityError: nessun recupero automatico", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bf_test_4";
  const oldSnapshot = makeEnvelopeString({
    revision: 7,
    planTitle: "Vecchio Dato da NON ripristinare",
  });
  mock.stores.set(dbName, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, oldSnapshot]]));

  const backing = new Map<string, string>([
    [OPERATIONAL_BACKUP_KEY, oldSnapshot],
    [PLANS_STORAGE_KEY, JSON.stringify([{ id: "p1", title: "Legacy", declaredGoal: "G", tasks: [] }])],
  ]);

  const secTombAdapter: StorageAdapter = {
    name: "SecurityErrorTombstoneAdapter",
    isAvailable: () => true,
    getItem: (key) => {
      if (key === OPERATIONAL_TOMBSTONE_KEY) {
        throw makeDomLikeError("SecurityError", "Cannot read operational tombstone", 18);
      }
      return backing.get(key) ?? null;
    },
    setItem: (key, value) => {
      backing.set(key, value);
    },
    removeItem: (key) => {
      backing.delete(key);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(secTombAdapter, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  const tombState = repo.getLocalTombstoneState();
  assert.equal(tombState.status, "unavailable");
  assert.equal(tombState.errorCode, "SECURITY_ERROR");

  // loadSnapshot blocca migrazione e backup fail-closed
  const loaded = repo.loadSnapshot();
  assert.deepEqual(loaded.plans, []);
  assert.equal(backing.has(OPERATIONAL_STORAGE_KEY), false);

  // recoverFromMirrorAsync blocca recupero da IndexedDB e backup fail-closed
  const rec = await repo.recoverFromMirrorAsync();
  assert.equal(rec.ok, false);
  assert.equal(rec.applied, false);
  assert.equal(rec.status, "blocked_by_tombstone");
  assert.equal(rec.localTombstoneStatus, "unavailable");
  assert.equal(backing.has(OPERATIONAL_STORAGE_KEY), false);
});

test("C3-C2b-F.5. Quota esaurita alla prima scrittura del tombstone ma liberata dopo rimozione dati locali", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bf_test_5";
  const backing = new Map<string, string>();
  let dataRemoved = false;

  const quotaAdapter: StorageAdapter = {
    name: "QuotaFreedAfterDeleteAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY && !dataRemoved) {
        throw makeDomLikeError("QuotaExceededError", "Quota full before deleting old operational data", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      if (k === OPERATIONAL_STORAGE_KEY) {
        dataRemoved = true;
      }
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(quotaAdapter, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });
  repo.savePlans([createPlan({ declaredGoal: "Piano Pesante", horizon: "daily", consentEnabled: false })]);
  await new IndexedDbMirror({ dbName, idbFactory: mock.factory }).get(ALLOWED_OPERATIONAL_IDB_KEY);

  const delAsync = await repo.deleteOperationalDataAsync(true);
  assert.equal(delAsync.ok, true);
  assert.equal(delAsync.status, "completed");
  assert.equal(delAsync.deletedLocal, true);
  assert.equal(delAsync.tombstonePersistedLocal, true);
  assert.equal(delAsync.tombstonePersistedMirror, true);
  assert.equal(delAsync.deletedMirror, true);
  assert.equal(backing.has(OPERATIONAL_STORAGE_KEY), false);
  assert.ok(backing.has(OPERATIONAL_TOMBSTONE_KEY));
});

test("C3-C2b-F.6 & C3-C2b-F.8. Quota esaurita anche al tentativo successivo: deleteOperationalData(true) NON restituisce true", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bf_test_6";
  const backing = new Map<string, string>();

  const alwaysQuotaTombAdapter: StorageAdapter = {
    name: "AlwaysQuotaTombstoneAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY) {
        throw makeDomLikeError("QuotaExceededError", "Tombstone quota permanently full", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const mirror = new IndexedDbMirror({ dbName, idbFactory: mock.factory });
  const repo = new DataRepository(alwaysQuotaTombAdapter, { idbMirror: mirror });
  repo.savePlans([createPlan({ declaredGoal: "Piano Da Eliminare", horizon: "daily", consentEnabled: false })]);
  await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);

  // Verifica comportamento sincrono (C3-C2b-F.8): non ritorna true senza protezione locale persistente
  const syncResult = repo.deleteOperationalData(true);
  assert.equal(syncResult, false);
  assert.equal(backing.has(OPERATIONAL_STORAGE_KEY), false);
  assert.equal(backing.has(OPERATIONAL_TOMBSTONE_KEY), false);
  assert.equal(repo.getLastWriteResult()?.ok, false);
  assert.equal(repo.getLastWriteResult()?.errorCode, "QUOTA_EXCEEDED");

  // Attende il completamento asincrono del mirror accodato dalla delete
  const idbTomb = await mirror.get(ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY);
  assert.equal(idbTomb.found, true);

  // Verifica anche comportamento asincrono (C3-C2b-F.6): segnala partial_failure
  const repo2 = new DataRepository(alwaysQuotaTombAdapter, { idbMirror: mirror });
  repo2.savePlans([createPlan({ declaredGoal: "Altro Piano", horizon: "weekly", consentEnabled: false })]);
  await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);
  const asyncResult = await repo2.deleteOperationalDataAsync(true);
  assert.equal(asyncResult.ok, false);
  assert.equal(asyncResult.status, "partial_failure");
  assert.equal(asyncResult.deletedLocal, true);
  assert.equal(asyncResult.tombstonePersistedLocal, false);
  assert.equal(asyncResult.localProtectionPersisted, false);
  assert.equal(asyncResult.tombstonePersistedMirror, true);
  assert.equal(asyncResult.deletedMirror, true);
  assert.ok(asyncResult.errors.length > 0);
});

test("C3-C2b-F.7. IndexedDB disabilitato e tombstone locale non persistibile", async () => {
  const backing = new Map<string, string>();
  const failTombAdapter: StorageAdapter = {
    name: "NoTombstoneAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY) {
        throw makeDomLikeError("QuotaExceededError", "No space for tombstone", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(failTombAdapter, { idbMirror: null });
  repo.savePlans([createPlan({ declaredGoal: "Senza IDB", horizon: "daily", consentEnabled: false })]);

  // Sincrono non può restituire true senza protezione locale persistente
  assert.equal(repo.deleteOperationalData(true), false);

  // Asincrono non può dichiarare completed né ok: true
  repo.savePlans([createPlan({ declaredGoal: "Senza IDB 2", horizon: "daily", consentEnabled: false })]);
  const res = await repo.deleteOperationalDataAsync(true);
  assert.equal(res.ok, false);
  assert.notEqual(res.status, "completed");
  assert.equal(res.status, "partial_failure");
  assert.equal(res.deletedLocal, true);
  assert.equal(res.tombstonePersistedLocal, false);
  assert.equal(res.localProtectionPersisted, false);
  assert.equal(res.tombstonePersistedMirror, false);
  assert.equal(res.deletedMirror, false);
});

test("C3-C2b-F.9. deleteOperationalDataAsync() distingue blocked, failed, partial_failure e completed", async () => {
  // 1. blocked (confirmed = false)
  const { storage: s1 } = createMemoryWebStorage();
  const repoBlocked = new DataRepository(s1, { isolated: true });
  const rBlocked = await repoBlocked.deleteOperationalDataAsync(false);
  assert.equal(rBlocked.ok, false);
  assert.equal(rBlocked.status, "blocked");
  assert.equal(rBlocked.deletedLocal, false);
  assert.equal(rBlocked.tombstonePersistedLocal, false);
  assert.equal(rBlocked.tombstonePersistedMirror, false);
  assert.equal(rBlocked.deletedMirror, false);

  // 2. failed (SecurityError su rimozione locale)
  const mapFail = new Map<string, string>([
    [OPERATIONAL_STORAGE_KEY, makeEnvelopeString({ revision: 1 })],
  ]);
  const failRemoveAdapter: StorageAdapter = {
    name: "FailRemoveAdapter",
    isAvailable: () => true,
    getItem: (k) => mapFail.get(k) ?? null,
    setItem: (k, v) => {
      mapFail.set(k, v);
    },
    removeItem: (k) => {
      if (k === OPERATIONAL_STORAGE_KEY) {
        throw makeDomLikeError("SecurityError", "Cannot delete local snapshot", 18);
      }
      mapFail.delete(k);
    },
    keys: () => Array.from(mapFail.keys()),
  };
  const repoFailed = new DataRepository(failRemoveAdapter, { isolated: true });
  const rFailed = await repoFailed.deleteOperationalDataAsync(true);
  assert.equal(rFailed.ok, false);
  assert.equal(rFailed.status, "failed");
  assert.equal(rFailed.deletedLocal, false);
  assert.equal(rFailed.tombstonePersistedLocal, false);
  assert.equal(rFailed.tombstonePersistedMirror, false);
  assert.equal(rFailed.deletedMirror, false);

  // 3. partial_failure (locale ok + IDB fail su delete data)
  const failIdbDelMock = createMockIdbFactory({
    txError: (_tx, op, key) =>
      op === "delete" && key === ALLOWED_OPERATIONAL_IDB_KEY
        ? makeDomLikeError("AbortError", "IDB delete aborted")
        : null,
  });
  const dbPartial = "c3c2bf_test_9_partial";
  const { storage: sPartial } = createMemoryWebStorage();
  const repoPartial = new DataRepository(sPartial, {
    idbMirror: new IndexedDbMirror({ dbName: dbPartial, idbFactory: failIdbDelMock.factory }),
  });
  repoPartial.savePlans([createPlan({ declaredGoal: "Parziale", horizon: "daily", consentEnabled: false })]);
  await new IndexedDbMirror({ dbName: dbPartial, idbFactory: failIdbDelMock.factory }).get(
    ALLOWED_OPERATIONAL_IDB_KEY
  );
  const rPartial = await repoPartial.deleteOperationalDataAsync(true);
  assert.equal(rPartial.ok, false);
  assert.equal(rPartial.status, "partial_failure");
  assert.equal(rPartial.deletedLocal, true);
  assert.equal(rPartial.tombstonePersistedLocal, true);
  assert.equal(rPartial.tombstonePersistedMirror, true);
  assert.equal(rPartial.deletedMirror, false);
  assert.ok(rPartial.errors.length > 0);

  // 4. completed (locale + IDB completati)
  const okMock = createMockIdbFactory();
  const dbOk = "c3c2bf_test_9_ok";
  const { storage: sOk } = createMemoryWebStorage();
  const repoOk = new DataRepository(sOk, {
    idbMirror: new IndexedDbMirror({ dbName: dbOk, idbFactory: okMock.factory }),
  });
  repoOk.savePlans([createPlan({ declaredGoal: "Completo", horizon: "daily", consentEnabled: false })]);
  await new IndexedDbMirror({ dbName: dbOk, idbFactory: okMock.factory }).get(
    ALLOWED_OPERATIONAL_IDB_KEY
  );
  const rCompleted = await repoOk.deleteOperationalDataAsync(true);
  assert.equal(rCompleted.ok, true);
  assert.equal(rCompleted.status, "completed");
  assert.equal(rCompleted.deletedLocal, true);
  assert.equal(rCompleted.tombstonePersistedLocal, true);
  assert.equal(rCompleted.localProtectionPersisted, true);
  assert.equal(rCompleted.tombstonePersistedMirror, true);
  assert.equal(rCompleted.deletedMirror, true);
  assert.deepEqual(rCompleted.errors, []);
});

test("C3-C2b-F.10. Tombstone locale persistito ma cancellazione IndexedDB fallita: nessuna resurrezione al successivo recovery", async () => {
  let deleteAttempted = false;
  const failAllIdbMock = createMockIdbFactory({
    onOp: ({ op, key }) => {
      if (op === "delete" && key === ALLOWED_OPERATIONAL_IDB_KEY) {
        deleteAttempted = true;
      }
    },
    txError: (_tx, op) =>
      op === "put"
        ? makeDomLikeError("QuotaExceededError", "IDB tombstone put failed", 22)
        : null,
  });

  const dbName = "c3c2bf_test_10";
  const { storage } = createMemoryWebStorage();
  const mirror = new IndexedDbMirror({ dbName, idbFactory: failAllIdbMock.factory });
  // Pre-popola IndexedDB con una copia precedente (simula scrittura salvata prima del blocco quota)
  failAllIdbMock.stores.set(
    dbName,
    new Map([[ALLOWED_OPERATIONAL_IDB_KEY, makeEnvelopeString({ revision: 3, planTitle: "Vecchio Piano IDB" })]])
  );

  const repo = new DataRepository(storage, { idbMirror: mirror });
  const del = await repo.deleteOperationalDataAsync(true);
  assert.equal(del.ok, false);
  assert.equal(del.status, "partial_failure");
  assert.equal(del.deletedLocal, true);
  assert.equal(del.tombstonePersistedLocal, true);
  assert.equal(del.tombstonePersistedMirror, false);
  assert.equal(del.deletedMirror, false);
  // Non deve aver tentato di eliminare il record IDB senza prima aver persistito il tombstone IDB
  assert.equal(deleteAttempted, false);

  // Riavvio su nuovo DataRepository con lo stesso localStorage e lo stesso IndexedDB ancora popolato:
  const restartedRepo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: failAllIdbMock.factory }),
  });
  assert.deepEqual(restartedRepo.getPlans(), []);

  const rec = await restartedRepo.recoverFromMirrorAsync();
  assert.equal(rec.ok, true);
  assert.equal(rec.applied, false);
  assert.equal(rec.status, "blocked_by_tombstone");
  assert.deepEqual(restartedRepo.getPlans(), []);
});

test("C3-C2b-F.11 & C3-C2b-F.12. Nuove scritture volontarie non aggirano tombstone corrotto né alterano AI Memory", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bf_test_11";
  const oldSnapshot = makeEnvelopeString({
    revision: 4,
    planTitle: "Vecchio Piano Pre-Cancellazione",
  });
  const aiConsent = JSON.stringify({ enabled: true });
  const aiShortTerm = JSON.stringify([{ role: "user", text: "nota privata invariata" }]);
  const aiLongTerm = JSON.stringify({ goalsAndStrategies: ["Obiettivo AI privato"] });

  mock.stores.set(dbName, new Map([[ALLOWED_OPERATIONAL_IDB_KEY, oldSnapshot]]));

  const { storage, backingMap } = createMemoryWebStorage({
    [OPERATIONAL_TOMBSTONE_KEY]: "{corrupted-tombstone",
    [OPERATIONAL_BACKUP_KEY]: oldSnapshot,
    [PLANS_STORAGE_KEY]: JSON.stringify([
      { id: "leg-1", title: "Legacy Vecchio", declaredGoal: "Legacy", tasks: [] },
    ]),
    [MEMORY_STORAGE_KEYS.consent]: aiConsent,
    [MEMORY_STORAGE_KEYS.shortTerm]: aiShortTerm,
    [MEMORY_STORAGE_KEYS.longTerm]: aiLongTerm,
  });

  const mirror = new IndexedDbMirror({ dbName, idbFactory: mock.factory });
  const repo = new DataRepository(storage, { idbMirror: mirror });

  // 1. Recovery e load automatici NON aggirano il tombstone corrotto
  const blockedRec = await repo.recoverFromMirrorAsync();
  assert.equal(blockedRec.ok, false);
  assert.equal(blockedRec.applied, false);
  assert.equal(blockedRec.status, "blocked_by_tombstone");
  assert.equal(blockedRec.localTombstoneStatus, "corrupted");
  assert.ok(backingMap.has(OPERATIONAL_TOMBSTONE_KEY));

  // 2. Scritture non volontarie (migration/engine) vengono bloccate fail-closed
  const blockedMigration = repo.persistSnapshot(
    {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      revision: 1,
      plans: [createPlan({ declaredGoal: "Migrazione non autorizzata", horizon: "daily", consentEnabled: false })],
      missions: [],
      growthGoals: [],
      preferences: {},
    },
    "migration"
  );
  assert.equal(repo.getLastWriteResult()?.ok, false);
  assert.equal(blockedMigration.plans[0].declaredGoal, "Migrazione non autorizzata");
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
  assert.equal(backingMap.get(OPERATIONAL_TOMBSTONE_KEY), "{corrupted-tombstone");

  // 3. Nuova scrittura volontaria esplicita dell'utente funziona partendo da zero (nessuna resurrezione)
  const freshPlan = createPlan({
    declaredGoal: "Nuovo Piano Volontario",
    horizon: "weekly",
    consentEnabled: false,
  });
  const savedVoluntary = repo.savePlans([freshPlan]);
  assert.equal(repo.getLastWriteResult()?.ok, true);
  assert.equal(savedVoluntary.plans.length, 1);
  assert.equal(savedVoluntary.plans[0].declaredGoal, "Nuovo Piano Volontario");

  await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);

  // 4. Riavvio successivo: solo il nuovo piano volontario è presente; i vecchi dati/backup/legacy non tornano
  const repoAfterRestart = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });
  const recAfterRestart = await repoAfterRestart.recoverFromMirrorAsync();
  assert.equal(recAfterRestart.ok, true);
  assert.equal(repoAfterRestart.getPlans().length, 1);
  assert.equal(repoAfterRestart.getPlans()[0].declaredGoal, "Nuovo Piano Volontario");

  // 5. Memoria personale AI completamente invariata durante tutte le fasi (C3-C2b-F.12)
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.consent), aiConsent);
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.shortTerm), aiShortTerm);
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.longTerm), aiLongTerm);
});

test("C3-C2b-G.1. Tombstone locale non persistibile + IndexedDB disabilitato + chiavi legacy: nessuna resurrezione al riavvio", async () => {
  const legacyMissions = JSON.stringify([
    { id: "leg-m-1", title: "Missione Legacy Persistente", status: "active" },
  ]);
  const legacyGoals = JSON.stringify([
    { id: "leg-g-1", title: "Obiettivo Legacy Persistente", status: "active" },
  ]);
  const legacyPlans = JSON.stringify([
    { id: "leg-p-1", title: "Piano Legacy", declaredGoal: "Goal Legacy", tasks: [] },
  ]);

  // Caso A: scrittura fallisce solo sul tombstone (quota/chiave protetta), guard persistibile su storage
  const backingA = new Map<string, string>([
    [PLANS_STORAGE_KEY, legacyPlans],
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
    [MEMORY_STORAGE_KEYS.growthGoals, legacyGoals],
  ]);
  const adapterA: StorageAdapter = {
    name: "QuotaTombstoneOnlyAdapter",
    isAvailable: () => true,
    getItem: (k) => backingA.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY) {
        throw makeDomLikeError("QuotaExceededError", "Tombstone quota full", 22);
      }
      backingA.set(k, v);
    },
    removeItem: (k) => {
      backingA.delete(k);
    },
    keys: () => Array.from(backingA.keys()),
  };

  const repoA = new DataRepository(adapterA, { idbMirror: null });
  const delA = await repoA.deleteOperationalDataAsync(true);
  assert.equal(delA.ok, false);
  assert.equal(delA.status, "partial_failure");
  assert.equal(delA.deletedLocal, true);
  assert.equal(delA.tombstonePersistedLocal, false);
  assert.equal(delA.localProtectionPersisted, false);
  assert.equal(delA.deletionGuardActive, true);
  assert.equal(backingA.has(PLANS_STORAGE_KEY), false);
  assert.equal(backingA.get(MEMORY_STORAGE_KEYS.missions), legacyMissions);
  assert.equal(backingA.get(MEMORY_STORAGE_KEYS.growthGoals), legacyGoals);

  // Riavvio su nuova istanza DataRepository con lo stesso adapter
  const restartedA = new DataRepository(adapterA, { idbMirror: null });
  const snapA = restartedA.loadSnapshot();
  assert.deepEqual(snapA.plans, []);
  assert.deepEqual(snapA.missions, []);
  assert.deepEqual(snapA.growthGoals, []);
  assert.equal(backingA.has(OPERATIONAL_STORAGE_KEY), false);

  // Caso B: tutte le scritture setItem bloccate dopo cancellazione (anche guard su disco fallisce)
  const backingB = new Map<string, string>([
    [PLANS_STORAGE_KEY, legacyPlans],
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
    [MEMORY_STORAGE_KEYS.growthGoals, legacyGoals],
  ]);
  const adapterB: StorageAdapter = {
    name: "AllWritesQuotaFullAdapter",
    isAvailable: () => true,
    getItem: (k) => backingB.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY) {
        throw makeDomLikeError("QuotaExceededError", "Storage completely full", 22);
      }
      backingB.set(k, v);
    },
    removeItem: (k) => {
      backingB.delete(k);
    },
    keys: () => Array.from(backingB.keys()),
  };

  const repoB = new DataRepository(adapterB, { idbMirror: null });
  assert.equal(repoB.deleteOperationalData(true), false);
  assert.equal(backingB.has(OPERATIONAL_DELETION_GUARD_KEY), false);

  const restartedB = new DataRepository(adapterB, { idbMirror: null });
  assert.equal(restartedB.getDeletionGuardStatus(), "active_runtime_guard");
  const snapB = restartedB.loadSnapshot();
  assert.deepEqual(snapB.plans, []);
  assert.deepEqual(snapB.missions, []);
  assert.deepEqual(snapB.growthGoals, []);
  assert.equal(backingB.has(OPERATIONAL_STORAGE_KEY), false);
  assert.equal(backingB.get(MEMORY_STORAGE_KEYS.missions), legacyMissions);
  assert.equal(backingB.get(MEMORY_STORAGE_KEYS.growthGoals), legacyGoals);
});

test("C3-C2b-G.2. Tombstone locale non persistibile + IndexedDB non disponibile/fallito + chiavi legacy: nessuna resurrezione", async () => {
  const failingIdbMock = createMockIdbFactory({
    syncOpenError: makeDomLikeError("SecurityError", "IndexedDB unavailable", 18),
  });
  const legacyMissions = JSON.stringify([
    { id: "leg-m-2", title: "Missione Legacy 2", status: "active" },
  ]);
  const legacyGoals = JSON.stringify([
    { id: "leg-g-2", title: "Obiettivo Legacy 2", status: "active" },
  ]);

  const backing = new Map<string, string>([
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
    [MEMORY_STORAGE_KEYS.growthGoals, legacyGoals],
  ]);
  const adapter: StorageAdapter = {
    name: "QuotaAndNoIdbAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY) {
        throw makeDomLikeError("QuotaExceededError", "Local storage full", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(adapter, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bg_test_2", idbFactory: failingIdbMock.factory }),
  });
  const del = await repo.deleteOperationalDataAsync(true);
  assert.equal(del.ok, false);
  assert.equal(del.status, "partial_failure");
  assert.equal(del.tombstonePersistedLocal, false);
  assert.equal(del.tombstonePersistedMirror, false);
  assert.equal(del.deletionGuardActive, true);

  // Riavvio su nuovo repository con IDB ancora in errore
  const restarted = new DataRepository(adapter, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bg_test_2", idbFactory: failingIdbMock.factory }),
  });
  const loaded = restarted.loadSnapshot();
  assert.deepEqual(loaded.plans, []);
  assert.deepEqual(loaded.missions, []);
  assert.deepEqual(loaded.growthGoals, []);

  const rec = await restarted.recoverFromMirrorAsync();
  assert.equal(rec.applied, false);
  assert.equal(rec.status, "blocked_by_tombstone");
  assert.deepEqual(restarted.getMissions(), []);
  assert.deepEqual(restarted.getGrowthGoals(), []);
  assert.equal(backing.has(OPERATIONAL_STORAGE_KEY), false);
});

test("C3-C2b-G.3 & C3-C2b-G.4. Tombstone locale corrotto o non leggibile (SecurityError) blocca sempre migrazione chiavi legacy", async () => {
  const legacyMissions = JSON.stringify([
    { id: "leg-m-3", title: "Missione Legacy 3", status: "active" },
  ]);
  const legacyGoals = JSON.stringify([
    { id: "leg-g-3", title: "Obiettivo Legacy 3", status: "active" },
  ]);
  const legacyPlans = JSON.stringify([
    { id: "leg-p-3", title: "Piano Legacy 3", declaredGoal: "Goal 3", tasks: [] },
  ]);

  // Caso 1: Tombstone corrotto + chiavi legacy + backup pre-cancellazione
  const { storage: corruptStorage, backingMap: corruptMap } = createMemoryWebStorage({
    [OPERATIONAL_TOMBSTONE_KEY]: "{corrupted-tombstone-json",
    [OPERATIONAL_BACKUP_KEY]: makeEnvelopeString({ revision: 2, planTitle: "Backup Vecchio" }),
    [PLANS_STORAGE_KEY]: legacyPlans,
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
    [MEMORY_STORAGE_KEYS.growthGoals]: legacyGoals,
  });
  const repoCorrupt = new DataRepository(corruptStorage, { isolated: true });
  const snapCorrupt = repoCorrupt.loadSnapshot();
  assert.deepEqual(snapCorrupt.plans, []);
  assert.deepEqual(snapCorrupt.missions, []);
  assert.deepEqual(snapCorrupt.growthGoals, []);
  assert.equal(corruptMap.has(OPERATIONAL_STORAGE_KEY), false);
  const recCorrupt = await repoCorrupt.recoverFromMirrorAsync();
  assert.equal(recCorrupt.ok, false);
  assert.equal(recCorrupt.status, "blocked_by_tombstone");
  assert.equal(corruptMap.has(OPERATIONAL_STORAGE_KEY), false);

  // Caso 2: Tombstone non leggibile (SecurityError) + chiavi legacy + snapshot IDB vecchio
  const mock = createMockIdbFactory();
  const dbName = "c3c2bg_test_4";
  mock.stores.set(
    dbName,
    new Map([[ALLOWED_OPERATIONAL_IDB_KEY, makeEnvelopeString({ revision: 6, planTitle: "Old IDB" })]])
  );
  const secBacking = new Map<string, string>([
    [PLANS_STORAGE_KEY, legacyPlans],
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
    [MEMORY_STORAGE_KEYS.growthGoals, legacyGoals],
  ]);
  const secAdapter: StorageAdapter = {
    name: "SecurityTombstoneReadAdapter",
    isAvailable: () => true,
    getItem: (k) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY) {
        throw makeDomLikeError("SecurityError", "Cannot read local tombstone", 18);
      }
      return secBacking.get(k) ?? null;
    },
    setItem: (k, v) => {
      secBacking.set(k, v);
    },
    removeItem: (k) => {
      secBacking.delete(k);
    },
    keys: () => Array.from(secBacking.keys()),
  };

  const repoSec = new DataRepository(secAdapter, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });
  const snapSec = repoSec.loadSnapshot();
  assert.deepEqual(snapSec.plans, []);
  assert.deepEqual(snapSec.missions, []);
  assert.deepEqual(snapSec.growthGoals, []);

  const recSec = await repoSec.recoverFromMirrorAsync();
  assert.equal(recSec.ok, false);
  assert.equal(recSec.applied, false);
  assert.equal(recSec.status, "blocked_by_tombstone");
  assert.equal(secBacking.has(OPERATIONAL_STORAGE_KEY), false);
});

test("C3-C2b-G.5. Tombstone IndexedDB persistito ma cancellazione snapshot IDB fallita: nessuna resurrezione al load o recovery", async () => {
  const failIdbDataDeleteMock = createMockIdbFactory({
    txError: (_tx, op, key) =>
      op === "delete" && key === ALLOWED_OPERATIONAL_IDB_KEY
        ? makeDomLikeError("AbortError", "Cannot delete snapshot from IDB")
        : null,
  });
  const dbName = "c3c2bg_test_5";
  const legacyMissions = JSON.stringify([
    { id: "leg-m-5", title: "Missione Legacy 5", status: "active" },
  ]);
  const { storage, backingMap } = createMemoryWebStorage({
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
  });
  const mirror = new IndexedDbMirror({ dbName, idbFactory: failIdbDataDeleteMock.factory });
  const repo = new DataRepository(storage, { idbMirror: mirror });

  repo.savePlans([createPlan({ declaredGoal: "Piano Pre Delete", horizon: "daily", consentEnabled: false })]);
  await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);

  const del = await repo.deleteOperationalDataAsync(true);
  assert.equal(del.ok, false);
  assert.equal(del.status, "partial_failure");
  assert.equal(del.deletedLocal, true);
  assert.equal(del.tombstonePersistedLocal, true);
  assert.equal(del.tombstonePersistedMirror, true);
  assert.equal(del.deletedMirror, false);

  // Anche simulando perdita del tombstone locale dopo riavvio, IndexedDB tombstone blocca comunque lo snapshot IDB residuo
  backingMap.delete(OPERATIONAL_TOMBSTONE_KEY);

  const restarted = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: failIdbDataDeleteMock.factory }),
  });
  const rec = await restarted.recoverFromMirrorAsync();
  assert.equal(rec.ok, true);
  assert.equal(rec.applied, false);
  assert.equal(rec.status, "blocked_by_tombstone");
  assert.deepEqual(restarted.loadSnapshot().plans, []);
  assert.deepEqual(restarted.loadSnapshot().missions, []);
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
});

test("C3-C2b-G.6. Cancellazione parziale + riavvio blocca resurrezione; snapshot vuoto da solo NON prova cancellazione", async () => {
  // Parte A: Cancellazione parziale (primary eliminato, backup/plans non rimossi per errore, tombstone locale fallito)
  const legacyMissions = JSON.stringify([
    { id: "leg-m-6", title: "Missione Legacy 6", status: "active" },
  ]);
  const legacyGoals = JSON.stringify([
    { id: "leg-g-6", title: "Obiettivo Legacy 6", status: "active" },
  ]);
  const oldBackup = makeEnvelopeString({ revision: 4, planTitle: "Vecchio Backup Sopravvissuto" });
  const backing = new Map<string, string>([
    [OPERATIONAL_STORAGE_KEY, makeEnvelopeString({ revision: 4, planTitle: "Piano Primario" })],
    [OPERATIONAL_BACKUP_KEY, oldBackup],
    [PLANS_STORAGE_KEY, JSON.stringify([{ id: "leg-p-6", title: "Legacy", declaredGoal: "L6", tasks: [] }])],
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
    [MEMORY_STORAGE_KEYS.growthGoals, legacyGoals],
  ]);

  let simulatePartialRemoveFailure = true;
  const partialAdapter: StorageAdapter = {
    name: "PartialDeleteAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (simulatePartialRemoveFailure && k === OPERATIONAL_TOMBSTONE_KEY) {
        throw makeDomLikeError("QuotaExceededError", "No space for tombstone", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      if (simulatePartialRemoveFailure && k === OPERATIONAL_BACKUP_KEY) {
        throw makeDomLikeError("SecurityError", "Cannot delete backup", 18);
      }
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(partialAdapter, { idbMirror: null });
  const delRes = await repo.deleteOperationalDataAsync(true);
  assert.equal(delRes.ok, false);
  assert.equal(delRes.status, "failed");
  assert.equal(delRes.deletedLocal, false);
  assert.equal(delRes.deletionGuardActive, true);
  assert.equal(backing.has(OPERATIONAL_STORAGE_KEY), false);
  assert.equal(backing.has(OPERATIONAL_BACKUP_KEY), true);

  // Riavvio su nuovo DataRepository con backup e legacy ancora presenti: nessuna resurrezione!
  simulatePartialRemoveFailure = false;
  const restarted = new DataRepository(partialAdapter, { idbMirror: null });
  const snapRestart = restarted.loadSnapshot();
  assert.deepEqual(snapRestart.plans, []);
  assert.deepEqual(snapRestart.missions, []);
  assert.deepEqual(snapRestart.growthGoals, []);
  const recRestart = await restarted.recoverFromMirrorAsync();
  assert.equal(recRestart.applied, false);
  assert.equal(recRestart.status, "blocked_by_tombstone");
  assert.deepEqual(restarted.getPlans(), []);

  // Parte B: Snapshot vuoto da solo NON è prova di cancellazione (deve consentire recovery mirror e non mentire su delete)
  const mockEmpty = createMockIdbFactory();
  const dbEmpty = "c3c2bg_test_6_empty_not_delete";
  mockEmpty.stores.set(
    dbEmpty,
    new Map([
      [
        ALLOWED_OPERATIONAL_IDB_KEY,
        makeEnvelopeString({ revision: 3, planTitle: "Dato Valido da Recuperare" }),
      ],
    ])
  );
  const { storage: emptyStorage } = createMemoryWebStorage({
    [OPERATIONAL_STORAGE_KEY]: JSON.stringify({
      id: OPERATIONAL_STORAGE_KEY,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      createdAt: "2026-12-01T10:00:00.000Z",
      updatedAt: "2026-12-01T10:00:00.000Z",
      revision: 0,
      source: "engine",
      status: "active",
      domain: "operational",
      payload: {
        schemaVersion: CURRENT_SCHEMA_VERSION,
        updatedAt: "2026-12-01T10:00:00.000Z",
        revision: 0,
        legacyMigrationCompleted: true,
        plans: [],
        missions: [],
        growthGoals: [],
        preferences: {},
      },
    }),
  });

  const repoEmpty = new DataRepository(emptyStorage, {
    idbMirror: new IndexedDbMirror({ dbName: dbEmpty, idbFactory: mockEmpty.factory }),
  });
  const recFromMirror = await repoEmpty.recoverFromMirrorAsync();
  assert.equal(recFromMirror.ok, true);
  assert.equal(recFromMirror.applied, true);
  assert.equal(recFromMirror.status, "recovered_from_mirror");
  assert.equal(repoEmpty.getPlans().length, 1);
  assert.equal(repoEmpty.getPlans()[0].title, "Dato Valido da Recuperare");
});

test("C3-C2b-G.7 & C3-C2b-G.8. Nuova scrittura volontaria dopo cancellazione parziale non resuscita legacy/backup e lascia intatta AI Memory", async () => {
  const aiConsent = JSON.stringify({ enabled: true });
  const aiShortTerm = JSON.stringify([{ role: "user", text: "riflessione privata intatta" }]);
  const aiLongTerm = JSON.stringify({ goalsAndStrategies: ["Strategia privata"] });
  const aiCheckins = JSON.stringify([{ id: "chk-1", mood: "calm" }]);
  const aiTrends = JSON.stringify([{ date: "2026-12-03", score: 8 }]);
  const legacyMissions = JSON.stringify([
    { id: "leg-m-7", title: "Vecchia Missione Legacy", status: "active" },
  ]);
  const legacyGoals = JSON.stringify([
    { id: "leg-g-7", title: "Vecchio Obiettivo Legacy", status: "active" },
  ]);
  const oldBackup = makeEnvelopeString({ revision: 5, planTitle: "Vecchio Backup Pre-Delete" });

  const backing = new Map<string, string>([
    [OPERATIONAL_STORAGE_KEY, makeEnvelopeString({ revision: 5, planTitle: "Vecchio Piano" })],
    [OPERATIONAL_BACKUP_KEY, oldBackup],
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
    [MEMORY_STORAGE_KEYS.growthGoals, legacyGoals],
    [MEMORY_STORAGE_KEYS.consent, aiConsent],
    [MEMORY_STORAGE_KEYS.shortTerm, aiShortTerm],
    [MEMORY_STORAGE_KEYS.longTerm, aiLongTerm],
    [MEMORY_STORAGE_KEYS.checkIns, aiCheckins],
    [MEMORY_STORAGE_KEYS.emotionalTrends, aiTrends],
  ]);

  const quotaTombAdapter: StorageAdapter = {
    name: "QuotaTombstoneBeforeVoluntaryWriteAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY) {
        throw makeDomLikeError("QuotaExceededError", "Tombstone write blocked", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const mock = createMockIdbFactory();
  const dbName = "c3c2bg_test_7";
  const mirror = new IndexedDbMirror({ dbName, idbFactory: mock.factory });
  const repo = new DataRepository(quotaTombAdapter, { idbMirror: mirror });

  const del = await repo.deleteOperationalDataAsync(true);
  assert.equal(del.deletedLocal, true);
  assert.equal(del.tombstonePersistedLocal, false);
  assert.equal(del.deletionGuardActive, true);

  // Riavvio: la guardia blocca migrazione legacy
  const restarted = new DataRepository(quotaTombAdapter, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });
  assert.deepEqual(restarted.loadSnapshot().missions, []);
  assert.deepEqual(restarted.loadSnapshot().growthGoals, []);

  // Scrittura volontaria esplicita di un nuovo piano
  const freshPlan = createPlan({
    declaredGoal: "Nuovo Piano Pulito Post-Delete",
    horizon: "daily",
    consentEnabled: false,
  });
  const saved = restarted.savePlans([freshPlan]);
  assert.equal(restarted.getLastWriteResult()?.ok, true);
  assert.equal(saved.plans.length, 1);
  assert.equal(saved.plans[0].declaredGoal, "Nuovo Piano Pulito Post-Delete");
  // Nessuna resurrezione di missioni/obiettivi legacy né del vecchio backup
  assert.deepEqual(saved.missions, []);
  assert.deepEqual(saved.growthGoals, []);
  assert.equal(backing.has(OPERATIONAL_DELETION_GUARD_KEY), false);

  await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);

  // Secondo riavvio: solo il nuovo piano volontario persiste
  const afterVoluntaryRestart = new DataRepository(quotaTombAdapter, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });
  const loadedAfter = afterVoluntaryRestart.loadSnapshot();
  assert.equal(loadedAfter.plans.length, 1);
  assert.equal(loadedAfter.plans[0].declaredGoal, "Nuovo Piano Pulito Post-Delete");
  assert.deepEqual(loadedAfter.missions, []);
  assert.deepEqual(loadedAfter.growthGoals, []);

  // Memoria personale AI e chiavi condivise mai alterate in nessuna fase
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.consent), aiConsent);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.shortTerm), aiShortTerm);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.longTerm), aiLongTerm);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.checkIns), aiCheckins);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.emotionalTrends), aiTrends);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.missions), legacyMissions);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.growthGoals), legacyGoals);
});

test("C3-C2b-G.9. Guardia di cancellazione corrotta o non leggibile blocca fail-closed load, recovery e migrazioni automatiche", async () => {
  const legacyMissions = JSON.stringify([
    { id: "leg-m-9", title: "Missione Legacy 9", status: "active" },
  ]);
  const { storage: corruptGuardStorage, backingMap: corruptGuardMap } = createMemoryWebStorage({
    [OPERATIONAL_DELETION_GUARD_KEY]: "{corrupt-guard",
    [OPERATIONAL_BACKUP_KEY]: makeEnvelopeString({ revision: 3, planTitle: "Backup 9" }),
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
  });

  const repoCorruptGuard = new DataRepository(corruptGuardStorage, { isolated: true });
  assert.equal(repoCorruptGuard.getDeletionGuardStatus(), "corrupted_guard");
  assert.deepEqual(repoCorruptGuard.loadSnapshot().plans, []);
  assert.deepEqual(repoCorruptGuard.loadSnapshot().missions, []);

  const recCorruptGuard = await repoCorruptGuard.recoverFromMirrorAsync();
  assert.equal(recCorruptGuard.ok, false);
  assert.equal(recCorruptGuard.status, "blocked_by_tombstone");
  assert.equal(recCorruptGuard.deletionGuardStatus, "corrupted_guard");
  assert.equal(corruptGuardMap.has(OPERATIONAL_STORAGE_KEY), false);

  // Scrittura automatica di migrazione bloccata fail-closed
  repoCorruptGuard.persistSnapshot(
    {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      revision: 1,
      plans: [createPlan({ declaredGoal: "Auto Migrazione Bloccata", horizon: "daily", consentEnabled: false })],
      missions: [],
      growthGoals: [],
      preferences: {},
    },
    "migration"
  );
  assert.equal(repoCorruptGuard.getLastWriteResult()?.ok, false);
  assert.equal(corruptGuardMap.has(OPERATIONAL_STORAGE_KEY), false);

  // Solo scrittura volontaria utente può ripartire da zero
  const savedVol = repoCorruptGuard.savePlans([
    createPlan({ declaredGoal: "Volontario Post Guard Corrotta", horizon: "daily", consentEnabled: false }),
  ]);
  assert.equal(repoCorruptGuard.getLastWriteResult()?.ok, true);
  assert.equal(savedVol.plans.length, 1);
  assert.deepEqual(savedVol.missions, []);
  assert.equal(corruptGuardMap.has(OPERATIONAL_DELETION_GUARD_KEY), false);
});

interface RestartSubprocessPayload {
  backingEntries: Array<[string, string]>;
  idbEntries?: Array<[string, string]>;
  disableIdb?: boolean;
  blockLocalTombstoneAndGuardWrite?: boolean;
  runRecoveryFirst?: boolean;
  runLoadFirst?: boolean;
}

interface RestartSubprocessOutput {
  syncAssessmentLevel: string;
  initialBootGateStatus: BootProtectionGateStatus;
  preLoadPlansCount: number | null;
  preLoadMissionsCount: number | null;
  preLoadGoalsCount: number | null;
  hasOperationalPrimaryAfterPreLoad: boolean | null;
  asyncAssessmentLevel: string;
  asyncDurableGuarantee: boolean;
  asyncPostRestartProtected: boolean;
  asyncRequiresExplicitUserDecision: boolean;
  recoveryStatus: string;
  recoveryBootGateStatus?: BootProtectionGateStatus;
  postRecoveryBootGateStatus: BootProtectionGateStatus;
  recoveryProtectionLevel?: string;
  recoveryDurableGuarantee?: boolean;
  plansCount: number;
  missionsCount: number;
  goalsCount: number;
  finalBootGateStatus: BootProtectionGateStatus;
  hasOperationalPrimaryKey: boolean;
  hasLocalTombstoneKey: boolean;
  hasLocalGuardKey: boolean;
}

function runFreshNodeProcessRestart(payload: RestartSubprocessPayload): RestartSubprocessOutput {
  const script = `
    import { DataRepository, OPERATIONAL_STORAGE_KEY, OPERATIONAL_TOMBSTONE_KEY, OPERATIONAL_DELETION_GUARD_KEY } from "./src/persistence/dataManagement.ts";
    import { ALLOWED_OPERATIONAL_IDB_KEY, ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY } from "./src/persistence/storageAdapters.ts";

    const payload = JSON.parse(process.env.AURA_RESTART_PAYLOAD || "{}");
    const backing = new Map(payload.backingEntries || []);
    const idbStore = new Map(payload.idbEntries || []);

    const adapter = {
      name: "SubprocessRestartStorage",
      isAvailable: () => true,
      getItem: (k) => backing.get(k) ?? null,
      setItem: (k, v) => {
        if (
          payload.blockLocalTombstoneAndGuardWrite &&
          (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY)
        ) {
          const err = new Error("Storage quota full");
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

    const customMirror = payload.disableIdb
      ? null
      : {
          getDbName: () => "subprocess_idb_mirror",
          getLastResult: () => null,
          isSupported: () => true,
          get: async (key) => {
            if (idbStore.has(key)) {
              return {
                ok: true,
                operation: "get",
                key,
                status: "succeeded",
                found: true,
                value: idbStore.get(key) ?? null,
              };
            }
            return {
              ok: true,
              operation: "get",
              key,
              status: "not_found",
              found: false,
              value: null,
            };
          },
          put: async (key, value) => {
            idbStore.set(key, value);
            return { ok: true, operation: "put", key, status: "succeeded" };
          },
          delete: async (key) => {
            idbStore.delete(key);
            return { ok: true, operation: "delete", key, status: "succeeded" };
          },
        };

    const repo = new DataRepository(adapter, { idbMirror: customMirror });
    const syncAssess = repo.getDeletionProtectionAssessment();
    const initialBootGateStatus = repo.getBootProtectionGateStatus();

    let preLoadSnap = null;
    let hasOperationalPrimaryAfterPreLoad = null;
    if (payload.runLoadFirst) {
      preLoadSnap = repo.loadSnapshot();
      hasOperationalPrimaryAfterPreLoad = backing.has(OPERATIONAL_STORAGE_KEY);
    }
    const asyncAssess = await repo.assessDeletionProtectionAsync();
    const rec = await repo.recoverFromMirrorAsync();
    const postRecoveryBootGateStatus = repo.getBootProtectionGateStatus();
    const finalSnap = payload.runRecoveryFirst || !preLoadSnap ? repo.loadSnapshot() : repo.loadSnapshot();
    const finalBootGateStatus = repo.getBootProtectionGateStatus();

    const out = {
      syncAssessmentLevel: syncAssess.level,
      initialBootGateStatus,
      preLoadPlansCount: preLoadSnap ? preLoadSnap.plans.length : null,
      preLoadMissionsCount: preLoadSnap ? preLoadSnap.missions.length : null,
      preLoadGoalsCount: preLoadSnap ? preLoadSnap.growthGoals.length : null,
      hasOperationalPrimaryAfterPreLoad,
      asyncAssessmentLevel: asyncAssess.level,
      asyncDurableGuarantee: asyncAssess.durableGuarantee,
      asyncPostRestartProtected: asyncAssess.postRestartProtected,
      asyncRequiresExplicitUserDecision: asyncAssess.requiresExplicitUserDecision,
      recoveryStatus: rec.status,
      recoveryBootGateStatus: rec.bootGateStatus,
      postRecoveryBootGateStatus,
      recoveryProtectionLevel: rec.protectionLevel,
      recoveryDurableGuarantee: rec.durableGuarantee,
      plansCount: finalSnap.plans.length,
      missionsCount: finalSnap.missions.length,
      goalsCount: finalSnap.growthGoals.length,
      finalBootGateStatus,
      hasOperationalPrimaryKey: backing.has(OPERATIONAL_STORAGE_KEY),
      hasLocalTombstoneKey: backing.has(OPERATIONAL_TOMBSTONE_KEY),
      hasLocalGuardKey: backing.has(OPERATIONAL_DELETION_GUARD_KEY),
    };
    process.stdout.write(JSON.stringify(out));
  `;

  const res = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      cwd: process.cwd(),
      encoding: "utf8",
      env: {
        ...process.env,
        AURA_RESTART_PAYLOAD: JSON.stringify(payload),
      },
    }
  );
  assert.equal(
    res.status,
    0,
    `Subprocess restart check failed (status=${res.status}): stderr=${res.stderr}`
  );
  return JSON.parse(res.stdout.trim()) as RestartSubprocessOutput;
}

test("C3-C2b-H.1. State machine della protezione distingue none, runtime_only, local_persistent, indexeddb_persistent, dual_persistent, protection_unavailable e protection_corrupted", async () => {
  // 1. none (stato iniziale pulito)
  const { storage: cleanStorage } = createMemoryWebStorage();
  const repoClean = new DataRepository(cleanStorage, { isolated: true });
  const aNone = await repoClean.assessDeletionProtectionAsync();
  assert.equal(aNone.level, "none");
  assert.equal(aNone.durableGuarantee, false);
  assert.equal(aNone.postRestartProtected, false);
  assert.equal(aNone.requiresExplicitUserDecision, false);

  // 2. dual_persistent (tombstone locale + tombstone IndexedDB)
  const mockDual = createMockIdbFactory();
  const { storage: dualStorage } = createMemoryWebStorage();
  const repoDual = new DataRepository(dualStorage, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bh_state_dual", idbFactory: mockDual.factory }),
  });
  repoDual.savePlans([createPlan({ declaredGoal: "Dual", horizon: "daily", consentEnabled: false })]);
  const delDual = await repoDual.deleteOperationalDataAsync(true);
  assert.equal(delDual.protectionLevel, "dual_persistent");
  assert.equal(delDual.durableGuarantee, true);
  assert.equal(delDual.postRestartProtected, true);
  assert.equal(delDual.requiresExplicitUserDecision, false);
  assert.equal((await repoDual.assessDeletionProtectionAsync()).level, "dual_persistent");

  // 3. local_persistent (tombstone locale ok, IDB disabilitato)
  const { storage: localStorageOnly } = createMemoryWebStorage();
  const repoLocalOnly = new DataRepository(localStorageOnly, { idbMirror: null });
  const delLocalOnly = await repoLocalOnly.deleteOperationalDataAsync(true);
  assert.equal(delLocalOnly.protectionLevel, "local_persistent");
  assert.equal(delLocalOnly.durableGuarantee, true);
  assert.equal(delLocalOnly.postRestartProtected, true);
  assert.equal(repoLocalOnly.getDeletionProtectionAssessment().level, "local_persistent");

  // 4. indexeddb_persistent (tombstone IDB valido, storage locale privo di marker)
  const mockIdbOnly = createMockIdbFactory();
  mockIdbOnly.stores.set(
    "c3c2bh_state_idbonly",
    new Map([
      [ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY, makeTombstoneString({ deletedRevision: 3 })],
    ])
  );
  const { storage: emptyLocal } = createMemoryWebStorage();
  const repoIdbOnly = new DataRepository(emptyLocal, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bh_state_idbonly", idbFactory: mockIdbOnly.factory }),
  });
  const aIdbOnly = await repoIdbOnly.assessDeletionProtectionAsync();
  assert.equal(aIdbOnly.level, "indexeddb_persistent");
  assert.equal(aIdbOnly.durableGuarantee, true);
  assert.equal(aIdbOnly.postRestartProtected, true);
  assert.equal(aIdbOnly.indexedDbPersistentVerified, true);
  assert.equal(aIdbOnly.localPersistentVerified, false);

  // 5. runtime_only (tutti i supporti durevoli falliscono dopo delete)
  const rtBacking = new Map<string, string>();
  const rtAdapter: StorageAdapter = {
    name: "QuotaRuntimeOnlyAdapter",
    isAvailable: () => true,
    getItem: (k) => rtBacking.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY) {
        throw makeDomLikeError("QuotaExceededError", "No durable local quota", 22);
      }
      rtBacking.set(k, v);
    },
    removeItem: (k) => {
      rtBacking.delete(k);
    },
    keys: () => Array.from(rtBacking.keys()),
  };
  const repoRt = new DataRepository(rtAdapter, { idbMirror: null });
  const delRt = await repoRt.deleteOperationalDataAsync(true);
  assert.equal(delRt.protectionLevel, "runtime_only");
  assert.equal(delRt.durableGuarantee, false);
  assert.equal(delRt.postRestartProtected, false);
  assert.equal(delRt.requiresExplicitUserDecision, true);
  assert.equal(delRt.protectionAssessment?.protectionUnavailable, true);

  // 6. protection_corrupted
  const { storage: corruptStorage } = createMemoryWebStorage({
    [OPERATIONAL_TOMBSTONE_KEY]: "{broken-json",
  });
  const repoCorrupt = new DataRepository(corruptStorage, { isolated: true });
  const aCorrupt = repoCorrupt.getDeletionProtectionAssessment();
  assert.equal(aCorrupt.level, "protection_corrupted");
  assert.equal(aCorrupt.corrupted, true);
  assert.equal(aCorrupt.durableGuarantee, false);
  assert.equal(aCorrupt.requiresExplicitUserDecision, true);

  // 7. protection_unavailable (SecurityError su lettura protezione locale)
  const unavailAdapter: StorageAdapter = {
    name: "UnavailProtectionAdapter",
    isAvailable: () => false,
    getItem: () => {
      throw makeDomLikeError("SecurityError", "Blocked", 18);
    },
    setItem: () => {
      throw makeDomLikeError("SecurityError", "Blocked", 18);
    },
    removeItem: () => {
      throw makeDomLikeError("SecurityError", "Blocked", 18);
    },
    keys: () => [],
  };
  const repoUnavail = new DataRepository(unavailAdapter, { idbMirror: null });
  const aUnavail = repoUnavail.getDeletionProtectionAssessment();
  assert.equal(aUnavail.level, "protection_unavailable");
  assert.equal(aUnavail.protectionUnavailable, true);
  assert.equal(aUnavail.durableGuarantee, false);
  assert.equal(aUnavail.requiresExplicitUserDecision, true);
});

test("C3-C2b-H.2. Cancellazione senza alcun supporto durevole dichiara runtime_only, non mente su persistenza post-riavvio e blocca la sessione corrente", async () => {
  const failingIdb = createMockIdbFactory({
    txError: (_idx, op) =>
      op === "put" ? makeDomLikeError("QuotaExceededError", "IDB quota exceeded", 22) : null,
  });
  const legacyMissions = JSON.stringify([
    { id: "h2-m1", title: "Missione Legacy H2", status: "active" },
  ]);
  const backing = new Map<string, string>([
    [OPERATIONAL_STORAGE_KEY, makeEnvelopeString({ revision: 2, planTitle: "Piano H2" })],
    [PLANS_STORAGE_KEY, JSON.stringify([{ id: "h2-p", title: "Leg", declaredGoal: "Leg", tasks: [] }])],
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
  ]);

  const adapter: StorageAdapter = {
    name: "NoDurableDeleteAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY) {
        throw makeDomLikeError("QuotaExceededError", "Local storage full", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(adapter, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bh_test_2", idbFactory: failingIdb.factory }),
  });

  const del = await repo.deleteOperationalDataAsync(true);
  assert.equal(del.ok, false);
  assert.equal(del.status, "partial_failure");
  assert.equal(del.deletedLocal, true);
  assert.equal(del.tombstonePersistedLocal, false);
  assert.equal(del.deletionGuardPersistedLocal, false);
  assert.equal(del.tombstonePersistedMirror, false);
  assert.equal(del.protectionLevel, "runtime_only");
  assert.equal(del.durableGuarantee, false);
  assert.equal(del.postRestartProtected, false);
  assert.equal(del.requiresExplicitUserDecision, true);
  assert.equal(del.protectionAssessment?.runtimeBlocked, true);

  // Nella stessa sessione JS, la WeakMap / memoria di sessione blocca comunque qualsiasi resurrezione
  assert.deepEqual(repo.loadSnapshot().plans, []);
  assert.deepEqual(repo.loadSnapshot().missions, []);
  const recSameSession = await repo.recoverFromMirrorAsync();
  assert.equal(recSameSession.status, "blocked_by_tombstone");
  assert.equal(recSameSession.protectionLevel, "runtime_only");
  assert.equal(recSameSession.durableGuarantee, false);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.missions), legacyMissions);
});

test("C3-C2b-H.3. Riavvio reale in processo Node separato (perdita WeakMap) dopo runtime_only dimostra assenza di falsa garanzia persistente", async () => {
  // Simulazione reale cross-processo: Sessione 1 elimina con tutti i supporti durevoli indisponibili,
  // poi terminazione completa e nuovo processo Node tramite child_process.spawnSync (WeakMap persa).
  const legacyMissions = JSON.stringify([
    { id: "h3-m1", title: "Missione Condivisa H3", status: "active" },
  ]);
  const backing = new Map<string, string>([
    [OPERATIONAL_STORAGE_KEY, makeEnvelopeString({ revision: 3, planTitle: "Piano H3" })],
    [PLANS_STORAGE_KEY, JSON.stringify([{ id: "h3-p", title: "Leg", declaredGoal: "Leg", tasks: [] }])],
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
  ]);

  const adapter: StorageAdapter = {
    name: "Session1RuntimeOnlyAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY) {
        throw makeDomLikeError("QuotaExceededError", "No space", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repoSession1 = new DataRepository(adapter, { idbMirror: null });
  const del1 = await repoSession1.deleteOperationalDataAsync(true);
  // Sessione 1 NON deve aver mentito dichiarando una protezione persistente
  assert.equal(del1.protectionLevel, "runtime_only");
  assert.equal(del1.durableGuarantee, false);
  assert.equal(del1.postRestartProtected, false);
  assert.equal(backing.has(PLANS_STORAGE_KEY), false);
  assert.equal(backing.has(OPERATIONAL_TOMBSTONE_KEY), false);
  assert.equal(backing.has(OPERATIONAL_DELETION_GUARD_KEY), false);
  // La chiave condivisa AI Memory NON è stata cancellata
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.missions), legacyMissions);

  // Nuovo processo JS reale (WeakMap completamente azzerata dalla terminazione V8)
  const restartOut = runFreshNodeProcessRestart({
    backingEntries: Array.from(backing.entries()),
    disableIdb: true,
    blockLocalTombstoneAndGuardWrite: true,
  });
  // Il nuovo processo verifica esplicitamente l'assenza di marker durevoli prima del riavvio:
  assert.equal(restartOut.syncAssessmentLevel, "none");
  assert.equal(restartOut.asyncAssessmentLevel, "none");
  assert.equal(restartOut.asyncDurableGuarantee, false);
  assert.equal(restartOut.asyncPostRestartProtected, false);
  assert.equal(restartOut.hasLocalTombstoneKey, false);
  assert.equal(restartOut.hasLocalGuardKey, false);
  // Confine fisico reale: aura_planning_v1_plans è stato eliminato definitivamente in Sessione 1,
  // mentre la chiave condivisa aura.memory.missions.v1 non può essere cancellata e (senza alcun marker durevole)
  // risulta indistinguibile da una prima sessione non ancora migrata — motivo per cui Sessione 1 ha restituito runtime_only/durableGuarantee=false.
  assert.equal(restartOut.plansCount, 0);
  assert.equal(restartOut.missionsCount, 1);
});

test("C3-C2b-H.4. Riavvio reale in processo Node separato con fallback persistente OPERATIONAL_DELETION_GUARD_KEY (local_persistent) blocca resurrezione legacy", async () => {
  const legacyMissions = JSON.stringify([
    { id: "h4-m1", title: "Missione Legacy H4", status: "active" },
  ]);
  const legacyGoals = JSON.stringify([
    { id: "h4-g1", title: "Obiettivo Legacy H4", status: "active" },
  ]);
  const backing = new Map<string, string>([
    [OPERATIONAL_STORAGE_KEY, makeEnvelopeString({ revision: 2, planTitle: "Piano H4" })],
    [PLANS_STORAGE_KEY, JSON.stringify([{ id: "h4-p", title: "Leg", declaredGoal: "Leg", tasks: [] }])],
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
    [MEMORY_STORAGE_KEYS.growthGoals, legacyGoals],
  ]);

  const adapter: StorageAdapter = {
    name: "GuardFallbackOnlyAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY) {
        throw makeDomLikeError("QuotaExceededError", "Tombstone key blocked", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repoSession1 = new DataRepository(adapter, { idbMirror: null });
  const del = await repoSession1.deleteOperationalDataAsync(true);
  assert.equal(del.deletedLocal, true);
  assert.equal(del.tombstonePersistedLocal, false);
  assert.equal(del.deletionGuardPersistedLocal, true);
  assert.equal(del.protectionLevel, "local_persistent");
  assert.equal(del.durableGuarantee, true);
  assert.equal(del.postRestartProtected, true);
  assert.equal(del.requiresExplicitUserDecision, false);
  assert.ok(backing.has(OPERATIONAL_DELETION_GUARD_KEY));

  // Nuovo processo JS reale (WeakMap runtime persa, sopravvive SOLO OPERATIONAL_DELETION_GUARD_KEY su storage)
  const restartOut = runFreshNodeProcessRestart({
    backingEntries: Array.from(backing.entries()),
    disableIdb: true,
    runLoadFirst: true,
  });
  assert.equal(restartOut.syncAssessmentLevel, "local_persistent");
  assert.equal(restartOut.asyncAssessmentLevel, "local_persistent");
  assert.equal(restartOut.asyncDurableGuarantee, true);
  assert.equal(restartOut.asyncPostRestartProtected, true);
  assert.equal(restartOut.recoveryStatus, "blocked_by_tombstone");
  assert.equal(restartOut.recoveryProtectionLevel, "local_persistent");
  assert.equal(restartOut.plansCount, 0);
  assert.equal(restartOut.missionsCount, 0);
  assert.equal(restartOut.goalsCount, 0);
  assert.equal(restartOut.hasOperationalPrimaryKey, false);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.missions), legacyMissions);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.growthGoals), legacyGoals);
});

test("C3-C2b-H.5. Riavvio reale in processo Node separato con solo tombstone IndexedDB (indexeddb_persistent) blocca dati stale e ripara protezione locale", async () => {
  const legacyMissions = JSON.stringify([
    { id: "h5-m1", title: "Missione Legacy H5", status: "active" },
  ]);
  const mock = createMockIdbFactory();
  const dbName = "c3c2bh_test_5";
  const staleIdbSnapshot = makeEnvelopeString({ revision: 3, planTitle: "Stale IDB H5" });

  // Sessione 1: tombstone e guard falliscono in locale, ma tombstone IDB riesce
  const backing = new Map<string, string>([
    [OPERATIONAL_STORAGE_KEY, staleIdbSnapshot],
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
  ]);
  const quotaLocalAdapter: StorageAdapter = {
    name: "IdbOnlyPersistenceAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY) {
        throw makeDomLikeError("QuotaExceededError", "Local storage full", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const mirror1 = new IndexedDbMirror({ dbName, idbFactory: mock.factory });
  const repo1 = new DataRepository(quotaLocalAdapter, { idbMirror: mirror1 });
  const del = await repo1.deleteOperationalDataAsync(true);
  assert.equal(del.deletedLocal, true);
  assert.equal(del.tombstonePersistedLocal, false);
  assert.equal(del.deletionGuardPersistedLocal, false);
  assert.equal(del.tombstonePersistedMirror, true);
  assert.equal(del.protectionLevel, "indexeddb_persistent");
  assert.equal(del.durableGuarantee, true);
  assert.equal(del.postRestartProtected, true);

  // Rimettiamo anche un vecchio dato stale in IDB per verificare che non resusciti nel nuovo processo
  const idbSnapshot = mock.stores.get(dbName)!;
  idbSnapshot.set(ALLOWED_OPERATIONAL_IDB_KEY, staleIdbSnapshot);

  // Nuovo processo JS reale (WeakMap persa, localStorage ripristinato ma scrivibile adesso -> riparazione automatica!)
  const restartOut = runFreshNodeProcessRestart({
    backingEntries: Array.from(backing.entries()),
    idbEntries: Array.from(idbSnapshot.entries()).map(([k, v]) => [k, String(v)]),
    disableIdb: false,
    runRecoveryFirst: true,
  });
  assert.equal(restartOut.syncAssessmentLevel, "none");
  assert.equal(restartOut.asyncAssessmentLevel, "indexeddb_persistent");
  assert.equal(restartOut.asyncDurableGuarantee, true);
  assert.equal(restartOut.asyncPostRestartProtected, true);
  assert.equal(restartOut.recoveryStatus, "blocked_by_tombstone");
  assert.equal(restartOut.recoveryProtectionLevel, "dual_persistent");
  assert.equal(restartOut.recoveryDurableGuarantee, true);
  assert.equal(restartOut.plansCount, 0);
  assert.equal(restartOut.missionsCount, 0);
  assert.equal(restartOut.hasOperationalPrimaryKey, false);
  assert.equal(restartOut.hasLocalTombstoneKey, true);
});

test("C3-C2b-H.6. Doppia persistenza dual_persistent garantisce protezione completa attraverso riavvio reale in processo Node separato", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bh_test_6";
  const legacyMissions = JSON.stringify([
    { id: "h6-m1", title: "Missione Legacy H6", status: "active" },
  ]);
  const { storage, backingMap } = createMemoryWebStorage({
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
  });
  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  repo.savePlans([createPlan({ declaredGoal: "Dual Persist H6", horizon: "weekly", consentEnabled: false })]);
  await new IndexedDbMirror({ dbName, idbFactory: mock.factory }).get(ALLOWED_OPERATIONAL_IDB_KEY);

  const del = await repo.deleteOperationalDataAsync(true);
  assert.equal(del.ok, true);
  assert.equal(del.status, "completed");
  assert.equal(del.protectionLevel, "dual_persistent");
  assert.equal(del.durableGuarantee, true);
  assert.equal(del.postRestartProtected, true);
  assert.equal(del.requiresExplicitUserDecision, false);

  const idbEntries = Array.from((mock.stores.get(dbName) ?? new Map()).entries()).map(
    ([k, v]) => [k, String(v)] as [string, string]
  );

  const restartOut = runFreshNodeProcessRestart({
    backingEntries: Array.from(backingMap.entries()),
    idbEntries,
    disableIdb: false,
    runLoadFirst: true,
  });
  assert.equal(restartOut.syncAssessmentLevel, "local_persistent");
  assert.equal(restartOut.asyncAssessmentLevel, "dual_persistent");
  assert.equal(restartOut.asyncDurableGuarantee, true);
  assert.equal(restartOut.asyncPostRestartProtected, true);
  assert.equal(restartOut.recoveryStatus, "blocked_by_tombstone");
  assert.equal(restartOut.recoveryProtectionLevel, "dual_persistent");
  assert.equal(restartOut.plansCount, 0);
  assert.equal(restartOut.missionsCount, 0);
  assert.equal(restartOut.hasLocalTombstoneKey, true);
});

test("C3-C2b-H.7. Verifica readback su StorageAdapter silenzioso (setItem non lancia ma non salva): impedisce falsi positivi di persistenza", async () => {
  // Caso A: adapter che ignora silenziosamente setItem su tombstone e guard senza lanciare eccezioni
  const backingA = new Map<string, string>([
    [OPERATIONAL_STORAGE_KEY, makeEnvelopeString({ revision: 1, planTitle: "Silent Drop A" })],
  ]);
  const silentDropPreDeleteAdapter: StorageAdapter = {
    name: "SilentDropTombstoneAdapter",
    isAvailable: () => true,
    getItem: (k) => backingA.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY) {
        // Simula silent drop senza eccezione
        return;
      }
      backingA.set(k, v);
    },
    removeItem: (k) => {
      backingA.delete(k);
    },
    keys: () => Array.from(backingA.keys()),
  };

  const repoA = new DataRepository(silentDropPreDeleteAdapter, { idbMirror: null });
  // deleteOperationalData(true) NON deve mai restituire true quando readback fallisce!
  assert.equal(repoA.deleteOperationalData(true), false);
  const delA = await repoA.deleteOperationalDataAsync(true);
  assert.equal(delA.ok, false);
  assert.equal(delA.tombstonePersistedLocal, false);
  assert.equal(delA.localProtectionPersisted, false);
  assert.equal(delA.protectionLevel, "protection_unavailable");
  assert.equal(delA.durableGuarantee, false);
  assert.equal(delA.requiresExplicitUserDecision, true);

  // Caso B: QuotaExceededError pre-delete + rimozione dati + post-delete setItem su tombstone/guard silenziosamente scartato
  const backingB = new Map<string, string>([
    [OPERATIONAL_STORAGE_KEY, makeEnvelopeString({ revision: 2, planTitle: "Silent Drop B" })],
  ]);
  let quotaAttempted = false;
  const silentDropPostDeleteAdapter: StorageAdapter = {
    name: "SilentDropPostDeleteAdapter",
    isAvailable: () => true,
    getItem: (k) => backingB.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY) {
        if (!quotaAttempted) {
          quotaAttempted = true;
          throw makeDomLikeError("QuotaExceededError", "Initial quota exceeded", 22);
        }
        // Dopo delete, silent-drop: non lancia ma non scrive nulla!
        return;
      }
      backingB.set(k, v);
    },
    removeItem: (k) => {
      backingB.delete(k);
    },
    keys: () => Array.from(backingB.keys()),
  };

  const repoB = new DataRepository(silentDropPostDeleteAdapter, { idbMirror: null });
  const delB = await repoB.deleteOperationalDataAsync(true);
  assert.equal(delB.ok, false);
  assert.equal(delB.status, "partial_failure");
  assert.equal(delB.deletedLocal, true);
  assert.equal(delB.tombstonePersistedLocal, false);
  assert.equal(delB.deletionGuardPersistedLocal, false);
  assert.equal(delB.localProtectionPersisted, false);
  assert.equal(delB.protectionLevel, "runtime_only");
  assert.equal(delB.durableGuarantee, false);
  assert.equal(delB.postRestartProtected, false);
});

test("C3-C2b-H.8. Tombstone o guardia corrotta bloccano fail-closed anche dopo riavvio reale in processo Node separato (protection_corrupted)", async () => {
  const legacyMissions = JSON.stringify([
    { id: "h8-m1", title: "Missione Legacy H8", status: "active" },
  ]);
  const oldBackup = makeEnvelopeString({ revision: 4, planTitle: "Backup H8" });
  const corruptGuardStorageEntries: Array<[string, string]> = [
    [OPERATIONAL_DELETION_GUARD_KEY, "{not-a-valid-guard}"],
    [OPERATIONAL_BACKUP_KEY, oldBackup],
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
  ];

  const restartOut = runFreshNodeProcessRestart({
    backingEntries: corruptGuardStorageEntries,
    idbEntries: [
      [ALLOWED_OPERATIONAL_IDB_KEY, makeEnvelopeString({ revision: 5, planTitle: "IDB H8" })],
    ],
    disableIdb: false,
    runLoadFirst: true,
  });

  assert.equal(restartOut.syncAssessmentLevel, "protection_corrupted");
  assert.equal(restartOut.asyncAssessmentLevel, "protection_corrupted");
  assert.equal(restartOut.asyncDurableGuarantee, false);
  assert.equal(restartOut.asyncRequiresExplicitUserDecision, true);
  assert.equal(restartOut.recoveryStatus, "blocked_by_tombstone");
  assert.equal(restartOut.recoveryProtectionLevel, "protection_corrupted");
  assert.equal(restartOut.plansCount, 0);
  assert.equal(restartOut.missionsCount, 0);
  assert.equal(restartOut.hasOperationalPrimaryKey, false);
});

test("C3-C2b-H.9. Protezione locale non leggibile (SecurityError) classificata protection_unavailable e fail-closed senza recovery da backup/IDB", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bh_test_9";
  mock.stores.set(
    dbName,
    new Map([[ALLOWED_OPERATIONAL_IDB_KEY, makeEnvelopeString({ revision: 4, planTitle: "IDB H9" })]])
  );
  const backing = new Map<string, string>([
    [OPERATIONAL_BACKUP_KEY, makeEnvelopeString({ revision: 4, planTitle: "Backup H9" })],
    [MEMORY_STORAGE_KEYS.missions, JSON.stringify([{ id: "m9", title: "Leg", status: "active" }])],
  ]);

  const secGuardAdapter: StorageAdapter = {
    name: "SecurityGuardReadAdapter",
    isAvailable: () => true,
    getItem: (k) => {
      if (k === OPERATIONAL_DELETION_GUARD_KEY) {
        throw makeDomLikeError("SecurityError", "Guard read blocked", 18);
      }
      return backing.get(k) ?? null;
    },
    setItem: (k, v) => {
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(secGuardAdapter, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  const assess = await repo.assessDeletionProtectionAsync();
  assert.equal(assess.level, "protection_unavailable");
  assert.equal(assess.protectionUnavailable, true);
  assert.equal(assess.durableGuarantee, false);
  assert.equal(assess.requiresExplicitUserDecision, true);

  assert.deepEqual(repo.loadSnapshot().plans, []);
  assert.deepEqual(repo.loadSnapshot().missions, []);

  const rec = await repo.recoverFromMirrorAsync();
  assert.equal(rec.ok, false);
  assert.equal(rec.applied, false);
  assert.equal(rec.status, "blocked_by_tombstone");
  assert.equal(rec.protectionLevel, "protection_unavailable");
  assert.equal(backing.has(OPERATIONAL_STORAGE_KEY), false);
});

test("C3-C2b-H.10. loadSnapshot() con chiavi legacy fallisce fail-closed se persistSnapshot('migration') non riesce a scrivere su storage", () => {
  const backing = new Map<string, string>([
    [PLANS_STORAGE_KEY, JSON.stringify([{ id: "h10-p", title: "Legacy", declaredGoal: "G", tasks: [] }])],
    [MEMORY_STORAGE_KEYS.missions, JSON.stringify([{ id: "h10-m", title: "Legacy M", status: "active" }])],
  ]);
  const readOnlyPrimaryAdapter: StorageAdapter = {
    name: "QuotaFailMigrationAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_STORAGE_KEY) {
        throw makeDomLikeError("QuotaExceededError", "Cannot persist migrated snapshot", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(readOnlyPrimaryAdapter, { isolated: true });
  const loaded = repo.loadSnapshot();
  assert.equal(repo.getLastWriteResult()?.ok, false);
  assert.equal(repo.getLastWriteResult()?.errorCode, "QUOTA_EXCEEDED");
  // Fail-closed: non espone uno snapshot migrato in memoria ma non persistito
  assert.deepEqual(loaded.plans, []);
  assert.deepEqual(loaded.missions, []);
  assert.equal(backing.has(OPERATIONAL_STORAGE_KEY), false);
});

test("C3-C2b-H.11. Sequenza boot inversa (loadSnapshot prima di recoverFromMirrorAsync) con solo tombstone IDB blocca a priori senza migrare legacy (C3-C2b-I)", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bh_test_11";
  const legacyMissions = JSON.stringify([
    { id: "h11-m1", title: "Missione Condivisa H11", status: "active" },
  ]);
  const pastTombstone = makeTombstoneString({
    deletedRevision: 1,
    deletedAt: "2020-01-01T00:00:00.000Z",
  });
  mock.stores.set(dbName, new Map([[ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY, pastTombstone]]));

  // Storage locale privo di tombstone/guard (simulando perdita locale), ma con chiave legacy condivisa
  const { storage, backingMap } = createMemoryWebStorage({
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
  });

  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  // 1. Prima che IndexedDB finisca la verifica asincrona, il gate blocca fail-closed loadSnapshot():
  //    nessuna auto-migrazione legacy né scrittura su OPERATIONAL_STORAGE_KEY/BACKUP_KEY.
  assert.equal(repo.getBootProtectionGateStatus(), "protection_unknown");
  const bootSyncSnap = repo.loadSnapshot();
  assert.equal(bootSyncSnap.missions.length, 0);
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
  assert.equal(backingMap.has(OPERATIONAL_BACKUP_KEY), false);

  // 2. recoverFromMirrorAsync() rileva il tombstone in IndexedDB, mantiene blocked_by_tombstone
  //    e ripara il tombstone locale senza toccare AI Memory.
  const rec = await repo.recoverFromMirrorAsync();
  assert.equal(rec.ok, true);
  assert.equal(rec.applied, false);
  assert.equal(rec.status, "blocked_by_tombstone");
  assert.equal(rec.bootGateStatus, "blocked_by_tombstone");
  assert.equal(rec.protectionLevel, "dual_persistent");
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
  assert.equal(backingMap.has(OPERATIONAL_BACKUP_KEY), false);
  assert.ok(backingMap.has(OPERATIONAL_TOMBSTONE_KEY));
  assert.equal(repo.getBootProtectionGateStatus(), "blocked_by_tombstone");
  assert.deepEqual(repo.loadSnapshot().missions, []);
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.missions), legacyMissions);
});

test("C3-C2b-H.12. Riparazione tombstone locale in recoverFromMirrorAsync sotto quota locale attiva fallback guard e conserva indexeddb_persistent", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bh_test_12";
  mock.stores.set(
    dbName,
    new Map([[ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY, makeTombstoneString({ deletedRevision: 4 })]])
  );

  const backing = new Map<string, string>();
  const noLocalRepairAdapter: StorageAdapter = {
    name: "NoLocalTombstoneRepairAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY) {
        throw makeDomLikeError("QuotaExceededError", "No local quota for repair", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(noLocalRepairAdapter, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  const rec = await repo.recoverFromMirrorAsync();
  assert.equal(rec.ok, true);
  assert.equal(rec.status, "blocked_by_tombstone");
  assert.equal(rec.protectionLevel, "indexeddb_persistent");
  assert.equal(rec.durableGuarantee, true);
  assert.equal(repo.getDeletionGuardStatus(), "active_runtime_guard");
  assert.deepEqual(repo.loadSnapshot().plans, []);
});

test("C3-C2b-H.13. Decisione volontaria utente dopo protezione runtime_only o corrupted riparte pulita senza resuscitare legacy né toccare AI Memory", async () => {
  const aiConsent = JSON.stringify({ enabled: true });
  const aiShortTerm = JSON.stringify([{ role: "user", text: "memoria AI protetta H13" }]);
  const aiLongTerm = JSON.stringify({ goalsAndStrategies: ["Obiettivo AI protetto"] });
  const aiCheckins = JSON.stringify([{ id: "c13", mood: "focused" }]);
  const aiTrends = JSON.stringify([{ date: "2026-12-03", score: 9 }]);
  const legacyMissions = JSON.stringify([
    { id: "h13-m-leg", title: "Missione Legacy H13", status: "active" },
  ]);
  const legacyGoals = JSON.stringify([
    { id: "h13-g-leg", title: "Goal Legacy H13", status: "active" },
  ]);

  let rejectDurableMarkers = true;
  const backing = new Map<string, string>([
    [OPERATIONAL_STORAGE_KEY, makeEnvelopeString({ revision: 2, planTitle: "Vecchio H13" })],
    [MEMORY_STORAGE_KEYS.missions, legacyMissions],
    [MEMORY_STORAGE_KEYS.growthGoals, legacyGoals],
    [MEMORY_STORAGE_KEYS.consent, aiConsent],
    [MEMORY_STORAGE_KEYS.shortTerm, aiShortTerm],
    [MEMORY_STORAGE_KEYS.longTerm, aiLongTerm],
    [MEMORY_STORAGE_KEYS.checkIns, aiCheckins],
    [MEMORY_STORAGE_KEYS.emotionalTrends, aiTrends],
  ]);

  const adapter: StorageAdapter = {
    name: "RecoverableQuotaAdapter",
    isAvailable: () => true,
    getItem: (k) => backing.get(k) ?? null,
    setItem: (k, v) => {
      if (rejectDurableMarkers && (k === OPERATIONAL_TOMBSTONE_KEY || k === OPERATIONAL_DELETION_GUARD_KEY)) {
        throw makeDomLikeError("QuotaExceededError", "No space for tombstone", 22);
      }
      backing.set(k, v);
    },
    removeItem: (k) => {
      backing.delete(k);
    },
    keys: () => Array.from(backing.keys()),
  };

  const repo = new DataRepository(adapter, { idbMirror: null });
  const del = await repo.deleteOperationalDataAsync(true);
  assert.equal(del.protectionLevel, "runtime_only");
  assert.equal(del.requiresExplicitUserDecision, true);

  // Scrittura volontaria esplicita dell'utente riparte da zero
  rejectDurableMarkers = false;
  const saved = repo.savePlans([
    createPlan({ declaredGoal: "Nuovo Piano Volontario H13", horizon: "daily", consentEnabled: false }),
  ]);
  assert.equal(repo.getLastWriteResult()?.ok, true);
  assert.equal(saved.plans.length, 1);
  assert.equal(saved.plans[0].declaredGoal, "Nuovo Piano Volontario H13");
  assert.deepEqual(saved.missions, []);
  assert.deepEqual(saved.growthGoals, []);
  assert.equal(repo.getDeletionProtectionAssessment().level, "none");

  // AI memory e chiavi condivise intatte
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.consent), aiConsent);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.shortTerm), aiShortTerm);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.longTerm), aiLongTerm);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.checkIns), aiCheckins);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.emotionalTrends), aiTrends);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.missions), legacyMissions);
  assert.equal(backing.get(MEMORY_STORAGE_KEYS.growthGoals), legacyGoals);
});

test("C3-C2b-H.14. Snapshot operativo vuoto NON fabbrica tombstone ma mantiene completo isolamento chiavi AI Memory e IndexedDB", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bh_test_14";
  const mirror = new IndexedDbMirror({ dbName, idbFactory: mock.factory });
  const aiConsent = JSON.stringify({ enabled: true });
  const aiShortTerm = JSON.stringify([{ role: "user", content: "privato H14" }]);
  const { storage, backingMap } = createMemoryWebStorage({
    [MEMORY_STORAGE_KEYS.consent]: aiConsent,
    [MEMORY_STORAGE_KEYS.shortTerm]: aiShortTerm,
  });

  const repo = new DataRepository(storage, { idbMirror: mirror });
  repo.persistSnapshot(
    {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt: new Date().toISOString(),
      revision: 1,
      legacyMigrationCompleted: true,
      plans: [],
      missions: [],
      growthGoals: [],
      preferences: {},
    },
    "user"
  );
  await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);

  // Nessun tombstone fabbricato da uno snapshot vuoto
  const assess = await repo.assessDeletionProtectionAsync();
  assert.equal(assess.level, "none");
  assert.equal(assess.runtimeBlocked, false);
  assert.equal(backingMap.has(OPERATIONAL_TOMBSTONE_KEY), false);

  // Solo chiavi operative in IndexedDB, nessuna chiave AI
  for (const op of mock.touchedKeys) {
    assert.ok(
      op.key === ALLOWED_OPERATIONAL_IDB_KEY || op.key === ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
      `Chiave inattesa toccata in IndexedDB: ${op.key}`
    );
  }
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.consent), aiConsent);
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.shortTerm), aiShortTerm);
});

test("C3-C2b-I.1. Boot sincrono prima di recoverFromMirrorAsync() con chiavi legacy/pre-v2 non migra né restituisce dati e lascia storage intatto (protection_unknown)", () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bi_test_1";

  const legacyPlans = JSON.stringify([
    { id: "i1-p", title: "Piano Legacy I1", declaredGoal: "Goal I1", tasks: [] },
  ]);
  const legacyMissions = JSON.stringify([
    { id: "i1-m", title: "Missione Legacy I1", status: "active" },
  ]);
  const legacyGoals = JSON.stringify([
    { id: "i1-g", title: "Obiettivo Legacy I1", status: "active" },
  ]);

  const { storage, backingMap } = createMemoryWebStorage({
    [PLANS_STORAGE_KEY]: legacyPlans,
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
    [MEMORY_STORAGE_KEYS.growthGoals]: legacyGoals,
  });

  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  const report = repo.getBootProtectionGateReport();
  assert.equal(report.status, "protection_unknown");
  assert.equal(report.blocked, true);
  assert.equal(report.legacyMigrationAllowed, false);
  assert.equal(report.backupRecoveryAllowed, false);
  assert.equal(report.legacyMigrationPending, true);
  assert.equal(report.indexedDbVerificationRequired, true);
  assert.equal(report.indexedDbVerified, false);

  // Nessuna API sincrona può restituire dati legacy o persistere OPERATIONAL_STORAGE_KEY/BACKUP_KEY prima della verifica IDB
  const snap = repo.loadSnapshot();
  assert.deepEqual(snap.plans, []);
  assert.deepEqual(snap.missions, []);
  assert.deepEqual(snap.growthGoals, []);
  assert.deepEqual(repo.getPlans(), []);
  assert.deepEqual(repo.getMissions(), []);
  assert.deepEqual(repo.getGrowthGoals(), []);
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);
  assert.equal(backingMap.has(OPERATIONAL_BACKUP_KEY), false);
  assert.equal(mock.getOpenCount(), 0);

  // Anche un payload pre-v2 in OPERATIONAL_STORAGE_KEY senza legacyMigrationCompleted viene bloccato fino alla verifica IDB
  const { storage: v1Storage } = createMemoryWebStorage({
    [OPERATIONAL_STORAGE_KEY]: JSON.stringify({
      schemaVersion: 1,
      updatedAt: "2025-10-01T10:00:00.000Z",
      plans: [{ id: "v1-p", title: "Legacy V1", declaredGoal: "G", tasks: [] }],
      missions: [{ id: "v1-m", title: "Legacy V1 M", status: "active" }],
      growthGoals: [],
    }),
  });
  const repoV1 = new DataRepository(v1Storage, {
    idbMirror: new IndexedDbMirror({ dbName: `${dbName}_v1`, idbFactory: mock.factory }),
  });
  assert.equal(repoV1.getBootProtectionGateStatus(), "protection_unknown");
  assert.deepEqual(repoV1.loadSnapshot().plans, []);
  assert.deepEqual(repoV1.loadSnapshot().missions, []);
});

test("C3-C2b-I.2. Tombstone presente SOLO in IndexedDB + chiavi legacy: boot sincrono bloccato, recovery verifica tombstone e blocca per sempre senza toccare AI Memory", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bi_test_2";
  mock.stores.set(
    dbName,
    new Map([
      [
        ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
        makeTombstoneString({ deletedRevision: 3, deletedAt: "2026-12-01T00:00:00.000Z" }),
      ],
    ])
  );

  const aiShortTerm = JSON.stringify([{ role: "user", text: "memoria AI intatta I2" }]);
  const legacyMissions = JSON.stringify([
    { id: "i2-m1", title: "Missione Legacy Condivisa I2", status: "active" },
  ]);
  const legacyGoals = JSON.stringify([
    { id: "i2-g1", title: "Obiettivo Legacy Condiviso I2", status: "active" },
  ]);

  const { storage, backingMap } = createMemoryWebStorage({
    [PLANS_STORAGE_KEY]: JSON.stringify([{ id: "i2-p", title: "Legacy P", declaredGoal: "G", tasks: [] }]),
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
    [MEMORY_STORAGE_KEYS.growthGoals]: legacyGoals,
    [MEMORY_STORAGE_KEYS.shortTerm]: aiShortTerm,
  });

  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  // Prima di recoverFromMirrorAsync()
  assert.equal(repo.getBootProtectionGateStatus(), "protection_unknown");
  assert.deepEqual(repo.loadSnapshot().plans, []);
  assert.deepEqual(repo.loadSnapshot().missions, []);
  assert.deepEqual(repo.loadSnapshot().growthGoals, []);
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);

  // Dopo recoverFromMirrorAsync()
  const rec = await repo.recoverFromMirrorAsync();
  assert.equal(rec.status, "blocked_by_tombstone");
  assert.equal(rec.bootGateStatus, "blocked_by_tombstone");
  assert.equal(rec.legacyMigrationBlocked, true);
  assert.equal(repo.getBootProtectionGateStatus(), "blocked_by_tombstone");
  assert.ok(backingMap.has(OPERATIONAL_TOMBSTONE_KEY));
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);

  // Letture successive bloccate
  assert.deepEqual(repo.loadSnapshot().plans, []);
  assert.deepEqual(repo.loadSnapshot().missions, []);
  assert.deepEqual(repo.loadSnapshot().growthGoals, []);
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.missions), legacyMissions);
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.growthGoals), legacyGoals);
  assert.equal(backingMap.get(MEMORY_STORAGE_KEYS.shortTerm), aiShortTerm);
});

test("C3-C2b-I.3. IndexedDB verificato pulito + chiavi legacy: boot sincrono iniziale bloccato, poi sbloccato (legacy_migration_pending -> safe_to_load) in modo controllato e idempotente", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bi_test_3";
  const legacyPlans = JSON.stringify([
    { id: "i3-p", title: "Piano Legacy Legittimo", declaredGoal: "Goal I3", tasks: [] },
  ]);
  const legacyMissions = JSON.stringify([
    { id: "i3-m", title: "Missione Legacy Legittima", status: "active" },
  ]);
  const { storage, backingMap } = createMemoryWebStorage({
    [PLANS_STORAGE_KEY]: legacyPlans,
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
  });

  const repo = new DataRepository(storage, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  // 1. Stato iniziale unverified -> loadSnapshot() NON migra
  assert.equal(repo.getBootProtectionGateStatus(), "protection_unknown");
  assert.deepEqual(repo.loadSnapshot().plans, []);
  assert.equal(backingMap.has(OPERATIONAL_STORAGE_KEY), false);

  // 2. verifyBootProtectionAsync() / recoverFromMirrorAsync() conferma assenza tombstone IDB
  const gateAfterVerify = await repo.verifyBootProtectionAsync();
  assert.equal(gateAfterVerify.status, "legacy_migration_pending");
  assert.equal(gateAfterVerify.safeToLoad, true);
  assert.equal(gateAfterVerify.legacyMigrationAllowed, true);
  assert.equal(gateAfterVerify.indexedDbVerified, true);

  // 3. Ora loadSnapshot() migra legittimamente UNA sola volta e transisce a safe_to_load
  const migratedSnap = repo.loadSnapshot();
  assert.equal(migratedSnap.plans.length, 1);
  assert.equal(migratedSnap.missions.length, 1);
  assert.equal(migratedSnap.plans[0].title, "Piano Legacy Legittimo");
  assert.ok(backingMap.has(OPERATIONAL_STORAGE_KEY));
  assert.equal(repo.getBootProtectionGateStatus(), "safe_to_load");

  // 4. Caricamento successivo idempotente senza duplicati
  const secondLoad = repo.loadSnapshot();
  assert.equal(secondLoad.plans.length, 1);
  assert.equal(secondLoad.missions.length, 1);
});

test("C3-C2b-I.4. OPERATIONAL_STORAGE_KEY assente/corrotto + OPERATIONAL_BACKUP_KEY obsoleto + source:'migration' spurio: blocco assoluto con tombstone IDB", async () => {
  const mock = createMockIdbFactory();
  const dbName = "c3c2bi_test_4";
  mock.stores.set(
    dbName,
    new Map([
      [
        ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
        makeTombstoneString({ deletedRevision: 4, deletedAt: "2026-12-02T12:00:00.000Z" }),
      ],
    ])
  );

  // Caso A: OPERATIONAL_STORAGE_KEY corrotto + backup obsoleto
  const staleBackup = makeEnvelopeString({
    revision: 2,
    updatedAt: "2026-12-01T10:00:00.000Z",
    planTitle: "Backup Pre-Delete I4",
  });
  const { storage: sA, backingMap: mapA } = createMemoryWebStorage({
    [OPERATIONAL_STORAGE_KEY]: "{corrupted-primary",
    [OPERATIONAL_BACKUP_KEY]: staleBackup,
  });
  const repoA = new DataRepository(sA, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });

  // Prima del recovery: gate bloccato, backup non recuperato
  assert.equal(repoA.getBootProtectionGateStatus(), "protection_unknown");
  assert.deepEqual(repoA.loadSnapshot().plans, []);

  // Durante recovery: tombstone IDB prevale sul backup
  const recA = await repoA.recoverFromMirrorAsync();
  assert.equal(recA.status, "blocked_by_tombstone");
  assert.equal(recA.bootGateStatus, "blocked_by_tombstone");
  assert.deepEqual(recA.snapshot?.plans, []);
  assert.deepEqual(repoA.loadSnapshot().plans, []);
  assert.ok(mapA.has(OPERATIONAL_TOMBSTONE_KEY));

  // Caso B: envelope locale spurio con source="migration" non può essere restituito al boot e viene annullato al recovery
  const spuriousMigrationEnv = JSON.stringify({
    id: OPERATIONAL_STORAGE_KEY,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: "2026-12-02T12:30:00.000Z",
    updatedAt: "2026-12-02T12:30:00.000Z",
    revision: 99,
    source: "migration",
    status: "active",
    domain: "operational",
    payload: {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt: "2026-12-02T12:30:00.000Z",
      revision: 99,
      legacyMigrationCompleted: true,
      plans: [{ id: "spur-p", title: "Spurious Migration", declaredGoal: "G", tasks: [] }],
      missions: [],
      growthGoals: [],
      preferences: {},
    },
  });
  const { storage: sB, backingMap: mapB } = createMemoryWebStorage({
    [OPERATIONAL_STORAGE_KEY]: spuriousMigrationEnv,
    [OPERATIONAL_BACKUP_KEY]: staleBackup,
  });
  const repoB = new DataRepository(sB, {
    idbMirror: new IndexedDbMirror({ dbName, idbFactory: mock.factory }),
  });
  assert.deepEqual(repoB.loadSnapshot().plans, []);
  const recB = await repoB.recoverFromMirrorAsync();
  assert.equal(recB.status, "blocked_by_tombstone");
  assert.equal(mapB.has(OPERATIONAL_STORAGE_KEY), false);
  assert.equal(mapB.has(OPERATIONAL_BACKUP_KEY), false);
  assert.deepEqual(repoB.loadSnapshot().plans, []);
});

test("C3-C2b-I.5. IndexedDB indisponibile (SecurityError, getter bloccato, BLOCKED_TIMEOUT, AbortError): nessuna migrazione legacy, nessun recovery da backup, stato protection_unavailable", async () => {
  const legacyMissions = JSON.stringify([
    { id: "i5-m1", title: "Missione Legacy I5", status: "active" },
  ]);
  const staleBackup = makeEnvelopeString({ revision: 3, planTitle: "Backup Stale I5" });

  // Caso A: SecurityError su indexedDB.open
  const secMock = createMockIdbFactory({
    syncOpenError: makeDomLikeError("SecurityError", "IDB origin denied", 18),
  });
  const { storage: sA, backingMap: mapA } = createMemoryWebStorage({
    [OPERATIONAL_STORAGE_KEY]: "{broken-primary",
    [OPERATIONAL_BACKUP_KEY]: staleBackup,
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
  });
  const repoA = new DataRepository(sA, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bi_test_5a", idbFactory: secMock.factory }),
  });
  assert.equal(repoA.getBootProtectionGateStatus(), "protection_unknown");
  assert.deepEqual(repoA.loadSnapshot().plans, []);
  assert.deepEqual(repoA.loadSnapshot().missions, []);

  const recA = await repoA.recoverFromMirrorAsync();
  assert.equal(recA.ok, false);
  assert.equal(recA.applied, false);
  assert.equal(recA.status, "mirror_unavailable");
  assert.equal(recA.legacyMigrationBlocked, true);
  assert.equal(recA.bootGateStatus, "protection_unavailable");
  assert.equal(repoA.getBootProtectionGateStatus(), "protection_unavailable");
  assert.deepEqual(repoA.loadSnapshot().plans, []);
  assert.deepEqual(repoA.loadSnapshot().missions, []);
  assert.equal(mapA.get(OPERATIONAL_STORAGE_KEY), "{broken-primary");

  // Caso B: getter globalThis.indexedDB che lancia SecurityError senza idbMirror esplicito
  const originalDesc = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    get() {
      throw makeDomLikeError("SecurityError", "global indexedDB blocked", 18);
    },
  });
  try {
    const { storage: sB, backingMap: mapB } = createMemoryWebStorage({
      [OPERATIONAL_BACKUP_KEY]: staleBackup,
      [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
    });
    const repoB = new DataRepository(sB);
    assert.equal(repoB.getBootProtectionGateStatus(), "protection_unavailable");
    assert.deepEqual(repoB.loadSnapshot().missions, []);
    const recB = await repoB.recoverFromMirrorAsync();
    assert.equal(recB.status, "mirror_unavailable");
    assert.equal(recB.bootGateStatus, "protection_unavailable");
    assert.equal(recB.legacyMigrationBlocked, true);
    assert.equal(mapB.has(OPERATIONAL_STORAGE_KEY), false);
    assert.deepEqual(repoB.loadSnapshot().missions, []);
  } finally {
    if (originalDesc) {
      Object.defineProperty(globalThis, "indexedDB", originalDesc);
    } else {
      delete (globalThis as Record<string, unknown>).indexedDB;
    }
  }

  // Caso C: Custom port con BLOCKED_TIMEOUT e AbortError
  for (const errCode of ["BLOCKED_TIMEOUT", "ABORT_ERROR"] as const) {
    const { storage: sC, backingMap: mapC } = createMemoryWebStorage({
      [OPERATIONAL_BACKUP_KEY]: staleBackup,
      [PLANS_STORAGE_KEY]: JSON.stringify([{ id: "p5c", title: "Leg", declaredGoal: "G", tasks: [] }]),
      [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
    });
    const failingPort: IndexedDbMirrorPort = {
      getDbName: () => `failing_port_${errCode}`,
      getLastResult: () => null,
      isSupported: () => true,
      get: async (key) => ({
        ok: false,
        operation: "get",
        key,
        status: "failed",
        found: false,
        value: null,
        errorCode: errCode,
        message: `IDB ${errCode}`,
      }),
      put: async (key) => ({
        ok: false,
        operation: "put",
        key,
        status: "failed",
        errorCode: errCode,
      }),
      delete: async (key) => ({
        ok: false,
        operation: "delete",
        key,
        status: "failed",
        errorCode: errCode,
      }),
    };
    const repoC = new DataRepository(sC, { idbMirror: failingPort });
    assert.deepEqual(repoC.loadSnapshot().plans, []);
    const recC = await repoC.recoverFromMirrorAsync();
    assert.equal(recC.status, "mirror_unavailable");
    assert.equal(recC.bootGateStatus, "protection_unavailable");
    assert.equal(recC.legacyMigrationBlocked, true);
    assert.equal(mapC.has(OPERATIONAL_STORAGE_KEY), false);
    assert.deepEqual(repoC.loadSnapshot().plans, []);
    assert.deepEqual(repoC.loadSnapshot().missions, []);
  }
});

test("C3-C2b-I.6. Tombstone corrotto, guardia corrotta, guardia attiva e marker non leggibili applicano stati espliciti fail-closed", async () => {
  const mock = createMockIdbFactory();
  const staleBackup = makeEnvelopeString({ revision: 5, planTitle: "Backup Stale I6" });
  const legacyPlans = JSON.stringify([
    { id: "i6-p", title: "Legacy I6", declaredGoal: "G6", tasks: [] },
  ]);

  // 1. Tombstone locale corrotto -> protection_corrupted (non rimosso)
  const { storage: sTombCorrupt, backingMap: mapTombCorrupt } = createMemoryWebStorage({
    [OPERATIONAL_TOMBSTONE_KEY]: "{bad-tombstone-json",
    [OPERATIONAL_BACKUP_KEY]: staleBackup,
    [PLANS_STORAGE_KEY]: legacyPlans,
  });
  const repoTombCorrupt = new DataRepository(sTombCorrupt, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bi_6a", idbFactory: mock.factory }),
  });
  assert.equal(repoTombCorrupt.getBootProtectionGateStatus(), "protection_corrupted");
  assert.deepEqual(repoTombCorrupt.loadSnapshot().plans, []);
  const recTombCorrupt = await repoTombCorrupt.recoverFromMirrorAsync();
  assert.equal(recTombCorrupt.status, "blocked_by_tombstone");
  assert.equal(recTombCorrupt.bootGateStatus, "protection_corrupted");
  assert.equal(mapTombCorrupt.get(OPERATIONAL_TOMBSTONE_KEY), "{bad-tombstone-json");

  // 2. Guardia locale corrotta -> protection_corrupted (non rimossa)
  const { storage: sGuardCorrupt, backingMap: mapGuardCorrupt } = createMemoryWebStorage({
    [OPERATIONAL_DELETION_GUARD_KEY]: "{bad-guard-json",
    [OPERATIONAL_BACKUP_KEY]: staleBackup,
    [PLANS_STORAGE_KEY]: legacyPlans,
  });
  const repoGuardCorrupt = new DataRepository(sGuardCorrupt, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bi_6b", idbFactory: mock.factory }),
  });
  assert.equal(repoGuardCorrupt.getBootProtectionGateStatus(), "protection_corrupted");
  assert.deepEqual(repoGuardCorrupt.loadSnapshot().plans, []);
  const recGuardCorrupt = await repoGuardCorrupt.recoverFromMirrorAsync();
  assert.equal(recGuardCorrupt.status, "blocked_by_tombstone");
  assert.equal(recGuardCorrupt.bootGateStatus, "protection_corrupted");
  assert.equal(mapGuardCorrupt.get(OPERATIONAL_DELETION_GUARD_KEY), "{bad-guard-json");

  // 3. Guardia persistente valida attiva -> blocked_by_guard
  const validGuard = JSON.stringify({
    id: OPERATIONAL_DELETION_GUARD_KEY,
    recordType: "operational_deletion_guard",
    schemaVersion: CURRENT_SCHEMA_VERSION,
    domain: "operational",
    status: "archived",
    deletedAt: "2026-12-02T09:00:00.000Z",
    deletedRevision: 3,
    partialDeletion: false,
    legacyMigrationBlocked: true,
    reason: "tombstone_persist_failed",
  });
  const { storage: sGuardActive } = createMemoryWebStorage({
    [OPERATIONAL_DELETION_GUARD_KEY]: validGuard,
    [OPERATIONAL_BACKUP_KEY]: staleBackup,
    [PLANS_STORAGE_KEY]: legacyPlans,
  });
  const repoGuardActive = new DataRepository(sGuardActive, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bi_6c", idbFactory: mock.factory }),
  });
  assert.equal(repoGuardActive.getBootProtectionGateStatus(), "blocked_by_guard");
  assert.deepEqual(repoGuardActive.loadSnapshot().plans, []);
  const recGuardActive = await repoGuardActive.recoverFromMirrorAsync();
  assert.equal(recGuardActive.status, "blocked_by_tombstone");
  assert.equal(recGuardActive.bootGateStatus, "blocked_by_guard");

  // 4. Guardia locale non leggibile (SecurityError) -> protection_unavailable
  const secBacking = new Map<string, string>([
    [OPERATIONAL_BACKUP_KEY, staleBackup],
    [PLANS_STORAGE_KEY, legacyPlans],
  ]);
  const secGuardAdapter: StorageAdapter = {
    name: "I6SecGuardAdapter",
    isAvailable: () => true,
    getItem: (k) => {
      if (k === OPERATIONAL_DELETION_GUARD_KEY) {
        throw makeDomLikeError("SecurityError", "Guard read denied", 18);
      }
      return secBacking.get(k) ?? null;
    },
    setItem: (k, v) => {
      secBacking.set(k, v);
    },
    removeItem: (k) => {
      secBacking.delete(k);
    },
    keys: () => Array.from(secBacking.keys()),
  };
  const repoSecGuard = new DataRepository(secGuardAdapter, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bi_6d", idbFactory: mock.factory }),
  });
  assert.equal(repoSecGuard.getBootProtectionGateStatus(), "protection_unavailable");
  assert.deepEqual(repoSecGuard.loadSnapshot().plans, []);
  const recSecGuard = await repoSecGuard.recoverFromMirrorAsync();
  assert.equal(recSecGuard.status, "blocked_by_tombstone");
  assert.equal(recSecGuard.bootGateStatus, "protection_unavailable");
  assert.deepEqual(repoSecGuard.loadSnapshot().plans, []);
});

test("C3-C2b-I.7. Riavvio reale in processo Node separato (WeakMap azzerata): pre-load bloccato su protection_unknown con IDB tombstone o IDB pulito poi migrato post-verifica", () => {
  const legacyMissions = JSON.stringify([
    { id: "i7-m1", title: "Missione Condivisa I7", status: "active" },
  ]);
  const legacyPlans = JSON.stringify([
    { id: "i7-p1", title: "Piano Legacy I7", declaredGoal: "Goal I7", tasks: [] },
  ]);
  const staleBackup = makeEnvelopeString({ revision: 2, planTitle: "Backup Stale I7" });

  // Parte A: Tombstone presente solo in IDB + legacy + backup -> loadSnapshot() pre-verifica DEVE restituire 0 e non scrivere NULLA
  const outBlocked = runFreshNodeProcessRestart({
    backingEntries: [
      [OPERATIONAL_BACKUP_KEY, staleBackup],
      [PLANS_STORAGE_KEY, legacyPlans],
      [MEMORY_STORAGE_KEYS.missions, legacyMissions],
    ],
    idbEntries: [
      [
        ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
        makeTombstoneString({ deletedRevision: 3, deletedAt: "2026-12-02T11:00:00.000Z" }),
      ],
      [
        ALLOWED_OPERATIONAL_IDB_KEY,
        makeEnvelopeString({ revision: 3, updatedAt: "2026-12-02T10:00:00.000Z", planTitle: "Stale IDB" }),
      ],
    ],
    disableIdb: false,
    runLoadFirst: true,
  });

  assert.equal(outBlocked.initialBootGateStatus, "protection_unknown");
  assert.equal(outBlocked.preLoadPlansCount, 0);
  assert.equal(outBlocked.preLoadMissionsCount, 0);
  assert.equal(outBlocked.hasOperationalPrimaryAfterPreLoad, false);
  assert.equal(outBlocked.recoveryStatus, "blocked_by_tombstone");
  assert.equal(outBlocked.recoveryBootGateStatus, "blocked_by_tombstone");
  assert.equal(outBlocked.finalBootGateStatus, "blocked_by_tombstone");
  assert.equal(outBlocked.plansCount, 0);
  assert.equal(outBlocked.missionsCount, 0);
  assert.equal(outBlocked.hasOperationalPrimaryKey, false);
  assert.equal(outBlocked.hasLocalTombstoneKey, true);

  // Parte B: IDB pulito + legacy -> pre-load bloccato su protection_unknown, dopo recoverFromMirrorAsync() sbloccato (legacy_migration_pending -> safe_to_load)
  const outClean = runFreshNodeProcessRestart({
    backingEntries: [
      [PLANS_STORAGE_KEY, legacyPlans],
      [MEMORY_STORAGE_KEYS.missions, legacyMissions],
    ],
    idbEntries: [],
    disableIdb: false,
    runLoadFirst: true,
  });

  assert.equal(outClean.initialBootGateStatus, "protection_unknown");
  assert.equal(outClean.preLoadPlansCount, 0);
  assert.equal(outClean.preLoadMissionsCount, 0);
  assert.equal(outClean.hasOperationalPrimaryAfterPreLoad, false);
  assert.equal(outClean.recoveryStatus, "no_action_needed");
  assert.equal(outClean.postRecoveryBootGateStatus, "legacy_migration_pending");
  assert.equal(outClean.plansCount, 1);
  assert.equal(outClean.missionsCount, 1);
  assert.equal(outClean.finalBootGateStatus, "safe_to_load");
  assert.equal(outClean.hasOperationalPrimaryKey, true);
});

test("C3-C2b-I.8. Protezione race condition boot vs delete / boot vs user save durante await recoverFromMirrorAsync()", async () => {
  // Caso A: loadSnapshot() chiamato MENTRE recoverFromMirrorAsync() è in attesa di IndexedDB -> nessuna mutazione né corruzione del recovery
  let resolveTombstoneGet: ((res: Awaited<ReturnType<IndexedDbMirrorPort["get"]>>) => void) | null = null;
  const legacyMissions = JSON.stringify([
    { id: "i8-m1", title: "Missione I8", status: "active" },
  ]);
  const { storage: sA, backingMap: mapA } = createMemoryWebStorage({
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
  });
  const delayedTombstonePort: IndexedDbMirrorPort = {
    getDbName: () => "i8_race_a",
    getLastResult: () => null,
    isSupported: () => true,
    get: (key) => {
      if (key === ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY) {
        return new Promise((resolve) => {
          resolveTombstoneGet = resolve;
        });
      }
      return Promise.resolve({
        ok: true,
        operation: "get",
        key,
        status: "not_found",
        found: false,
        value: null,
      });
    },
    put: async (key) => ({ ok: true, operation: "put", key, status: "succeeded" }),
    delete: async (key) => ({ ok: true, operation: "delete", key, status: "succeeded" }),
  };

  const repoA = new DataRepository(sA, { idbMirror: delayedTombstonePort });
  const recoveryPromiseA = repoA.recoverFromMirrorAsync();
  // Chiamata sincrona durante l'await IDB:
  const midSnap = repoA.loadSnapshot();
  assert.deepEqual(midSnap.missions, []);
  assert.equal(mapA.has(OPERATIONAL_STORAGE_KEY), false);

  resolveTombstoneGet!({
    ok: true,
    operation: "get",
    key: ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
    status: "succeeded",
    found: true,
    value: makeTombstoneString({ deletedRevision: 2 }),
  });
  const recA = await recoveryPromiseA;
  assert.equal(recA.status, "blocked_by_tombstone");
  assert.equal(recA.bootGateStatus, "blocked_by_tombstone");
  assert.equal(mapA.has(OPERATIONAL_STORAGE_KEY), false);
  assert.deepEqual(repoA.loadSnapshot().missions, []);

  // Caso B: deleteOperationalData(true) eseguito MENTRE recoverFromMirrorAsync() sta leggendo uno snapshot mirror precedente
  let resolveSlowMirrorB: (() => void) | null = null;
  const oldSnapshotStr = makeEnvelopeString({ revision: 3, planTitle: "Vecchio Snapshot Mirror" });
  const slowMirrorB: IndexedDbMirrorPort = {
    getDbName: () => "i8_race_b",
    getLastResult: () => null,
    isSupported: () => true,
    get: async (key) => {
      if (key === ALLOWED_OPERATIONAL_IDB_KEY) {
        await new Promise<void>((resolve) => {
          resolveSlowMirrorB = resolve;
        });
        return {
          ok: true,
          operation: "get",
          key,
          status: "succeeded",
          found: true,
          value: oldSnapshotStr,
        };
      }
      return {
        ok: true,
        operation: "get",
        key,
        status: "not_found",
        found: false,
        value: null,
      };
    },
    put: async (key) => ({ ok: true, operation: "put", key, status: "succeeded" }),
    delete: async (key) => ({ ok: true, operation: "delete", key, status: "succeeded" }),
  };

  const { storage: sB, backingMap: mapB } = createMemoryWebStorage({
    [MEMORY_STORAGE_KEYS.missions]: legacyMissions,
  });
  const repoB = new DataRepository(sB, { idbMirror: slowMirrorB });
  const recPromiseB = repoB.recoverFromMirrorAsync();
  await new Promise((r) => setTimeout(r, 10));

  // L'utente esegue cancellazione mentre il recovery asincrono è ancora pendente
  assert.equal(repoB.deleteOperationalData(true), true);
  assert.equal(repoB.getBootProtectionGateStatus(), "blocked_by_tombstone");

  resolveSlowMirrorB!();
  const recB = await recPromiseB;
  assert.equal(recB.status, "concurrent_mutation_conflict");
  assert.equal(recB.concurrentMutationDetected, true);
  assert.equal(recB.applied, false);
  assert.equal(recB.bootGateStatus, "blocked_by_tombstone");
  assert.equal(mapB.has(OPERATIONAL_STORAGE_KEY), false);
  assert.deepEqual(repoB.loadSnapshot().plans, []);
  assert.deepEqual(repoB.loadSnapshot().missions, []);

  // Caso C: savePlans volontario eseguito MENTRE recoverFromMirrorAsync() è pendente
  let resolveSlowMirrorC: (() => void) | null = null;
  const slowMirrorC: IndexedDbMirrorPort = {
    ...slowMirrorB,
    getDbName: () => "i8_race_c",
    get: async (key) => {
      if (key === ALLOWED_OPERATIONAL_IDB_KEY) {
        await new Promise<void>((resolve) => {
          resolveSlowMirrorC = resolve;
        });
        return {
          ok: true,
          operation: "get",
          key,
          status: "succeeded",
          found: true,
          value: oldSnapshotStr,
        };
      }
      return {
        ok: true,
        operation: "get",
        key,
        status: "not_found",
        found: false,
        value: null,
      };
    },
  };
  const { storage: sC } = createMemoryWebStorage();
  const repoC = new DataRepository(sC, { idbMirror: slowMirrorC });
  const recPromiseC = repoC.recoverFromMirrorAsync();
  await new Promise((r) => setTimeout(r, 10));
  repoC.savePlans([createPlan({ declaredGoal: "Nuovo Piano Utente C", horizon: "daily", consentEnabled: false })]);
  resolveSlowMirrorC!();
  const recC = await recPromiseC;
  assert.equal(recC.status, "concurrent_mutation_conflict");
  assert.equal(repoC.getPlans()[0]?.declaredGoal, "Nuovo Piano Utente C");
});

test("C3-C2b-I.9. Isolamento completo della Memoria Personale AI in tutti i 7 stati del BootProtectionGate senza effetti collaterali", async () => {
  const aiEntries: Record<string, string> = {
    [MEMORY_STORAGE_KEYS.consent]: JSON.stringify({ enabled: true, updatedAt: "2026-12-01" }),
    [MEMORY_STORAGE_KEYS.shortTerm]: JSON.stringify([{ role: "user", text: "memoria AI protetta I9" }]),
    [MEMORY_STORAGE_KEYS.longTerm]: JSON.stringify({ coreValues: ["chiarezza", "continuità"] }),
    [MEMORY_STORAGE_KEYS.checkIns]: JSON.stringify([{ id: "i9-c", mood: "steady" }]),
    [MEMORY_STORAGE_KEYS.emotionalTrends]: JSON.stringify([{ date: "2026-12-03", energy: 8 }]),
    [MEMORY_STORAGE_KEYS.missions]: JSON.stringify([{ id: "i9-m", title: "Missione Condivisa I9", status: "active" }]),
    [MEMORY_STORAGE_KEYS.growthGoals]: JSON.stringify([{ id: "i9-g", title: "Goal Condiviso I9", status: "active" }]),
    aura_learning_consent_v1: JSON.stringify({ enabled: true }),
    aura_knowledge_evolution_v1: JSON.stringify({ milestones: ["v1"] }),
  };

  const assertAiUntouched = (map: Map<string, string>, label: string) => {
    for (const [k, v] of Object.entries(aiEntries)) {
      assert.equal(map.get(k), v, `${label}: chiave AI alterata o eliminata (${k})`);
    }
  };

  // 1 & 6 & 7: protection_unknown -> verifyBootProtectionAsync -> legacy_migration_pending -> safe_to_load
  const mockClean = createMockIdbFactory();
  const { storage: sClean, backingMap: mapClean } = createMemoryWebStorage(aiEntries);
  const repoClean = new DataRepository(sClean, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bi_9_clean", idbFactory: mockClean.factory }),
  });
  assert.equal(repoClean.getBootProtectionGateStatus(), "protection_unknown");
  repoClean.loadSnapshot();
  assertAiUntouched(mapClean, "protection_unknown");

  const verifiedReport = await repoClean.verifyBootProtectionAsync();
  assert.equal(verifiedReport.status, "legacy_migration_pending");
  assertAiUntouched(mapClean, "legacy_migration_pending");

  repoClean.loadSnapshot();
  assert.equal(repoClean.getBootProtectionGateStatus(), "safe_to_load");
  assertAiUntouched(mapClean, "safe_to_load");

  // 2: blocked_by_tombstone
  const { storage: sTomb, backingMap: mapTomb } = createMemoryWebStorage({
    ...aiEntries,
    [OPERATIONAL_TOMBSTONE_KEY]: makeTombstoneString({ deletedRevision: 1 }),
  });
  const repoTomb = new DataRepository(sTomb, { isolated: true });
  assert.equal(repoTomb.getBootProtectionGateStatus(), "blocked_by_tombstone");
  repoTomb.loadSnapshot();
  assertAiUntouched(mapTomb, "blocked_by_tombstone");

  // 3: blocked_by_guard
  const { storage: sGuard, backingMap: mapGuard } = createMemoryWebStorage({
    ...aiEntries,
    [OPERATIONAL_DELETION_GUARD_KEY]: JSON.stringify({
      id: OPERATIONAL_DELETION_GUARD_KEY,
      recordType: "operational_deletion_guard",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      domain: "operational",
      status: "archived",
      deletedAt: "2026-12-01T00:00:00.000Z",
      deletedRevision: 1,
      partialDeletion: false,
      legacyMigrationBlocked: true,
      reason: "tombstone_persist_failed",
    }),
  });
  const repoGuard = new DataRepository(sGuard, { isolated: true });
  assert.equal(repoGuard.getBootProtectionGateStatus(), "blocked_by_guard");
  repoGuard.loadSnapshot();
  assertAiUntouched(mapGuard, "blocked_by_guard");

  // 4: protection_corrupted
  const { storage: sCorrupt, backingMap: mapCorrupt } = createMemoryWebStorage({
    ...aiEntries,
    [OPERATIONAL_TOMBSTONE_KEY]: "{bad",
  });
  const repoCorrupt = new DataRepository(sCorrupt, { isolated: true });
  assert.equal(repoCorrupt.getBootProtectionGateStatus(), "protection_corrupted");
  repoCorrupt.loadSnapshot();
  assertAiUntouched(mapCorrupt, "protection_corrupted");

  // 5: protection_unavailable
  const failMock = createMockIdbFactory({
    syncOpenError: makeDomLikeError("SecurityError", "Denied", 18),
  });
  const { storage: sUnavail, backingMap: mapUnavail } = createMemoryWebStorage(aiEntries);
  const repoUnavail = new DataRepository(sUnavail, {
    idbMirror: new IndexedDbMirror({ dbName: "c3c2bi_9_unavail", idbFactory: failMock.factory }),
  });
  await repoUnavail.recoverFromMirrorAsync();
  assert.equal(repoUnavail.getBootProtectionGateStatus(), "protection_unavailable");
  repoUnavail.loadSnapshot();
  assertAiUntouched(mapUnavail, "protection_unavailable");
});



