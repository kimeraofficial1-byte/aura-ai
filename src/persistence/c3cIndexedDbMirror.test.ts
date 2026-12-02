import assert from "node:assert/strict";
import test from "node:test";
import { MEMORY_STORAGE_KEYS } from "../memory/storage";
import { createPlan } from "../planning/planningEngine";
import { DataRepository } from "./dataManagement";
import {
  ALLOWED_OPERATIONAL_IDB_KEY,
  classifyIndexedDbError,
  enqueueIndexedDbTask,
  IndexedDbMirror,
  LocalStorageAdapter,
  MemoryStorageAdapter,
  type MinimalWebStorage,
} from "./storageAdapters";
import { CURRENT_SCHEMA_VERSION } from "./types";

function makeDomLikeError(name: string, message = `${name} occurred`, code?: number): Error {
  const err = new Error(message) as Error & { code?: number };
  err.name = name;
  if (code !== undefined) err.code = code;
  return err;
}

function makeOperationalEnvelope(revision: number, label = `piano-${revision}`): string {
  const now = "2026-12-02T10:00:00.000Z";
  return JSON.stringify({
    id: ALLOWED_OPERATIONAL_IDB_KEY,
    schemaVersion: CURRENT_SCHEMA_VERSION,
    createdAt: now,
    updatedAt: now,
    revision,
    source: "user",
    status: "active",
    domain: "operational",
    payload: {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      updatedAt: now,
      revision,
      legacyMigrationCompleted: true,
      plans: [{ id: `plan-${revision}`, title: label, declaredGoal: label, tasks: [] }],
      missions: [],
      growthGoals: [],
      preferences: {},
    },
  });
}

interface MockDbRecord {
  id: number;
  closed: boolean;
  closeCalls: number;
  triggerVersionChange: () => void;
  triggerUnexpectedClose: () => void;
}

interface MockIndexedDbOptions {
  openDelayMs?: (openIndex: number, dbName: string) => number;
  txDelayMs?: (txIndex: number, op: "get" | "put" | "delete") => number;
  syncOpenError?: Error | ((openIndex: number) => Error | null);
  asyncOpenError?: Error | ((openIndex: number) => Error | null);
  blockForever?: boolean | ((openIndex: number) => boolean);
  lateSuccessAfterMs?: number;
  unblockAfterMs?: number;
  txCreateError?: Error | ((txIndex: number) => Error | null);
  storeOpError?: Error | ((txIndex: number, op: "get" | "put" | "delete") => Error | null);
  txAbortError?: Error | null | ((txIndex: number, op: "get" | "put" | "delete") => Error | null | undefined);
  txError?: Error | ((txIndex: number, op: "get" | "put" | "delete") => Error | null);
  fireVersionChangeOnOpen?: boolean | ((openIndex: number) => boolean);
  fireVersionChangeMidTx?: boolean | ((txIndex: number) => boolean);
  fireUnexpectedCloseMidTx?: boolean;
  onLog?: (event: string) => void;
}

function createMockIdbFactory(options: MockIndexedDbOptions = {}) {
  const stores = new Map<string, Map<string, unknown>>();
  const openedDbs: MockDbRecord[] = [];
  let openCounter = 0;
  let txCounter = 0;
  let activeConnections = 0;

  const factory = {
    open(name: string, _version?: number): IDBOpenDBRequest {
      openCounter += 1;
      const myOpenIndex = openCounter;
      options.onLog?.(`open:start:${myOpenIndex}`);

      const syncErr =
        typeof options.syncOpenError === "function"
          ? options.syncOpenError(myOpenIndex)
          : options.syncOpenError ?? null;
      if (syncErr) {
        options.onLog?.(`open:sync-error:${myOpenIndex}:${syncErr.name}`);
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

      const record: MockDbRecord = {
        id: myOpenIndex,
        closed: false,
        closeCalls: 0,
        triggerVersionChange: () => {},
        triggerUnexpectedClose: () => {},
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
        close: () => {
          record.closeCalls += 1;
          if (!record.closed) {
            record.closed = true;
            activeConnections = Math.max(0, activeConnections - 1);
            options.onLog?.(`db:close:${myOpenIndex}`);
            const onclose = dbObj.onclose as (() => void) | null;
            if (typeof onclose === "function") {
              queueMicrotask(() => onclose());
            }
          }
        },
        transaction: (_storeName: string, mode: IDBTransactionMode) => {
          txCounter += 1;
          const myTxIndex = txCounter;
          if (record.closed) {
            throw makeDomLikeError("InvalidStateError", "Database connection is closing");
          }
          const createErr =
            typeof options.txCreateError === "function"
              ? options.txCreateError(myTxIndex)
              : options.txCreateError ?? null;
          if (createErr) {
            throw createErr;
          }

          const txObj: Record<string, unknown> = {
            mode,
            error: null,
            oncomplete: null,
            onerror: null,
            onabort: null,
            objectStore: (_sName: string) => ({
              put: (value: unknown, key: string) =>
                scheduleOp("put", key, value),
              get: (key: string) => scheduleOp("get", key),
              delete: (key: string) => scheduleOp("delete", key),
            }),
          };

          const scheduleOp = (
            op: "get" | "put" | "delete",
            key: string,
            value?: unknown
          ): IDBRequest<unknown> => {
            options.onLog?.(`tx:start:${myTxIndex}:${op}`);
            const syncStoreErr =
              typeof options.storeOpError === "function"
                ? options.storeOpError(myTxIndex, op)
                : options.storeOpError ?? null;
            if (syncStoreErr) {
              throw syncStoreErr;
            }

            const opReq: Record<string, unknown> = {
              result: undefined,
              error: null,
              onsuccess: null,
              onerror: null,
            };

            const delay = options.txDelayMs ? options.txDelayMs(myTxIndex, op) : 1;

            setTimeout(() => {
              const abortDecision =
                typeof options.txAbortError === "function"
                  ? options.txAbortError(myTxIndex, op)
                  : options.txAbortError;
              if (abortDecision !== undefined) {
                txObj.error = abortDecision;
                opReq.error = abortDecision;
                options.onLog?.(`tx:abort:${myTxIndex}:${op}`);
                const onabort = txObj.onabort as (() => void) | null;
                onabort?.();
                return;
              }

              const txErr =
                typeof options.txError === "function"
                  ? options.txError(myTxIndex, op)
                  : options.txError ?? null;
              if (txErr) {
                txObj.error = txErr;
                opReq.error = txErr;
                options.onLog?.(`tx:error:${myTxIndex}:${op}:${txErr.name}`);
                const reqErrFn = opReq.onerror as (() => void) | null;
                if (reqErrFn) {
                  reqErrFn();
                } else {
                  const txErrFn = txObj.onerror as (() => void) | null;
                  txErrFn?.();
                }
                return;
              }

              if (
                options.fireVersionChangeMidTx === true ||
                (typeof options.fireVersionChangeMidTx === "function" &&
                  options.fireVersionChangeMidTx(myTxIndex))
              ) {
                record.triggerVersionChange();
                const abortedByVc = makeDomLikeError(
                  "InvalidStateError",
                  "Connection closing due to versionchange"
                );
                txObj.error = abortedByVc;
                const txErrFn = txObj.onerror as (() => void) | null;
                txErrFn?.();
                return;
              }

              if (options.fireUnexpectedCloseMidTx) {
                const onclose = dbObj.onclose as (() => void) | null;
                onclose?.();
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
              options.onLog?.(`tx:complete:${myTxIndex}:${op}`);
              const onsuccess = opReq.onsuccess as (() => void) | null;
              onsuccess?.();
              const oncomplete = txObj.oncomplete as (() => void) | null;
              oncomplete?.();
            }, delay);

            return opReq as unknown as IDBRequest<unknown>;
          };

          return txObj as unknown as IDBTransaction;
        },
      };

      record.triggerVersionChange = () => {
        const fn = dbObj.onversionchange as (() => void) | null;
        fn?.();
      };
      record.triggerUnexpectedClose = () => {
        const fn = dbObj.onclose as (() => void) | null;
        fn?.();
      };

      const openDelay = options.openDelayMs ? options.openDelayMs(myOpenIndex, name) : 1;

      setTimeout(() => {
        const asyncErr =
          typeof options.asyncOpenError === "function"
            ? options.asyncOpenError(myOpenIndex)
            : options.asyncOpenError ?? null;
        if (asyncErr) {
          req.error = asyncErr;
          options.onLog?.(`open:async-error:${myOpenIndex}:${asyncErr.name}`);
          const onerror = req.onerror as (() => void) | null;
          onerror?.();
          return;
        }

        const shouldBlock =
          typeof options.blockForever === "function"
            ? options.blockForever(myOpenIndex)
            : Boolean(options.blockForever);
        if (shouldBlock) {
          options.onLog?.(`open:blocked:${myOpenIndex}`);
          const onblocked = req.onblocked as (() => void) | null;
          onblocked?.();

          if (typeof options.unblockAfterMs === "number") {
            setTimeout(() => {
              completeOpen();
            }, options.unblockAfterMs);
          } else if (typeof options.lateSuccessAfterMs === "number") {
            setTimeout(() => {
              completeOpen();
            }, options.lateSuccessAfterMs);
          }
          return;
        }

        completeOpen();
      }, openDelay);

      const completeOpen = () => {
        openedDbs.push(record);
        activeConnections += 1;
        req.result = dbObj;
        if (!objectStoreNames.has("kv_store")) {
          const onupgrade = req.onupgradeneeded as (() => void) | null;
          onupgrade?.();
        }
        options.onLog?.(`open:success:${myOpenIndex}`);
        if (
          options.fireVersionChangeOnOpen === true ||
          (typeof options.fireVersionChangeOnOpen === "function" &&
            options.fireVersionChangeOnOpen(myOpenIndex))
        ) {
          // Simula versionchange subito dopo apertura prima della transazione
          const onsuccess = req.onsuccess as (() => void) | null;
          onsuccess?.();
          record.triggerVersionChange();
          return;
        }
        const onsuccess = req.onsuccess as (() => void) | null;
        onsuccess?.();
      };

      return req as unknown as IDBOpenDBRequest;
    },
  };

  return {
    factory: factory as unknown as IDBFactory,
    stores,
    openedDbs,
    getOpenCount: () => openCounter,
    getActiveConnections: () => activeConnections,
  };
}

test("C3-C1.1. put, get e delete funzionano end-to-end e gestiscono not_found e ambiente non supportato", async () => {
  const mock = createMockIdbFactory();
  const mirror = new IndexedDbMirror({
    dbName: "c3c_test_crud",
    idbFactory: mock.factory,
  });

  assert.equal(mirror.isSupported(), true);

  const emptyRead = await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);
  assert.equal(emptyRead.ok, true);
  assert.equal(emptyRead.status, "not_found");
  assert.equal(emptyRead.found, false);
  assert.equal(emptyRead.value, null);

  const env1 = makeOperationalEnvelope(1, "Piano Uno");
  const putRes = await mirror.put(ALLOWED_OPERATIONAL_IDB_KEY, env1);
  assert.equal(putRes.ok, true);
  assert.equal(putRes.status, "succeeded");

  const readRes = await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);
  assert.equal(readRes.ok, true);
  assert.equal(readRes.status, "succeeded");
  assert.equal(readRes.found, true);
  assert.equal(readRes.value, env1);

  const delRes = await mirror.delete(ALLOWED_OPERATIONAL_IDB_KEY);
  assert.equal(delRes.ok, true);
  assert.equal(delRes.status, "succeeded");

  const afterDel = await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);
  assert.equal(afterDel.ok, true);
  assert.equal(afterDel.status, "not_found");
  assert.equal(afterDel.found, false);

  // Ambiente senza IndexedDB non genera crash né rejection
  const unsupportedMirror = new IndexedDbMirror({
    dbName: "c3c_test_unsupported",
    idbFactory: null,
  });
  assert.equal(unsupportedMirror.isSupported(), false);
  const unsupPut = await unsupportedMirror.put(ALLOWED_OPERATIONAL_IDB_KEY, env1);
  assert.equal(unsupPut.ok, false);
  assert.equal(unsupPut.status, "unsupported");
  assert.equal(unsupPut.errorCode, "UNSUPPORTED");

  assert.equal(mock.getActiveConnections(), 0);
  assert.ok(mock.openedDbs.every((d) => d.closed));
});

test("C3-C1.2. Coda FIFO garantisce ordine stretto su put/get/delete concorrenti anche con latenze inverse", async () => {
  const events: string[] = [];
  // La prima operazione è molto più lenta delle successive: senza FIFO, put rev1 sovrascriverebbe delete/put rev2
  const mock = createMockIdbFactory({
    openDelayMs: (idx) => (idx === 1 ? 35 : 2),
    txDelayMs: (idx) => (idx === 1 ? 30 : 2),
    onLog: (ev) => events.push(ev),
  });

  const mirror = new IndexedDbMirror({
    dbName: "c3c_test_fifo_single",
    idbFactory: mock.factory,
  });

  const env1 = makeOperationalEnvelope(1, "Rev 1 lenta");
  const env2 = makeOperationalEnvelope(2, "Rev 2 veloce");

  const [r1, r2, r3, r4] = await Promise.all([
    mirror.put(ALLOWED_OPERATIONAL_IDB_KEY, env1),
    mirror.delete(ALLOWED_OPERATIONAL_IDB_KEY),
    mirror.put(ALLOWED_OPERATIONAL_IDB_KEY, env2),
    mirror.get(ALLOWED_OPERATIONAL_IDB_KEY),
  ]);

  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, true);
  assert.equal(r4.ok, true);
  assert.equal(r4.found, true);
  assert.equal(r4.value, env2);

  // Verifica ordine stretto di completamento rispetto all'avvio: tx1 completa prima che open2 inizi
  const tx1CompleteIdx = events.indexOf("tx:complete:1:put");
  const open2StartIdx = events.indexOf("open:start:2");
  const tx2CompleteIdx = events.indexOf("tx:complete:2:delete");
  const open3StartIdx = events.indexOf("open:start:3");
  assert.ok(tx1CompleteIdx !== -1 && open2StartIdx > tx1CompleteIdx);
  assert.ok(tx2CompleteIdx !== -1 && open3StartIdx > tx2CompleteIdx);
  assert.equal(mock.getActiveConnections(), 0);
});

test("C3-C1.3. Operazioni concorrenti tra più istanze sullo stesso dbName sono serializzate; dbName diversi restano isolati", async () => {
  const events: string[] = [];
  const sharedMock = createMockIdbFactory({
    openDelayMs: (idx) => (idx === 1 ? 30 : 2),
    txDelayMs: (idx) => (idx === 1 ? 25 : 2),
    onLog: (ev) => events.push(ev),
  });
  const otherMock = createMockIdbFactory();

  // Simula due istanze indipendenti (es. due DataRepository o pannelli) sullo stesso database
  const mirrorA = new IndexedDbMirror({
    dbName: "c3c_shared_db",
    idbFactory: sharedMock.factory,
  });
  const mirrorB = new IndexedDbMirror({
    dbName: "c3c_shared_db",
    idbFactory: sharedMock.factory,
  });
  const otherDbMirror = new IndexedDbMirror({
    dbName: "c3c_other_db",
    idbFactory: otherMock.factory,
  });

  const envA = makeOperationalEnvelope(1, "Istanza A");
  const envB = makeOperationalEnvelope(2, "Istanza B");
  const envOther = makeOperationalEnvelope(9, "Altro DB");

  const startOther = Date.now();
  const [resA, resB, resOther] = await Promise.all([
    mirrorA.put(ALLOWED_OPERATIONAL_IDB_KEY, envA),
    mirrorB.put(ALLOWED_OPERATIONAL_IDB_KEY, envB),
    otherDbMirror.put(ALLOWED_OPERATIONAL_IDB_KEY, envOther),
  ]);
  const elapsedOther = Date.now() - startOther;

  assert.equal(resA.ok, true);
  assert.equal(resB.ok, true);
  assert.equal(resOther.ok, true);
  // Verifica che mirrorB sia partito solo dopo la chiusura/completamento di mirrorA
  assert.ok(events.indexOf("open:start:2") > events.indexOf("tx:complete:1:put"));
  // La lettura finale su mirrorA deve vedere envB (non sovrascritto da mirrorA lenta)
  const finalRead = await mirrorA.get(ALLOWED_OPERATIONAL_IDB_KEY);
  assert.equal(finalRead.value, envB);
  assert.ok(elapsedOther >= 0);
  assert.equal(sharedMock.getActiveConnections(), 0);
  assert.equal(otherMock.getActiveConnections(), 0);
});

test("C3-C1.4. La coda FIFO avanza normalmente dopo una Promise rigettata e dopo errori di scrittura", async () => {
  const dbName = "c3c_test_queue_recovery";
  // 1. Test diretto della coda con una Promise rigettata
  const rejectingTask = enqueueIndexedDbTask(dbName, async () => {
    throw new Error("Simulated queue task rejection");
  });
  const recoveringTask = enqueueIndexedDbTask(dbName, async () => "ok-after-rejection");

  await assert.rejects(rejectingTask, /Simulated queue task rejection/);
  assert.equal(await recoveringTask, "ok-after-rejection");

  // 2. Test su IndexedDbMirror: prima operazione fallisce, la seconda riesce e persiste
  const mock = createMockIdbFactory({
    txAbortError: (txIndex) =>
      txIndex === 1 ? makeDomLikeError("AbortError", "Aborted first write") : undefined,
  });
  const mirror = new IndexedDbMirror({ dbName, idbFactory: mock.factory });

  const env1 = makeOperationalEnvelope(1, "Fallita");
  const env2 = makeOperationalEnvelope(2, "Riuscita");

  const [failRes, okRes, getRes] = await Promise.all([
    mirror.put(ALLOWED_OPERATIONAL_IDB_KEY, env1),
    mirror.put(ALLOWED_OPERATIONAL_IDB_KEY, env2),
    mirror.get(ALLOWED_OPERATIONAL_IDB_KEY),
  ]);

  assert.equal(failRes.ok, false);
  assert.equal(failRes.errorCode, "ABORT_ERROR");
  assert.equal(okRes.ok, true);
  assert.equal(getRes.ok, true);
  assert.equal(getRes.value, env2);
  assert.equal(mock.getActiveConnections(), 0);
});

test("C3-C1.5. Gestione onblocked con timeout, chiusura connessione tardiva e recupero se sbloccata in tempo", async () => {
  // Caso A: onblocked persistente scade dopo blockedTimeoutMs e chiude eventuale connessione tardiva
  const blockedMock = createMockIdbFactory({
    blockForever: (openIndex) => openIndex === 1,
    lateSuccessAfterMs: 60,
  });
  const mirrorBlocked = new IndexedDbMirror({
    dbName: "c3c_test_blocked_timeout",
    idbFactory: blockedMock.factory,
    blockedTimeoutMs: 20,
    openTimeoutMs: 100,
  });

  const env1 = makeOperationalEnvelope(1, "Blocked");
  const blockedRes = await mirrorBlocked.put(ALLOWED_OPERATIONAL_IDB_KEY, env1);
  assert.equal(blockedRes.ok, false);
  assert.equal(blockedRes.blocked, true);
  assert.equal(blockedRes.timedOut, true);
  assert.equal(blockedRes.errorCode, "BLOCKED_TIMEOUT");

  // Attende la onsuccess tardiva e verifica che la connessione tardiva sia stata chiusa
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(blockedMock.getActiveConnections(), 0);
  assert.ok(blockedMock.openedDbs.every((d) => d.closed));

  // La coda continua a funzionare dopo il timeout
  const nextRes = await mirrorBlocked.put(ALLOWED_OPERATIONAL_IDB_KEY, env1);
  assert.equal(nextRes.ok, true);

  // Caso B: onblocked che si sblocca prima del timeout completa regolarmente
  const unblockedMock = createMockIdbFactory({
    blockForever: true,
    unblockAfterMs: 15,
  });
  const mirrorUnblocked = new IndexedDbMirror({
    dbName: "c3c_test_unblocked_ok",
    idbFactory: unblockedMock.factory,
    blockedTimeoutMs: 120,
    openTimeoutMs: 200,
  });

  const okRes = await mirrorUnblocked.put(ALLOWED_OPERATIONAL_IDB_KEY, env1);
  assert.equal(okRes.ok, true);
  assert.equal(okRes.blocked, true);
  assert.equal(unblockedMock.getActiveConnections(), 0);
});

test("C3-C1.6. Gestione onversionchange con chiusura immediata della connessione e fail-closed", async () => {
  const vcMock = createMockIdbFactory({
    fireVersionChangeOnOpen: true,
  });
  const mirror = new IndexedDbMirror({
    dbName: "c3c_test_versionchange",
    idbFactory: vcMock.factory,
  });

  const res = await mirror.put(ALLOWED_OPERATIONAL_IDB_KEY, makeOperationalEnvelope(1));
  assert.equal(res.ok, false);
  assert.equal(res.versionChangeDetected, true);
  assert.equal(res.errorCode, "INVALID_STATE_ERROR");
  assert.equal(res.classifiedError, "InvalidStateError");
  assert.equal(vcMock.getActiveConnections(), 0);
  assert.ok(vcMock.openedDbs.every((d) => d.closed && d.closeCalls >= 1));

  // Versionchange durante la transazione chiude la connessione senza lasciare Promise appese
  const vcMidTxMock = createMockIdbFactory({
    fireVersionChangeMidTx: true,
  });
  const mirrorMid = new IndexedDbMirror({
    dbName: "c3c_test_versionchange_mid",
    idbFactory: vcMidTxMock.factory,
  });
  const midRes = await mirrorMid.delete(ALLOWED_OPERATIONAL_IDB_KEY);
  assert.equal(midRes.ok, false);
  assert.equal(midRes.versionChangeDetected, true);
  assert.equal(vcMidTxMock.getActiveConnections(), 0);
});

test("C3-C1.7. Gestione onabort, onerror, VersionError, UnknownError, QuotaExceededError e SecurityError sincrono con classificazione e finally close", async () => {
  // 1. onabort
  const abortMock = createMockIdbFactory({
    txAbortError: null,
  });
  const abortMirror = new IndexedDbMirror({ dbName: "c3c_err_abort", idbFactory: abortMock.factory });
  const abortRes = await abortMirror.put(ALLOWED_OPERATIONAL_IDB_KEY, makeOperationalEnvelope(1));
  assert.equal(abortRes.ok, false);
  assert.equal(abortRes.aborted, true);
  assert.equal(abortRes.errorCode, "ABORT_ERROR");
  assert.equal(abortRes.classifiedError, "AbortError");
  assert.equal(abortMock.getActiveConnections(), 0);

  // 2. onerror su open (VersionError) e su tx (UnknownError)
  const versionMock = createMockIdbFactory({
    asyncOpenError: makeDomLikeError("VersionError", "Requested version lower than existing", 25),
  });
  const versionMirror = new IndexedDbMirror({ dbName: "c3c_err_ver", idbFactory: versionMock.factory });
  const versionRes = await versionMirror.get(ALLOWED_OPERATIONAL_IDB_KEY);
  assert.equal(versionRes.ok, false);
  assert.equal(versionRes.errorCode, "VERSION_ERROR");
  assert.equal(versionRes.classifiedError, "VersionError");

  const unknownMock = createMockIdbFactory({
    txError: makeDomLikeError("WeirdCustomError", "Something unexpected"),
  });
  const unknownMirror = new IndexedDbMirror({ dbName: "c3c_err_unknown", idbFactory: unknownMock.factory });
  const unknownRes = await unknownMirror.delete(ALLOWED_OPERATIONAL_IDB_KEY);
  assert.equal(unknownRes.ok, false);
  assert.equal(unknownRes.errorCode, "UNKNOWN_ERROR");
  assert.equal(unknownRes.classifiedError, "UnknownError");
  assert.equal(unknownMock.getActiveConnections(), 0);

  // 3. SecurityError sincrono su indexedDB.open()
  const secMock = createMockIdbFactory({
    syncOpenError: makeDomLikeError("SecurityError", "Access to IndexedDB denied", 18),
  });
  const secMirror = new IndexedDbMirror({ dbName: "c3c_err_sec", idbFactory: secMock.factory });
  const secRes = await secMirror.put(ALLOWED_OPERATIONAL_IDB_KEY, makeOperationalEnvelope(1));
  assert.equal(secRes.ok, false);
  assert.equal(secRes.errorCode, "SECURITY_ERROR");
  assert.equal(secRes.classifiedError, "SecurityError");

  // 4. QuotaExceededError su store.put / tx e chiusura in finally
  const quotaMock = createMockIdbFactory({
    txError: makeDomLikeError("QuotaExceededError", "IndexedDB storage quota exceeded", 22),
  });
  const quotaMirror = new IndexedDbMirror({ dbName: "c3c_err_quota", idbFactory: quotaMock.factory });
  const quotaRes = await quotaMirror.put(ALLOWED_OPERATIONAL_IDB_KEY, makeOperationalEnvelope(1));
  assert.equal(quotaRes.ok, false);
  assert.equal(quotaRes.errorCode, "QUOTA_EXCEEDED");
  assert.equal(quotaRes.classifiedError, "QuotaExceededError");
  assert.equal(quotaMock.getActiveConnections(), 0);
  assert.ok(quotaMock.openedDbs.every((d) => d.closed));

  // 5. Eccezione sincrona su db.transaction -> db.close() comunque chiamata in finally
  const txThrowMock = createMockIdbFactory({
    txCreateError: makeDomLikeError("InvalidStateError", "Transaction cannot start"),
  });
  const txThrowMirror = new IndexedDbMirror({ dbName: "c3c_err_tx_throw", idbFactory: txThrowMock.factory });
  const txThrowRes = await txThrowMirror.get(ALLOWED_OPERATIONAL_IDB_KEY);
  assert.equal(txThrowRes.ok, false);
  assert.equal(txThrowRes.errorCode, "INVALID_STATE_ERROR");
  assert.equal(txThrowMock.getActiveConnections(), 0);
  assert.equal(txThrowMock.openedDbs[0].closed, true);

  // 6. SecurityError sincrono anche sul getter globale indexedDB
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    get() {
      throw makeDomLikeError("SecurityError", "indexedDB getter blocked");
    },
  });
  try {
    const globalSecMirror = new IndexedDbMirror({ dbName: "c3c_err_global_sec" });
    assert.equal(globalSecMirror.isSupported(), false);
    const res = await globalSecMirror.get(ALLOWED_OPERATIONAL_IDB_KEY);
    assert.equal(res.ok, false);
    assert.equal(res.errorCode, "SECURITY_ERROR");
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "indexedDB", originalDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).indexedDB;
    }
  }

  // Classificazione helper diretta
  assert.equal(classifyIndexedDbError(makeDomLikeError("QuotaExceededError")).errorCode, "QUOTA_EXCEEDED");
  assert.equal(classifyIndexedDbError(makeDomLikeError("SecurityError")).errorCode, "SECURITY_ERROR");
  assert.equal(classifyIndexedDbError(makeDomLikeError("AbortError")).errorCode, "ABORT_ERROR");
  assert.equal(classifyIndexedDbError(makeDomLikeError("InvalidStateError")).errorCode, "INVALID_STATE_ERROR");
  assert.equal(classifyIndexedDbError(makeDomLikeError("VersionError")).errorCode, "VERSION_ERROR");
  assert.equal(classifyIndexedDbError(new Error("generic")).errorCode, "UNKNOWN_ERROR");
});

test("C3-C1.8. Allowlist rigorosa rifiuta chiavi personali/cognitive/backup e domini non operational", async () => {
  const mock = createMockIdbFactory();
  const mirror = new IndexedDbMirror({
    dbName: "c3c_test_allowlist",
    idbFactory: mock.factory,
  });

  const forbiddenKeys = [
    MEMORY_STORAGE_KEYS.consent,
    MEMORY_STORAGE_KEYS.shortTerm,
    MEMORY_STORAGE_KEYS.longTerm,
    MEMORY_STORAGE_KEYS.checkIns,
    MEMORY_STORAGE_KEYS.emotionalTrends,
    MEMORY_STORAGE_KEYS.missions,
    MEMORY_STORAGE_KEYS.growthGoals,
    "aura_learning_consent_v1",
    "aura_knowledge_evolution_v1",
    "aura_autonomy_audit_v1",
    "aura_operational_backup_v1",
    "arbitrary_key",
    "",
  ];

  const validEnv = makeOperationalEnvelope(1, "Operativo");
  for (const key of forbiddenKeys) {
    const putRes = await mirror.put(key, validEnv);
    assert.equal(putRes.ok, false);
    assert.equal(putRes.status, "rejected");
    assert.equal(putRes.errorCode, "REJECTED_KEY");

    const getRes = await mirror.get(key);
    assert.equal(getRes.ok, false);
    assert.equal(getRes.status, "rejected");
    assert.equal(getRes.found, false);
    assert.equal(getRes.value, null);
    assert.equal(getRes.errorCode, "REJECTED_KEY");

    const delRes = await mirror.delete(key);
    assert.equal(delRes.ok, false);
    assert.equal(delRes.status, "rejected");
    assert.equal(delRes.errorCode, "REJECTED_KEY");
  }

  // Nessuna apertura DB deve essere avvenuta per chiavi rifiutate
  assert.equal(mock.getOpenCount(), 0);

  // Rifiuto envelope di domini non operational o con campi personali
  const badValues = [
    JSON.stringify({ id: ALLOWED_OPERATIONAL_IDB_KEY, domain: "ai_memory", payload: {} }),
    JSON.stringify({ id: ALLOWED_OPERATIONAL_IDB_KEY, domain: "session", payload: {} }),
    JSON.stringify({ id: ALLOWED_OPERATIONAL_IDB_KEY, domain: "technical", payload: {} }),
    JSON.stringify({ id: ALLOWED_OPERATIONAL_IDB_KEY, payload: { plans: [] } }),
    JSON.stringify({ id: ALLOWED_OPERATIONAL_IDB_KEY, domain: "operational", payload: { shortTermMemory: [] } }),
    "not-json-at-all",
  ];

  for (const val of badValues) {
    const res = await mirror.put(ALLOWED_OPERATIONAL_IDB_KEY, val);
    assert.equal(res.ok, false);
    assert.equal(res.status, "rejected");
    assert.equal(res.errorCode, "REJECTED_DOMAIN");
  }
  assert.equal(mock.getOpenCount(), 0);

  // Anche in lettura, se il DB contenesse un record corrotto o di dominio non operational, get() rifiuta fail-closed
  mock.stores.set("c3c_test_allowlist", new Map([[ALLOWED_OPERATIONAL_IDB_KEY, JSON.stringify({ domain: "ai_memory" })]]));
  const badRead = await mirror.get(ALLOWED_OPERATIONAL_IDB_KEY);
  assert.equal(badRead.ok, false);
  assert.equal(badRead.status, "rejected");
  assert.equal(badRead.found, false);
  assert.equal(badRead.value, null);
  assert.equal(badRead.errorCode, "REJECTED_DOMAIN");
});

test("C3-C1.9. Isolamento adapter in-memory e nessuna interferenza con LocalStorageAdapter su errori del mirror", async () => {
  const globalMock = createMockIdbFactory({
    txError: makeDomLikeError("QuotaExceededError", "IDB full"),
  });
  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: globalMock.factory,
  });

  try {
    // 1. MemoryStorageAdapter non interagisce mai con indexedDB
    const memAdapter = new MemoryStorageAdapter();
    assert.equal(memAdapter.trySetItem(ALLOWED_OPERATIONAL_IDB_KEY, makeOperationalEnvelope(1)).ok, true);
    assert.equal(globalMock.getOpenCount(), 0);

    // 2. IndexedDbMirror con idbFactory: null o enabled: false resta isolato dal global indexedDB
    const isolatedNull = new IndexedDbMirror({ dbName: "c3c_isolated_1", idbFactory: null });
    const isolatedDisabled = new IndexedDbMirror({ dbName: "c3c_isolated_2", enabled: false });
    assert.equal(isolatedNull.isSupported(), false);
    assert.equal(isolatedDisabled.isSupported(), false);
    await isolatedNull.put(ALLOWED_OPERATIONAL_IDB_KEY, makeOperationalEnvelope(1));
    await isolatedDisabled.put(ALLOWED_OPERATIONAL_IDB_KEY, makeOperationalEnvelope(1));
    assert.equal(globalMock.getOpenCount(), 0);

    // 3. Un fallimento asincrono del mirror non falsa l'esito sincrono di LocalStorageAdapter
    const map = new Map<string, string>();
    const webStorage: MinimalWebStorage = {
      get length() {
        return map.size;
      },
      key: (i) => Array.from(map.keys())[i] ?? null,
      getItem: (k) => map.get(k) ?? null,
      setItem: (k, v) => {
        map.set(k, v);
      },
      removeItem: (k) => {
        map.delete(k);
      },
    };
    const localAdapter = new LocalStorageAdapter(webStorage);
    const mirror = new IndexedDbMirror({ dbName: "c3c_local_mirror_sep" });
    const payload = makeOperationalEnvelope(1, "Locale valido");

    const localWrite = localAdapter.trySetItem(ALLOWED_OPERATIONAL_IDB_KEY, payload);
    const mirrorWrite = await mirror.put(ALLOWED_OPERATIONAL_IDB_KEY, payload);

    assert.equal(localWrite.ok, true);
    assert.equal(localAdapter.getLastWriteResult()?.ok, true);
    assert.equal(localAdapter.getItem(ALLOWED_OPERATIONAL_IDB_KEY), payload);
    assert.equal(mirrorWrite.ok, false);
    assert.equal(mirrorWrite.errorCode, "QUOTA_EXCEEDED");
    assert.equal(localAdapter.getLastWriteResult()?.ok, true);
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "indexedDB", originalDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).indexedDB;
    }
  }
});

test("C3-C1.10. Più istanze di DataRepository sullo stesso DB condividono la coda FIFO senza rompere le API sincrone", async () => {
  const events: string[] = [];
  const sharedDbMock = createMockIdbFactory({
    openDelayMs: (idx) => (idx === 1 ? 30 : 2),
    txDelayMs: (idx) => (idx === 1 ? 25 : 2),
    onLog: (ev) => events.push(ev),
  });

  const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "indexedDB");
  Object.defineProperty(globalThis, "indexedDB", {
    configurable: true,
    value: sharedDbMock.factory,
  });

  try {
    const sharedStorage = new MemoryStorageAdapter();
    const repo1 = new DataRepository(sharedStorage);
    const repo2 = new DataRepository(sharedStorage);

    const plan1 = createPlan({
      declaredGoal: "Piano Repo 1",
      horizon: "daily",
      consentEnabled: false,
    });
    const plan2 = createPlan({
      declaredGoal: "Piano Repo 2",
      horizon: "weekly",
      consentEnabled: false,
    });

    // API sincrone restano sincrone
    const saved1 = repo1.savePlans([plan1]);
    const saved2 = repo2.savePlans([plan1, plan2]);
    assert.equal((saved1 as unknown) instanceof Promise, false);
    assert.equal((saved2 as unknown) instanceof Promise, false);
    assert.equal(repo1.getLastWriteResult()?.ok, true);
    assert.equal(repo2.getLastWriteResult()?.ok, true);

    // Accoda una lettura finale sullo stesso database name predefinito per attendere il drenaggio FIFO
    const observerMirror = new IndexedDbMirror();
    const idbFinal = await observerMirror.get(ALLOWED_OPERATIONAL_IDB_KEY);
    assert.equal(idbFinal.ok, true);
    assert.equal(idbFinal.found, true);
    assert.ok(idbFinal.value);
    const parsed = JSON.parse(idbFinal.value);
    assert.equal(parsed.domain, "operational");
    assert.equal(parsed.payload.plans.length, 2);
    assert.ok(events.indexOf("open:start:2") > events.indexOf("tx:complete:1:put"));
    assert.equal(sharedDbMock.getActiveConnections(), 0);
  } finally {
    if (originalDescriptor) {
      Object.defineProperty(globalThis, "indexedDB", originalDescriptor);
    } else {
      delete (globalThis as Record<string, unknown>).indexedDB;
    }
  }
});

