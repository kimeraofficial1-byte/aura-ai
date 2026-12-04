import {
  CURRENT_SCHEMA_VERSION,
  type IndexedDbClassifiedErrorName,
  type IndexedDbErrorCode,
  type IndexedDbMirrorOperationResult,
  type IndexedDbMirrorOptions,
  type IndexedDbMirrorPort,
  type IndexedDbMirrorReadResult,
  type IndexedDbMirrorWriteResult,
  type OperationalMirrorRecordKind,
  type RecoveryValidationErrorCode,
  type StorageAdapter,
  type StorageErrorCode,
  type StorageReadResult,
  type StorageWriteResult,
} from "./types";

export interface MinimalWebStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  length?: number;
  key?: (index: number) => string | null;
}

const STORAGE_AVAILABILITY_PROBE_KEY = "__aura_storage_probe__";

export function isStorageSecurityError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: unknown; code?: unknown; message?: unknown };
  return (
    record.name === "SecurityError" ||
    record.code === 18 ||
    (typeof record.message === "string" &&
      record.message.toLowerCase().includes("securityerror"))
  );
}

export function isStorageQuotaExceededError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { name?: unknown; code?: unknown; message?: unknown };
  return (
    record.name === "QuotaExceededError" ||
    record.name === "NS_ERROR_DOM_QUOTA_REACHED" ||
    record.code === 22 ||
    record.code === 1014 ||
    (typeof record.message === "string" &&
      /quotaexceeded|quota exceeded|ns_error_dom_quota_reached/i.test(record.message))
  );
}

export function classifyStorageError(error: unknown): {
  errorCode: StorageErrorCode;
  errorName: string;
  message: string;
} {
  const errorName =
    error && typeof error === "object" && typeof (error as { name?: unknown }).name === "string"
      ? (error as { name: string }).name
      : error instanceof Error
      ? error.name
      : "StorageError";
  const message =
    error instanceof Error
      ? error.message
      : error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "Errore di accesso allo storage";

  if (isStorageQuotaExceededError(error)) {
    return { errorCode: "QUOTA_EXCEEDED", errorName, message };
  }
  if (isStorageSecurityError(error)) {
    return { errorCode: "SECURITY_ERROR", errorName, message };
  }
  return { errorCode: "WRITE_ERROR", errorName, message };
}

export function safeAdapterGetItem(adapter: StorageAdapter, key: string): StorageReadResult {
  if (typeof adapter.tryGetItem === "function") {
    return adapter.tryGetItem(key);
  }
  try {
    if (!adapter.isAvailable()) {
      return { ok: false, value: null, errorCode: "STORAGE_UNAVAILABLE" };
    }
    return { ok: true, value: adapter.getItem(key) };
  } catch (error) {
    const classified = classifyStorageError(error);
    return {
      ok: false,
      value: null,
      errorCode: classified.errorCode,
      errorName: classified.errorName,
      message: classified.message,
    };
  }
}

export function safeAdapterSetItem(
  adapter: StorageAdapter,
  key: string,
  value: string
): StorageWriteResult {
  if (typeof adapter.trySetItem === "function") {
    return adapter.trySetItem(key, value);
  }
  try {
    if (!adapter.isAvailable()) {
      return {
        ok: false,
        status: "unverifiable",
        errorCode: "STORAGE_UNAVAILABLE",
        message: "Storage adapter non disponibile.",
      };
    }
    adapter.setItem(key, value);
    return { ok: true, status: "succeeded" };
  } catch (error) {
    const classified = classifyStorageError(error);
    return {
      ok: false,
      status: "failed",
      errorCode: classified.errorCode,
      errorName: classified.errorName,
      message: classified.message,
    };
  }
}

export function safeAdapterRemoveItem(
  adapter: StorageAdapter,
  key: string
): StorageWriteResult {
  if (typeof adapter.tryRemoveItem === "function") {
    return adapter.tryRemoveItem(key);
  }
  try {
    if (!adapter.isAvailable()) {
      return {
        ok: false,
        status: "unverifiable",
        errorCode: "STORAGE_UNAVAILABLE",
        message: "Storage adapter non disponibile.",
      };
    }
    adapter.removeItem(key);
    return { ok: true, status: "succeeded" };
  } catch (error) {
    const classified = classifyStorageError(error);
    return {
      ok: false,
      status: "failed",
      errorCode: classified.errorCode,
      errorName: classified.errorName,
      message: classified.message,
    };
  }
}

function hasMinimalStorageMethods(candidate: unknown): candidate is MinimalWebStorage {
  if (!candidate || typeof candidate !== "object") return false;
  const record = candidate as Partial<MinimalWebStorage>;
  return (
    typeof record.getItem === "function" &&
    typeof record.setItem === "function" &&
    typeof record.removeItem === "function"
  );
}

function resolveBrowserLocalStorageSafe(): {
  storage: MinimalWebStorage | null;
  accessBlocked: boolean;
  lastErrorName: string | null;
} {
  try {
    if (typeof window === "undefined") {
      return { storage: null, accessBlocked: false, lastErrorName: null };
    }
    const browserStorage = window.localStorage;
    if (!hasMinimalStorageMethods(browserStorage)) {
      return { storage: null, accessBlocked: false, lastErrorName: null };
    }
    return { storage: browserStorage, accessBlocked: false, lastErrorName: null };
  } catch (error) {
    const errorName =
      error && typeof error === "object" && typeof (error as { name?: unknown }).name === "string"
        ? (error as { name: string }).name
        : "StorageAccessError";
    return {
      storage: null,
      accessBlocked: true,
      lastErrorName: errorName,
    };
  }
}

/**
 * Adapter basato su localStorage (o storage iniettabile per test deterministici).
 */
export class LocalStorageAdapter implements StorageAdapter {
  readonly name = "LocalStorageAdapter";
  private readonly storage: MinimalWebStorage | null;
  private readonly accessBlocked: boolean;
  private readonly lastAccessErrorName: string | null;
  private lastWriteResult: StorageWriteResult | null = null;

  constructor(storage?: MinimalWebStorage | null) {
    if (storage !== undefined) {
      if (storage === null) {
        this.storage = null;
        this.accessBlocked = false;
        this.lastAccessErrorName = null;
      } else if (hasMinimalStorageMethods(storage)) {
        this.storage = storage;
        this.accessBlocked = false;
        this.lastAccessErrorName = null;
      } else {
        this.storage = null;
        this.accessBlocked = true;
        this.lastAccessErrorName = "InvalidStorageInterface";
      }
    } else {
      const resolved = resolveBrowserLocalStorageSafe();
      this.storage = resolved.storage;
      this.accessBlocked = resolved.accessBlocked;
      this.lastAccessErrorName = resolved.lastErrorName;
    }
  }

  wasAccessBlocked(): boolean {
    return this.accessBlocked;
  }

  getLastAccessErrorName(): string | null {
    return this.lastAccessErrorName;
  }

  getLastWriteResult(): StorageWriteResult | null {
    return this.lastWriteResult ? { ...this.lastWriteResult } : null;
  }

  private createUnavailableResult(): StorageWriteResult {
    return {
      ok: false,
      status: "unverifiable",
      errorCode: this.accessBlocked ? "SECURITY_ERROR" : "STORAGE_UNAVAILABLE",
      errorName: this.lastAccessErrorName ?? undefined,
      message: this.accessBlocked
        ? "Accesso allo storage bloccato da policy di sicurezza."
        : "Storage locale non disponibile.",
    };
  }

  isAvailable(): boolean {
    if (!this.storage || this.accessBlocked) return false;
    try {
      if (!hasMinimalStorageMethods(this.storage)) {
        return false;
      }
      this.storage.setItem(STORAGE_AVAILABILITY_PROBE_KEY, "1");
      this.storage.removeItem(STORAGE_AVAILABILITY_PROBE_KEY);
      return true;
    } catch (error) {
      if (isStorageSecurityError(error)) {
        return false;
      }
      if (isStorageQuotaExceededError(error)) {
        try {
          return typeof this.storage.length === "number" && this.storage.length > 0;
        } catch {
          return false;
        }
      }
      return false;
    }
  }

  tryGetItem(key: string): StorageReadResult {
    if (!this.storage || this.accessBlocked) {
      return {
        ok: false,
        value: null,
        errorCode: this.accessBlocked ? "SECURITY_ERROR" : "STORAGE_UNAVAILABLE",
        errorName: this.lastAccessErrorName ?? undefined,
        message: this.accessBlocked
          ? "Accesso allo storage bloccato da policy di sicurezza."
          : "Storage locale non disponibile.",
      };
    }
    try {
      const value = this.storage.getItem(key);
      if (!this.isAvailable()) {
        return {
          ok: false,
          value: null,
          errorCode: "STORAGE_UNAVAILABLE",
          message: "Storage locale non disponibile.",
        };
      }
      return { ok: true, value };
    } catch (error) {
      const classified = classifyStorageError(error);
      return {
        ok: false,
        value: null,
        errorCode: classified.errorCode,
        errorName: classified.errorName,
        message: classified.message,
      };
    }
  }

  getItem(key: string): string | null {
    if (this.accessBlocked) {
      const err = new Error(
        this.lastAccessErrorName
          ? `Accesso allo storage bloccato (${this.lastAccessErrorName}).`
          : "Accesso allo storage bloccato da policy di sicurezza."
      );
      err.name = this.lastAccessErrorName ?? "SecurityError";
      throw err;
    }
    if (!this.storage) return null;
    return this.storage.getItem(key);
  }

  trySetItem(key: string, value: string): StorageWriteResult {
    if (!this.storage || this.accessBlocked) {
      this.lastWriteResult = this.createUnavailableResult();
      return { ...this.lastWriteResult };
    }
    try {
      this.storage.setItem(key, value);
      this.lastWriteResult = { ok: true, status: "succeeded" };
      return { ...this.lastWriteResult };
    } catch (error) {
      const classified = classifyStorageError(error);
      this.lastWriteResult = {
        ok: false,
        status: "failed",
        errorCode: classified.errorCode,
        errorName: classified.errorName,
        message: classified.message,
      };
      return { ...this.lastWriteResult };
    }
  }

  setItem(key: string, value: string): void {
    if (!this.storage || this.accessBlocked) {
      this.lastWriteResult = this.createUnavailableResult();
      return;
    }
    try {
      this.storage.setItem(key, value);
      this.lastWriteResult = { ok: true, status: "succeeded" };
    } catch (error) {
      const classified = classifyStorageError(error);
      this.lastWriteResult = {
        ok: false,
        status: "failed",
        errorCode: classified.errorCode,
        errorName: classified.errorName,
        message: classified.message,
      };
      throw error;
    }
  }

  tryRemoveItem(key: string): StorageWriteResult {
    if (!this.storage || this.accessBlocked) {
      this.lastWriteResult = this.createUnavailableResult();
      return { ...this.lastWriteResult };
    }
    try {
      this.storage.removeItem(key);
      this.lastWriteResult = { ok: true, status: "succeeded" };
      return { ...this.lastWriteResult };
    } catch (error) {
      const classified = classifyStorageError(error);
      this.lastWriteResult = {
        ok: false,
        status: "failed",
        errorCode: classified.errorCode,
        errorName: classified.errorName,
        message: classified.message,
      };
      return { ...this.lastWriteResult };
    }
  }

  removeItem(key: string): void {
    if (!this.storage || this.accessBlocked) {
      this.lastWriteResult = this.createUnavailableResult();
      return;
    }
    try {
      this.storage.removeItem(key);
      this.lastWriteResult = { ok: true, status: "succeeded" };
    } catch (error) {
      const classified = classifyStorageError(error);
      this.lastWriteResult = {
        ok: false,
        status: "failed",
        errorCode: classified.errorCode,
        errorName: classified.errorName,
        message: classified.message,
      };
      throw error;
    }
  }

  keys(): string[] {
    if (!this.storage || this.accessBlocked) return [];
    try {
      if (typeof this.storage.length === "number" && typeof this.storage.key === "function") {
        const result: string[] = [];
        for (let i = 0; i < this.storage.length; i++) {
          const k = this.storage.key(i);
          if (k) result.push(k);
        }
        return result;
      }
      return [];
    } catch {
      return [];
    }
  }
}

/**
 * Adapter in-memory di fallback per ambienti senza Web Storage.
 */
export class MemoryStorageAdapter implements StorageAdapter {
  readonly name = "MemoryStorageAdapter";
  private readonly map = new Map<string, string>();
  private lastWriteResult: StorageWriteResult | null = null;

  isAvailable(): boolean {
    return true;
  }

  tryGetItem(key: string): StorageReadResult {
    return {
      ok: true,
      value: this.map.get(key) ?? null,
    };
  }

  getItem(key: string): string | null {
    return this.map.get(key) ?? null;
  }

  getLastWriteResult(): StorageWriteResult | null {
    return this.lastWriteResult ? { ...this.lastWriteResult } : null;
  }

  trySetItem(key: string, value: string): StorageWriteResult {
    this.map.set(key, value);
    this.lastWriteResult = { ok: true, status: "succeeded" };
    return { ...this.lastWriteResult };
  }

  setItem(key: string, value: string): void {
    this.map.set(key, value);
    this.lastWriteResult = { ok: true, status: "succeeded" };
  }

  tryRemoveItem(key: string): StorageWriteResult {
    this.map.delete(key);
    this.lastWriteResult = { ok: true, status: "succeeded" };
    return { ...this.lastWriteResult };
  }

  removeItem(key: string): void {
    this.map.delete(key);
    this.lastWriteResult = { ok: true, status: "succeeded" };
  }

  keys(): string[] {
    return Array.from(this.map.keys());
  }
}

export const ALLOWED_OPERATIONAL_IDB_KEY = "aura_operational_data_v1";
export const ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY = "aura_operational_tombstone_v1";
export const ALLOWED_OPERATIONAL_IDB_KEYS: readonly string[] = [
  ALLOWED_OPERATIONAL_IDB_KEY,
  ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
];

const DEFAULT_IDB_DB_NAME = "aura_operational_db_v1";
const DEFAULT_IDB_STORE_NAME = "kv_store";
const DEFAULT_IDB_VERSION = 1;
const DEFAULT_IDB_OPEN_TIMEOUT_MS = 2000;
const DEFAULT_IDB_BLOCKED_TIMEOUT_MS = 1000;
const DEFAULT_IDB_TX_TIMEOUT_MS = 3000;

const VALID_RECORD_SOURCES = new Set<string>(["user", "migration", "import", "engine"]);

const FORBIDDEN_PERSONAL_ENVELOPE_FIELDS: readonly string[] = [
  "shortTermMemory",
  "longTermMemory",
  "emotionalTrends",
  "checkIns",
  "aiMemoryConsent",
  "learningConsent",
  "authorizations",
  "knowledgeEntries",
];

const FORBIDDEN_TOMBSTONE_DATA_FIELDS: readonly string[] = [
  "payload",
  "plans",
  "missions",
  "growthGoals",
  "preferences",
];

const indexedDbQueues = new Map<string, Promise<void>>();

/**
 * Serializza le task IndexedDB in ordine FIFO per database name.
 * Una task fallita o rigettata non blocca mai le task successive.
 */
export async function enqueueIndexedDbTask<T>(
  dbName: string,
  task: () => Promise<T>
): Promise<T> {
  const previous = indexedDbQueues.get(dbName) ?? Promise.resolve();
  const currentRun = previous.catch(() => undefined).then(() => task());
  const settledTail = currentRun.then(
    () => undefined,
    () => undefined
  );
  indexedDbQueues.set(dbName, settledTail);
  void settledTail.finally(() => {
    if (indexedDbQueues.get(dbName) === settledTail) {
      indexedDbQueues.delete(dbName);
    }
  });
  return currentRun;
}

export function isAllowedOperationalIdbKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    (key === ALLOWED_OPERATIONAL_IDB_KEY || key === ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY)
  );
}

function containsForbiddenPersonalField(
  value: unknown,
  seen: WeakSet<object> = new WeakSet<object>()
): boolean {
  if (!value || typeof value !== "object") return false;
  if (seen.has(value)) return false;
  seen.add(value);

  if (Array.isArray(value)) {
    for (const item of value) {
      if (containsForbiddenPersonalField(item, seen)) {
        return true;
      }
    }
    return false;
  }

  const record = value as Record<string, unknown>;
  for (const field of FORBIDDEN_PERSONAL_ENVELOPE_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(record, field)) {
      return true;
    }
  }
  for (const key of Object.keys(record)) {
    if (containsForbiddenPersonalField(record[key], seen)) {
      return true;
    }
  }
  return false;
}

function isPlainNonArrayObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function validateTombstoneObject(
  record: Record<string, unknown>,
  maxSupportedSchemaVersion: number
):
  | { ok: true; recordKind: "deletion_tombstone" }
  | { ok: false; reason: string; validationErrorCode: RecoveryValidationErrorCode } {
  if (record.domain !== "operational") {
    return {
      ok: false,
      validationErrorCode: "REJECTED_DOMAIN",
      reason: `Dominio tombstone non autorizzato per IndexedDB (${String(record.domain ?? "missing")}).`,
    };
  }
  if (containsForbiddenPersonalField(record)) {
    return {
      ok: false,
      validationErrorCode: "REJECTED_DOMAIN",
      reason: "Rilevati campi personali o sensibili non ammessi nel tombstone IndexedDB.",
    };
  }
  if (record.recordType !== "operational_tombstone") {
    return {
      ok: false,
      validationErrorCode: "INVALID_TOMBSTONE",
      reason: "Tombstone operativo non valido: 'recordType' mancante o non conforme.",
    };
  }
  if (record.id !== ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY) {
    return {
      ok: false,
      validationErrorCode: "INVALID_TOMBSTONE",
      reason: `ID tombstone non valido o non autorizzato (${String(record.id ?? "missing")}).`,
    };
  }
  for (const dataField of FORBIDDEN_TOMBSTONE_DATA_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(record, dataField)) {
      return {
        ok: false,
        validationErrorCode: "INVALID_TOMBSTONE",
        reason: `Campo snapshot ('${dataField}') non ammesso dentro un tombstone operativo.`,
      };
    }
  }
  if (record.status === "corrupted") {
    return {
      ok: false,
      validationErrorCode: "REJECTED_STATUS",
      reason: "Record tombstone con status 'corrupted' rifiutato fail-closed.",
    };
  }
  if (record.status !== "archived") {
    return {
      ok: false,
      validationErrorCode: "INVALID_TOMBSTONE",
      reason: `Stato tombstone non valido (${String(record.status ?? "missing")}).`,
    };
  }
  if (record.scope !== "operational_only") {
    return {
      ok: false,
      validationErrorCode: "INVALID_TOMBSTONE",
      reason: `Scope tombstone non valido (${String(record.scope ?? "missing")}).`,
    };
  }
  if (typeof record.source !== "string" || !VALID_RECORD_SOURCES.has(record.source)) {
    return {
      ok: false,
      validationErrorCode: "INVALID_TOMBSTONE",
      reason: `Sorgente tombstone non valida (${String(record.source ?? "missing")}).`,
    };
  }
  if (
    typeof record.schemaVersion !== "number" ||
    !Number.isInteger(record.schemaVersion) ||
    record.schemaVersion < 1
  ) {
    return {
      ok: false,
      validationErrorCode: "INVALID_TOMBSTONE",
      reason: "Versione schema tombstone mancante o non valida.",
    };
  }
  if (record.schemaVersion > maxSupportedSchemaVersion) {
    return {
      ok: false,
      validationErrorCode: "UNSUPPORTED_FUTURE_SCHEMA",
      reason: `Schema tombstone futuro non supportato (v${record.schemaVersion} > v${maxSupportedSchemaVersion}).`,
    };
  }
  if (
    typeof record.deletedAt !== "string" ||
    record.deletedAt.trim().length === 0 ||
    !Number.isFinite(Date.parse(record.deletedAt))
  ) {
    return {
      ok: false,
      validationErrorCode: "INVALID_TOMBSTONE",
      reason: "Timestamp 'deletedAt' del tombstone mancante o non valido.",
    };
  }
  if (
    typeof record.deletedRevision !== "number" ||
    !Number.isInteger(record.deletedRevision) ||
    record.deletedRevision < 0
  ) {
    return {
      ok: false,
      validationErrorCode: "INVALID_TOMBSTONE",
      reason: "Campo 'deletedRevision' del tombstone non valido.",
    };
  }
  if (record.reason !== undefined && record.reason !== "user_delete") {
    return {
      ok: false,
      validationErrorCode: "INVALID_TOMBSTONE",
      reason: "Campo 'reason' del tombstone non valido.",
    };
  }

  return { ok: true, recordKind: "deletion_tombstone" };
}

function validateActiveEnvelopeObject(
  record: Record<string, unknown>,
  maxSupportedSchemaVersion: number
):
  | { ok: true; recordKind: "active_snapshot" }
  | { ok: false; reason: string; validationErrorCode: RecoveryValidationErrorCode } {
  if (record.domain !== "operational") {
    return {
      ok: false,
      validationErrorCode: "REJECTED_DOMAIN",
      reason: `Dominio non autorizzato per IndexedDB (${String(record.domain ?? "missing")}).`,
    };
  }
  if (containsForbiddenPersonalField(record)) {
    return {
      ok: false,
      validationErrorCode: "REJECTED_DOMAIN",
      reason: "Rilevati campi personali o sensibili non ammessi in IndexedDB.",
    };
  }
  if (
    record.recordType === "operational_tombstone" ||
    record.id === ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY ||
    Object.prototype.hasOwnProperty.call(record, "deletedAt") ||
    Object.prototype.hasOwnProperty.call(record, "deletedRevision")
  ) {
    return {
      ok: false,
      validationErrorCode: "INVALID_TOMBSTONE",
      reason: "Un tombstone non può essere scritto o interpretato come snapshot operativo attivo.",
    };
  }
  if (record.id !== ALLOWED_OPERATIONAL_IDB_KEY) {
    return {
      ok: false,
      validationErrorCode: "INVALID_ENVELOPE",
      reason: `ID envelope non autorizzato per IndexedDB (${String(record.id ?? "missing")}).`,
    };
  }
  if (record.status === "corrupted") {
    return {
      ok: false,
      validationErrorCode: "REJECTED_STATUS",
      reason: "Envelope operativo con status 'corrupted' rifiutato fail-closed.",
    };
  }
  if (record.status !== "active") {
    return {
      ok: false,
      validationErrorCode: "REJECTED_STATUS",
      reason: `Stato envelope operativo non valido (${String(record.status ?? "missing")}).`,
    };
  }
  if (
    typeof record.schemaVersion !== "number" ||
    !Number.isInteger(record.schemaVersion) ||
    record.schemaVersion < 1
  ) {
    return {
      ok: false,
      validationErrorCode: "INVALID_ENVELOPE",
      reason: "Versione schema envelope mancante o non valida.",
    };
  }
  if (record.schemaVersion > maxSupportedSchemaVersion) {
    return {
      ok: false,
      validationErrorCode: "UNSUPPORTED_FUTURE_SCHEMA",
      reason: `Versione schema futura non supportata (v${record.schemaVersion} > v${maxSupportedSchemaVersion}).`,
    };
  }
  if (
    record.revision !== undefined &&
    (typeof record.revision !== "number" || !Number.isInteger(record.revision) || record.revision < 0)
  ) {
    return {
      ok: false,
      validationErrorCode: "INVALID_ENVELOPE",
      reason: "Revisione envelope non valida.",
    };
  }

  const payload = record.payload;
  if (!isPlainNonArrayObject(payload)) {
    return {
      ok: false,
      validationErrorCode: "INVALID_PAYLOAD",
      reason: "Payload operativo IndexedDB mancante o non valido.",
    };
  }
  if (payload.recordType === "operational_tombstone") {
    return {
      ok: false,
      validationErrorCode: "INVALID_TOMBSTONE",
      reason: "Payload operativo contiene un marcatore tombstone non ammesso.",
    };
  }
  if (payload.schemaVersion !== undefined) {
    if (
      typeof payload.schemaVersion !== "number" ||
      !Number.isInteger(payload.schemaVersion) ||
      payload.schemaVersion < 1
    ) {
      return {
        ok: false,
        validationErrorCode: "INVALID_PAYLOAD",
        reason: "Versione schema nel payload operativo non valida.",
      };
    }
    if (payload.schemaVersion > maxSupportedSchemaVersion) {
      return {
        ok: false,
        validationErrorCode: "UNSUPPORTED_FUTURE_SCHEMA",
        reason: `Versione schema futura nel payload non supportata (v${payload.schemaVersion} > v${maxSupportedSchemaVersion}).`,
      };
    }
  }
  if (
    payload.revision !== undefined &&
    (typeof payload.revision !== "number" || !Number.isInteger(payload.revision) || payload.revision < 0)
  ) {
    return {
      ok: false,
      validationErrorCode: "INVALID_PAYLOAD",
      reason: "Revisione nel payload operativo non valida.",
    };
  }
  if (
    !Array.isArray(payload.plans) ||
    !Array.isArray(payload.missions) ||
    !Array.isArray(payload.growthGoals)
  ) {
    return {
      ok: false,
      validationErrorCode: "INVALID_PAYLOAD",
      reason: "Payload operativo incompleto: plans, missions e growthGoals devono essere array.",
    };
  }
  if (payload.preferences !== undefined && !isPlainNonArrayObject(payload.preferences)) {
    return {
      ok: false,
      validationErrorCode: "INVALID_PAYLOAD",
      reason: "Campo 'preferences' del payload operativo non valido.",
    };
  }

  return { ok: true, recordKind: "active_snapshot" };
}

export function validateOperationalEnvelopeValue(
  rawValue: unknown,
  options?: {
    key?: string;
    maxSupportedSchemaVersion?: number;
  }
):
  | { ok: true; serialized: string; recordKind: OperationalMirrorRecordKind }
  | { ok: false; reason: string; validationErrorCode: RecoveryValidationErrorCode } {
  const maxSchema =
    typeof options?.maxSupportedSchemaVersion === "number" &&
    Number.isInteger(options.maxSupportedSchemaVersion) &&
    options.maxSupportedSchemaVersion >= 1
      ? options.maxSupportedSchemaVersion
      : CURRENT_SCHEMA_VERSION;

  if (typeof rawValue !== "string" || rawValue.trim().length === 0) {
    return {
      ok: false,
      validationErrorCode: "INVALID_JSON",
      reason: "Il valore destinato a IndexedDB deve essere una stringa JSON operativa non vuota.",
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    return {
      ok: false,
      validationErrorCode: "INVALID_JSON",
      reason: "JSON envelope non valido per IndexedDB.",
    };
  }

  if (!isPlainNonArrayObject(parsed)) {
    return {
      ok: false,
      validationErrorCode: "INVALID_ENVELOPE",
      reason: "Envelope IndexedDB non valido: oggetto JSON richiesto.",
    };
  }

  const targetKey = options?.key;
  if (targetKey !== undefined) {
    if (!isAllowedOperationalIdbKey(targetKey)) {
      return {
        ok: false,
        validationErrorCode: "REJECTED_KEY",
        reason: `Chiave non autorizzata per IndexedDB: ${String(targetKey)}`,
      };
    }
    if (targetKey === ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY) {
      const tombstoneCheck = validateTombstoneObject(parsed, maxSchema);
      if (!tombstoneCheck.ok) return tombstoneCheck;
      return {
        ok: true,
        serialized: rawValue,
        recordKind: tombstoneCheck.recordKind,
      };
    }
    const activeCheck = validateActiveEnvelopeObject(parsed, maxSchema);
    if (!activeCheck.ok) return activeCheck;
    return {
      ok: true,
      serialized: rawValue,
      recordKind: activeCheck.recordKind,
    };
  }

  const looksLikeTombstone =
    parsed.recordType === "operational_tombstone" ||
    parsed.id === ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY;
  if (looksLikeTombstone) {
    const tombstoneCheck = validateTombstoneObject(parsed, maxSchema);
    if (!tombstoneCheck.ok) return tombstoneCheck;
    return {
      ok: true,
      serialized: rawValue,
      recordKind: tombstoneCheck.recordKind,
    };
  }

  const activeCheck = validateActiveEnvelopeObject(parsed, maxSchema);
  if (!activeCheck.ok) return activeCheck;
  return {
    ok: true,
    serialized: rawValue,
    recordKind: activeCheck.recordKind,
  };
}

export function classifyIndexedDbError(error: unknown): {
  errorCode: IndexedDbErrorCode;
  classifiedError: IndexedDbClassifiedErrorName;
  errorName: string;
  message: string;
} {
  const errorName =
    error && typeof error === "object" && typeof (error as { name?: unknown }).name === "string"
      ? (error as { name: string }).name
      : error instanceof Error && error.name
      ? error.name
      : "UnknownError";
  const code =
    error && typeof error === "object" && typeof (error as { code?: unknown }).code === "number"
      ? (error as { code: number }).code
      : undefined;
  const message =
    error instanceof Error && error.message
      ? error.message
      : error && typeof error === "object" && typeof (error as { message?: unknown }).message === "string"
      ? (error as { message: string }).message
      : "Errore operazione IndexedDB";

  if (
    errorName === "QuotaExceededError" ||
    errorName === "NS_ERROR_DOM_QUOTA_REACHED" ||
    code === 22 ||
    code === 1014 ||
    /quotaexceeded|quota exceeded|ns_error_dom_quota_reached/i.test(message)
  ) {
    return {
      errorCode: "QUOTA_EXCEEDED",
      classifiedError: "QuotaExceededError",
      errorName,
      message,
    };
  }

  if (
    errorName === "SecurityError" ||
    code === 18 ||
    /securityerror|security error/i.test(message)
  ) {
    return {
      errorCode: "SECURITY_ERROR",
      classifiedError: "SecurityError",
      errorName,
      message,
    };
  }

  if (
    errorName === "AbortError" ||
    code === 20 ||
    /aborterror|transaction was aborted|aborted/i.test(message)
  ) {
    return {
      errorCode: "ABORT_ERROR",
      classifiedError: "AbortError",
      errorName,
      message,
    };
  }

  if (
    errorName === "InvalidStateError" ||
    code === 11 ||
    /invalidstateerror|database connection is closing|connection is closing|not open/i.test(
      message
    )
  ) {
    return {
      errorCode: "INVALID_STATE_ERROR",
      classifiedError: "InvalidStateError",
      errorName,
      message,
    };
  }

  if (
    errorName === "VersionError" ||
    code === 25 ||
    /versionerror|less than the existing version/i.test(message)
  ) {
    return {
      errorCode: "VERSION_ERROR",
      classifiedError: "VersionError",
      errorName,
      message,
    };
  }

  if (errorName === "BlockedTimeoutError" || errorName === "TimeoutError") {
    return {
      errorCode: "BLOCKED_TIMEOUT",
      classifiedError: "UnknownError",
      errorName,
      message,
    };
  }

  return {
    errorCode: "UNKNOWN_ERROR",
    classifiedError: "UnknownError",
    errorName: errorName || "UnknownError",
    message,
  };
}

interface OpenedDbLifecycleState {
  blocked: boolean;
  timedOut: boolean;
  aborted: boolean;
  versionChangeDetected: boolean;
  closedUnexpectedly: boolean;
  closingIntentionally: boolean;
  onUnexpectedClose?: (err: Error) => void;
}

class IndexedDbLifecycleError extends Error {
  readonly originalError: unknown;
  readonly blocked: boolean;
  readonly timedOut: boolean;
  readonly aborted: boolean;
  readonly versionChangeDetected: boolean;

  constructor(
    message: string,
    options: {
      name?: string;
      originalError?: unknown;
      blocked?: boolean;
      timedOut?: boolean;
      aborted?: boolean;
      versionChangeDetected?: boolean;
    } = {}
  ) {
    super(message);
    this.name =
      options.name ??
      (options.originalError &&
      typeof options.originalError === "object" &&
      typeof (options.originalError as { name?: unknown }).name === "string"
        ? (options.originalError as { name: string }).name
        : "UnknownError");
    this.originalError = options.originalError;
    this.blocked = Boolean(options.blocked);
    this.timedOut = Boolean(options.timedOut);
    this.aborted = Boolean(options.aborted);
    this.versionChangeDetected = Boolean(options.versionChangeDetected);
  }
}

/**
 * Mirror asincrono su IndexedDB quando disponibile nel browser (Chrome Android / Desktop).
 * Mantiene LocalStorageAdapter come layer sincrono immediato e fallback compatibile.
 * Hardened C3-C1: coda FIFO condivisa per database name, allowlist operativa e ciclo di vita completo.
 */
export class IndexedDbMirror implements IndexedDbMirrorPort {
  private readonly dbName: string;
  private readonly storeName: string;
  private readonly version: number;
  private readonly enabled: boolean;
  private readonly hasCustomFactory: boolean;
  private readonly customFactory: IDBFactory | null;
  private readonly openTimeoutMs: number;
  private readonly blockedTimeoutMs: number;
  private readonly transactionTimeoutMs: number;
  private readonly maxSupportedSchemaVersion: number;
  private lastResult: IndexedDbMirrorOperationResult | null = null;

  constructor(options?: IndexedDbMirrorOptions) {
    this.dbName = options?.dbName?.trim() || DEFAULT_IDB_DB_NAME;
    this.storeName = options?.storeName?.trim() || DEFAULT_IDB_STORE_NAME;
    this.version =
      typeof options?.version === "number" && options.version >= 1
        ? Math.floor(options.version)
        : DEFAULT_IDB_VERSION;
    this.enabled = options?.enabled !== false;
    this.hasCustomFactory = options !== undefined && "idbFactory" in options;
    this.customFactory = options?.idbFactory ?? null;
    this.openTimeoutMs =
      typeof options?.openTimeoutMs === "number" && options.openTimeoutMs > 0
        ? options.openTimeoutMs
        : DEFAULT_IDB_OPEN_TIMEOUT_MS;
    this.blockedTimeoutMs =
      typeof options?.blockedTimeoutMs === "number" && options.blockedTimeoutMs > 0
        ? options.blockedTimeoutMs
        : DEFAULT_IDB_BLOCKED_TIMEOUT_MS;
    this.transactionTimeoutMs =
      typeof options?.transactionTimeoutMs === "number" && options.transactionTimeoutMs > 0
        ? options.transactionTimeoutMs
        : DEFAULT_IDB_TX_TIMEOUT_MS;
    this.maxSupportedSchemaVersion =
      typeof options?.maxSupportedSchemaVersion === "number" &&
      Number.isInteger(options.maxSupportedSchemaVersion) &&
      options.maxSupportedSchemaVersion >= 1
        ? options.maxSupportedSchemaVersion
        : CURRENT_SCHEMA_VERSION;
  }

  getDbName(): string {
    return this.dbName;
  }

  getLastResult(): IndexedDbMirrorOperationResult | null {
    return this.lastResult ? { ...this.lastResult } : null;
  }

  private resolveFactorySafe(): {
    factory: IDBFactory | null;
    securityError: unknown | null;
  } {
    if (!this.enabled) {
      return { factory: null, securityError: null };
    }
    if (this.hasCustomFactory) {
      if (
        this.customFactory &&
        typeof this.customFactory.open === "function"
      ) {
        return { factory: this.customFactory, securityError: null };
      }
      return { factory: null, securityError: null };
    }
    try {
      if (
        typeof indexedDB !== "undefined" &&
        indexedDB &&
        typeof indexedDB.open === "function"
      ) {
        return { factory: indexedDB, securityError: null };
      }
      return { factory: null, securityError: null };
    } catch (error) {
      return { factory: null, securityError: error };
    }
  }

  isSupported(): boolean {
    if (!this.enabled) return false;
    const resolved = this.resolveFactorySafe();
    return resolved.factory !== null && !resolved.securityError;
  }

  private openDb(factory: IDBFactory): Promise<{
    db: IDBDatabase;
    state: OpenedDbLifecycleState;
  }> {
    return new Promise((resolve, reject) => {
      const state: OpenedDbLifecycleState = {
        blocked: false,
        timedOut: false,
        aborted: false,
        versionChangeDetected: false,
        closedUnexpectedly: false,
        closingIntentionally: false,
      };

      let settled = false;
      let openTimer: ReturnType<typeof setTimeout> | null = null;
      let blockedTimer: ReturnType<typeof setTimeout> | null = null;

      const clearTimers = () => {
        if (openTimer !== null) {
          clearTimeout(openTimer);
          openTimer = null;
        }
        if (blockedTimer !== null) {
          clearTimeout(blockedTimer);
          blockedTimer = null;
        }
      };

      const failOnce = (err: unknown, flags?: { blocked?: boolean; timedOut?: boolean; aborted?: boolean }) => {
        if (settled) return;
        settled = true;
        clearTimers();
        const classified = classifyIndexedDbError(err);
        reject(
          new IndexedDbLifecycleError(classified.message, {
            name: classified.errorName,
            originalError: err,
            blocked: flags?.blocked ?? state.blocked,
            timedOut: flags?.timedOut ?? state.timedOut,
            aborted: flags?.aborted ?? state.aborted,
            versionChangeDetected: state.versionChangeDetected,
          })
        );
      };

      let req: IDBOpenDBRequest;
      try {
        req = factory.open(this.dbName, this.version);
      } catch (syncError) {
        failOnce(syncError);
        return;
      }

      openTimer = setTimeout(() => {
        state.timedOut = true;
        const timeoutErr = new Error(
          state.blocked
            ? "Apertura IndexedDB scaduta dopo evento onblocked."
            : "Timeout apertura connessione IndexedDB."
        );
        timeoutErr.name = "BlockedTimeoutError";
        failOnce(timeoutErr, { blocked: state.blocked, timedOut: true });
      }, this.openTimeoutMs);

      req.onupgradeneeded = () => {
        try {
          const upgradeDb = req.result;
          if (upgradeDb && !upgradeDb.objectStoreNames.contains(this.storeName)) {
            upgradeDb.createObjectStore(this.storeName);
          }
          const upgradeTx = req.transaction;
          if (upgradeTx) {
            upgradeTx.onabort = () => {
              state.aborted = true;
              const abortErr =
                upgradeTx.error ??
                Object.assign(new Error("Transazione upgrade IndexedDB abortita."), {
                  name: "AbortError",
                });
              failOnce(abortErr, { aborted: true });
            };
            upgradeTx.onerror = () => {
              failOnce(upgradeTx.error ?? new Error("Errore transazione upgrade IndexedDB."));
            };
          }
        } catch (upgradeError) {
          failOnce(upgradeError);
        }
      };

      req.onblocked = () => {
        state.blocked = true;
        if (settled || blockedTimer !== null) return;
        blockedTimer = setTimeout(() => {
          state.timedOut = true;
          const blockedErr = new Error(
            "Apertura IndexedDB bloccata da un'altra connessione (onblocked timeout)."
          );
          blockedErr.name = "BlockedTimeoutError";
          failOnce(blockedErr, { blocked: true, timedOut: true });
        }, this.blockedTimeoutMs);
      };

      req.onerror = () => {
        failOnce(req.error ?? new Error("Errore apertura IndexedDB."));
      };

      req.onsuccess = () => {
        const db = req.result;
        if (settled) {
          try {
            db.close();
          } catch {
            // Nessuna azione: connessione tardiva chiusa per prevenire leak
          }
          return;
        }
        settled = true;
        clearTimers();

        try {
          db.onversionchange = () => {
            state.versionChangeDetected = true;
            state.closingIntentionally = true;
            try {
              db.close();
            } catch {
              // Ignora errore chiusura su versionchange
            }
          };
        } catch {
          // Alcuni mock minimali potrebbero non esporre setter onversionchange
        }

        try {
          db.onclose = () => {
            if (!state.closingIntentionally) {
              state.closedUnexpectedly = true;
              const closeErr = new Error("Connessione IndexedDB chiusa inattesamente.");
              closeErr.name = "InvalidStateError";
              state.onUnexpectedClose?.(closeErr);
            }
          };
        } catch {
          // onclose opzionale: ignorato se non supportato
        }

        resolve({ db, state });
      };
    });
  }

  private async runTransaction<T>(
    factory: IDBFactory,
    mode: IDBTransactionMode,
    executeRequest: (store: IDBObjectStore) => IDBRequest<T>
  ): Promise<{ value: T; state: OpenedDbLifecycleState }> {
    const { db, state } = await this.openDb(factory);
    let txTimer: ReturnType<typeof setTimeout> | null = null;

    try {
      if (state.versionChangeDetected || state.closedUnexpectedly) {
        const closedErr = new Error(
          "Connessione IndexedDB chiusa prima dell'avvio della transazione."
        );
        closedErr.name = "InvalidStateError";
        throw new IndexedDbLifecycleError(closedErr.message, {
          name: "InvalidStateError",
          originalError: closedErr,
          blocked: state.blocked,
          versionChangeDetected: state.versionChangeDetected,
        });
      }

      const value = await new Promise<T>((resolve, reject) => {
        let settled = false;

        const clearTxTimer = () => {
          if (txTimer !== null) {
            clearTimeout(txTimer);
            txTimer = null;
          }
        };

        const rejectOnce = (err: unknown, abortedFlag = false) => {
          if (settled) return;
          settled = true;
          clearTxTimer();
          if (abortedFlag) {
            state.aborted = true;
          }
          const classified = classifyIndexedDbError(err);
          reject(
            new IndexedDbLifecycleError(classified.message, {
              name: classified.errorName,
              originalError: err,
              blocked: state.blocked,
              timedOut: state.timedOut,
              aborted: state.aborted,
              versionChangeDetected: state.versionChangeDetected,
            })
          );
        };

        state.onUnexpectedClose = (closeErr) => {
          rejectOnce(closeErr, false);
        };

        txTimer = setTimeout(() => {
          state.timedOut = true;
          const timeoutErr = new Error("Timeout transazione IndexedDB.");
          timeoutErr.name = "BlockedTimeoutError";
          rejectOnce(timeoutErr, false);
        }, this.transactionTimeoutMs);

        let req: IDBRequest<T> | undefined;
        let tx: IDBTransaction;
        try {
          tx = db.transaction(this.storeName, mode);
        } catch (txCreateErr) {
          rejectOnce(txCreateErr, false);
          return;
        }

        tx.oncomplete = () => {
          if (settled) return;
          settled = true;
          clearTxTimer();
          resolve(req ? req.result : (undefined as T));
        };

        tx.onerror = () => {
          rejectOnce(tx.error ?? req?.error ?? new Error("Errore transazione IndexedDB."), false);
        };

        tx.onabort = () => {
          state.aborted = true;
          const abortCause =
            tx.error ??
            req?.error ??
            Object.assign(new Error("Transazione IndexedDB abortita."), {
              name: "AbortError",
            });
          rejectOnce(abortCause, true);
        };

        try {
          const store = tx.objectStore(this.storeName);
          req = executeRequest(store);
        } catch (reqInvokeErr) {
          rejectOnce(reqInvokeErr, false);
          return;
        }

        req.onerror = () => {
          rejectOnce(req?.error ?? tx.error ?? new Error("Errore richiesta IndexedDB."), false);
        };
      });

      return { value, state };
    } finally {
      if (txTimer !== null) {
        clearTimeout(txTimer);
        txTimer = null;
      }
      state.closingIntentionally = true;
      try {
        db.close();
      } catch {
        // Garantisce chiusura sicura anche se già chiusa
      }
    }
  }

  private buildFailureFromError(
    operation: "put" | "delete",
    key: string,
    error: unknown
  ): IndexedDbMirrorWriteResult;
  private buildFailureFromError(
    operation: "get",
    key: string,
    error: unknown
  ): IndexedDbMirrorReadResult;
  private buildFailureFromError(
    operation: "get" | "put" | "delete",
    key: string,
    error: unknown
  ): IndexedDbMirrorOperationResult {
    const lifecycle = error instanceof IndexedDbLifecycleError ? error : null;
    const classified = classifyIndexedDbError(lifecycle?.originalError ?? error);
    const base = {
      ok: false,
      operation,
      key,
      status: "failed" as const,
      errorCode: classified.errorCode,
      errorName: classified.errorName,
      classifiedError: classified.classifiedError,
      message: classified.message,
      blocked: lifecycle?.blocked ?? false,
      timedOut: lifecycle?.timedOut ?? false,
      aborted: lifecycle?.aborted ?? classified.errorCode === "ABORT_ERROR",
      versionChangeDetected: lifecycle?.versionChangeDetected ?? false,
    };

    if (operation === "get") {
      const readRes: IndexedDbMirrorReadResult = {
        ...base,
        operation: "get",
        found: false,
        value: null,
      };
      this.lastResult = readRes;
      return readRes;
    }

    const writeRes: IndexedDbMirrorWriteResult = {
      ...base,
      operation,
    };
    this.lastResult = writeRes;
    return writeRes;
  }

  async get(key: string): Promise<IndexedDbMirrorReadResult> {
    if (!isAllowedOperationalIdbKey(key)) {
      const rejected: IndexedDbMirrorReadResult = {
        ok: false,
        operation: "get",
        key: String(key),
        status: "rejected",
        found: false,
        value: null,
        errorCode: "REJECTED_KEY",
        validationErrorCode: "REJECTED_KEY",
        classifiedError: "SecurityError",
        message: `Chiave non autorizzata per IndexedDB: ${String(key)}`,
      };
      this.lastResult = rejected;
      return rejected;
    }

    const expectedRecordKind: OperationalMirrorRecordKind =
      key === ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY
        ? "deletion_tombstone"
        : "active_snapshot";

    const resolved = this.resolveFactorySafe();
    if (resolved.securityError) {
      return this.buildFailureFromError("get", key, resolved.securityError);
    }
    if (!resolved.factory) {
      const unsupported: IndexedDbMirrorReadResult = {
        ok: false,
        operation: "get",
        key,
        status: "unsupported",
        found: false,
        value: null,
        recordKind: expectedRecordKind,
        errorCode: "UNSUPPORTED",
        message: "IndexedDB non disponibile o disabilitato.",
      };
      this.lastResult = unsupported;
      return unsupported;
    }

    const factory = resolved.factory;
    try {
      return await enqueueIndexedDbTask(this.dbName, async () => {
        try {
          const { value, state } = await this.runTransaction<unknown>(
            factory,
            "readonly",
            (store) => store.get(key)
          );

          if (value === undefined || value === null) {
            const notFound: IndexedDbMirrorReadResult = {
              ok: true,
              operation: "get",
              key,
              status: "not_found",
              found: false,
              value: null,
              recordKind: expectedRecordKind,
              blocked: state.blocked,
              versionChangeDetected: state.versionChangeDetected,
            };
            this.lastResult = notFound;
            return notFound;
          }

          const envelopeCheck = validateOperationalEnvelopeValue(value, {
            key,
            maxSupportedSchemaVersion: this.maxSupportedSchemaVersion,
          });
          if (!envelopeCheck.ok) {
            const rejectedDomain: IndexedDbMirrorReadResult = {
              ok: false,
              operation: "get",
              key,
              status: "rejected",
              found: false,
              value: null,
              errorCode: "REJECTED_DOMAIN",
              validationErrorCode: envelopeCheck.validationErrorCode,
              classifiedError: "SecurityError",
              message: envelopeCheck.reason,
              blocked: state.blocked,
              versionChangeDetected: state.versionChangeDetected,
            };
            this.lastResult = rejectedDomain;
            return rejectedDomain;
          }

          const foundRes: IndexedDbMirrorReadResult = {
            ok: true,
            operation: "get",
            key,
            status: "succeeded",
            found: true,
            value: envelopeCheck.serialized,
            recordKind: envelopeCheck.recordKind,
            blocked: state.blocked,
            versionChangeDetected: state.versionChangeDetected,
          };
          this.lastResult = foundRes;
          return foundRes;
        } catch (err) {
          return this.buildFailureFromError("get", key, err);
        }
      });
    } catch (unexpected) {
      return this.buildFailureFromError("get", key, unexpected);
    }
  }

  async put(key: string, value: string): Promise<IndexedDbMirrorWriteResult> {
    if (!isAllowedOperationalIdbKey(key)) {
      const rejected: IndexedDbMirrorWriteResult = {
        ok: false,
        operation: "put",
        key: String(key),
        status: "rejected",
        errorCode: "REJECTED_KEY",
        validationErrorCode: "REJECTED_KEY",
        classifiedError: "SecurityError",
        message: `Chiave non autorizzata per IndexedDB: ${String(key)}`,
      };
      this.lastResult = rejected;
      return rejected;
    }

    const envelopeCheck = validateOperationalEnvelopeValue(value, {
      key,
      maxSupportedSchemaVersion: this.maxSupportedSchemaVersion,
    });
    if (!envelopeCheck.ok) {
      const rejectedDomain: IndexedDbMirrorWriteResult = {
        ok: false,
        operation: "put",
        key,
        status: "rejected",
        errorCode: "REJECTED_DOMAIN",
        validationErrorCode: envelopeCheck.validationErrorCode,
        classifiedError: "SecurityError",
        message: envelopeCheck.reason,
      };
      this.lastResult = rejectedDomain;
      return rejectedDomain;
    }

    const resolved = this.resolveFactorySafe();
    if (resolved.securityError) {
      return this.buildFailureFromError("put", key, resolved.securityError);
    }
    if (!resolved.factory) {
      const unsupported: IndexedDbMirrorWriteResult = {
        ok: false,
        operation: "put",
        key,
        status: "unsupported",
        recordKind: envelopeCheck.recordKind,
        errorCode: "UNSUPPORTED",
        message: "IndexedDB non disponibile o disabilitato.",
      };
      this.lastResult = unsupported;
      return unsupported;
    }

    const factory = resolved.factory;
    try {
      return await enqueueIndexedDbTask(this.dbName, async () => {
        try {
          const { state } = await this.runTransaction<IDBValidKey>(
            factory,
            "readwrite",
            (store) => store.put(envelopeCheck.serialized, key)
          );
          const okRes: IndexedDbMirrorWriteResult = {
            ok: true,
            operation: "put",
            key,
            status: "succeeded",
            recordKind: envelopeCheck.recordKind,
            blocked: state.blocked,
            versionChangeDetected: state.versionChangeDetected,
          };
          this.lastResult = okRes;
          return okRes;
        } catch (err) {
          return this.buildFailureFromError("put", key, err);
        }
      });
    } catch (unexpected) {
      return this.buildFailureFromError("put", key, unexpected);
    }
  }

  async delete(key: string): Promise<IndexedDbMirrorWriteResult> {
    if (!isAllowedOperationalIdbKey(key)) {
      const rejected: IndexedDbMirrorWriteResult = {
        ok: false,
        operation: "delete",
        key: String(key),
        status: "rejected",
        errorCode: "REJECTED_KEY",
        validationErrorCode: "REJECTED_KEY",
        classifiedError: "SecurityError",
        message: `Chiave non autorizzata per IndexedDB: ${String(key)}`,
      };
      this.lastResult = rejected;
      return rejected;
    }

    const expectedRecordKind: OperationalMirrorRecordKind =
      key === ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY
        ? "deletion_tombstone"
        : "active_snapshot";

    const resolved = this.resolveFactorySafe();
    if (resolved.securityError) {
      return this.buildFailureFromError("delete", key, resolved.securityError);
    }
    if (!resolved.factory) {
      const unsupported: IndexedDbMirrorWriteResult = {
        ok: false,
        operation: "delete",
        key,
        status: "unsupported",
        recordKind: expectedRecordKind,
        errorCode: "UNSUPPORTED",
        message: "IndexedDB non disponibile o disabilitato.",
      };
      this.lastResult = unsupported;
      return unsupported;
    }

    const factory = resolved.factory;
    try {
      return await enqueueIndexedDbTask(this.dbName, async () => {
        try {
          const { state } = await this.runTransaction<undefined>(
            factory,
            "readwrite",
            (store) => store.delete(key)
          );
          const okRes: IndexedDbMirrorWriteResult = {
            ok: true,
            operation: "delete",
            key,
            status: "succeeded",
            recordKind: expectedRecordKind,
            blocked: state.blocked,
            versionChangeDetected: state.versionChangeDetected,
          };
          this.lastResult = okRes;
          return okRes;
        } catch (err) {
          return this.buildFailureFromError("delete", key, err);
        }
      });
    } catch (unexpected) {
      return this.buildFailureFromError("delete", key, unexpected);
    }
  }
}
