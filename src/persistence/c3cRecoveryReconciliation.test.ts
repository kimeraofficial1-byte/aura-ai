import assert from "node:assert/strict";
import test from "node:test";
import { MEMORY_STORAGE_KEYS } from "../memory/storage";
import { createPlan, PLANS_STORAGE_KEY } from "../planning/planningEngine";
import {
  DataExportManager,
  DataImportManager,
  DataRepository,
  OPERATIONAL_BACKUP_KEY,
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
import { CURRENT_SCHEMA_VERSION, type IndexedDbMirrorPort } from "./types";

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
