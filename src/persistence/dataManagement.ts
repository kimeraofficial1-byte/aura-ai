import type { GrowthGoal } from "../growth/types";
import { MEMORY_STORAGE_KEYS } from "../memory/storage";
import type { AdaptiveMission } from "../missions/types";
import { PLANS_STORAGE_KEY } from "../planning/planningEngine";
import type { PersonalPlan } from "../planning/types";
import {
  ALLOWED_OPERATIONAL_IDB_KEY,
  ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
  IndexedDbMirror,
  LocalStorageAdapter,
  MemoryStorageAdapter,
  safeAdapterGetItem,
  safeAdapterRemoveItem,
  safeAdapterSetItem,
  validateOperationalEnvelopeValue,
  type MinimalWebStorage,
} from "./storageAdapters";
import {
  CURRENT_SCHEMA_VERSION,
  type BootProtectionGateReport,
  type BootProtectionGateStatus,
  type DataRepositoryOptions,
  type DeletionGuardStatus,
  type DeletionProtectionAssessment,
  type ImportPreview,
  type IndexedDbMirrorOptions,
  type IndexedDbMirrorPort,
  type IndexedDbMirrorReadResult,
  type IndexedDbMirrorWriteResult,
  type IntegrityReport,
  type LocalTombstoneState,
  type MirrorRecoveryResult,
  type MirrorTombstoneStatus,
  type OperationalDataSnapshot,
  type OperationalDeletionGuardRecord,
  type OperationalDeletionResult,
  type OperationalDeletionTombstone,
  type OperationalPreferences,
  type RecordSource,
  type RecoveryValidationErrorCode,
  type StorageAdapter,
  type StorageErrorCode,
  type StorageRecordEnvelope,
  type StorageWriteResult,
  type TechnicalLogEntry,
} from "./types";

export const OPERATIONAL_STORAGE_KEY = "aura_operational_data_v1";
export const OPERATIONAL_BACKUP_KEY = "aura_operational_backup_v1";
export const OPERATIONAL_TOMBSTONE_KEY = ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY;
export const OPERATIONAL_DELETION_GUARD_KEY = "aura_operational_deletion_guard_v1";

function createEmptySnapshot(nowIso: string = new Date().toISOString()): OperationalDataSnapshot {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    updatedAt: nowIso,
    revision: 0,
    legacyMigrationCompleted: true,
    plans: [],
    missions: [],
    growthGoals: [],
    preferences: {},
  };
}

function isValidPlan(item: unknown): item is PersonalPlan {
  if (!item || typeof item !== "object") return false;
  const p = item as Record<string, unknown>;
  return (
    typeof p.id === "string" &&
    p.id.trim().length > 0 &&
    typeof p.title === "string" &&
    typeof p.declaredGoal === "string" &&
    Array.isArray(p.tasks)
  );
}

function isValidMission(item: unknown): item is AdaptiveMission {
  if (!item || typeof item !== "object") return false;
  const m = item as Record<string, unknown>;
  return (
    typeof m.id === "string" &&
    m.id.trim().length > 0 &&
    typeof m.title === "string" &&
    typeof m.status === "string"
  );
}

function isValidGrowthGoal(item: unknown): item is GrowthGoal {
  if (!item || typeof item !== "object") return false;
  const g = item as Record<string, unknown>;
  return (
    typeof g.id === "string" &&
    g.id.trim().length > 0 &&
    typeof g.title === "string" &&
    typeof g.status === "string"
  );
}

function dedupeById<T extends { id: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    if (!seen.has(item.id)) {
      seen.add(item.id);
      out.push(item);
    }
  }
  return out;
}

function isValidBackupCandidate(raw: string): boolean {
  try {
    const parsed = JSON.parse(raw);
    return Boolean(parsed && typeof parsed === "object" && !Array.isArray(parsed));
  } catch {
    return false;
  }
}

/**
 * Validatore di integrità per i dati operativi:
 * filtra record danneggiati senza bloccare l'app e senza cancellare i record validi.
 */
export class DataIntegrityValidator {
  validateAndSanitize(raw: unknown): {
    snapshot: OperationalDataSnapshot;
    report: IntegrityReport;
  } {
    const checkedAt = new Date().toISOString();
    const issues: string[] = [];

    if (!raw || typeof raw !== "object") {
      return {
        snapshot: createEmptySnapshot(checkedAt),
        report: {
          valid: false,
          schemaVersion: CURRENT_SCHEMA_VERSION,
          checkedAt,
          totalRecords: 0,
          validRecords: 0,
          corruptedRecords: 1,
          recoveredCount: 0,
          issues: ["Struttura dati operativa non valida o danneggiata; inizializzato stato sicuro."],
        },
      };
    }

    const obj = raw as Record<string, unknown>;
    const rawPlans = Array.isArray(obj.plans) ? obj.plans : [];
    const rawMissions = Array.isArray(obj.missions) ? obj.missions : [];
    const rawGoals = Array.isArray(obj.growthGoals) ? obj.growthGoals : [];

    const validPlans = dedupeById(rawPlans.filter(isValidPlan));
    const validMissions = dedupeById(rawMissions.filter(isValidMission));
    const validGoals = dedupeById(rawGoals.filter(isValidGrowthGoal));

    const corruptedPlans = rawPlans.length - validPlans.length;
    const corruptedMissions = rawMissions.length - validMissions.length;
    const corruptedGoals = rawGoals.length - validGoals.length;

    if (corruptedPlans > 0) issues.push(`Rimossi ${corruptedPlans} piani danneggiati o duplicati.`);
    if (corruptedMissions > 0) issues.push(`Rimosse ${corruptedMissions} missioni danneggiate o duplicate.`);
    if (corruptedGoals > 0) issues.push(`Rimossi ${corruptedGoals} obiettivi danneggiati o duplicati.`);

    const totalRecords = rawPlans.length + rawMissions.length + rawGoals.length;
    const validRecords = validPlans.length + validMissions.length + validGoals.length;
    const corruptedRecords = corruptedPlans + corruptedMissions + corruptedGoals;

    const preferences: OperationalPreferences =
      obj.preferences && typeof obj.preferences === "object"
        ? (obj.preferences as OperationalPreferences)
        : {};

    const snapshot: OperationalDataSnapshot = {
      schemaVersion:
        typeof obj.schemaVersion === "number" ? obj.schemaVersion : CURRENT_SCHEMA_VERSION,
      updatedAt: typeof obj.updatedAt === "string" ? obj.updatedAt : checkedAt,
      revision: typeof obj.revision === "number" ? obj.revision : 1,
      legacyMigrationCompleted:
        typeof obj.legacyMigrationCompleted === "boolean"
          ? obj.legacyMigrationCompleted
          : undefined,
      plans: validPlans,
      missions: validMissions,
      growthGoals: validGoals,
      preferences,
    };

    return {
      snapshot,
      report: {
        valid: corruptedRecords === 0,
        schemaVersion: snapshot.schemaVersion,
        checkedAt,
        totalRecords,
        validRecords,
        corruptedRecords,
        recoveredCount: validRecords,
        issues,
      },
    };
  }
}

/**
 * Gestore delle migrazioni di schema:
 * migra in modo idempotente dati legacy (chiavi aura_planning_v1_plans,
 * aura.memory.missions.v1, aura.memory.growth_goals.v1 e schemaVersion < 2)
 * senza perdere dati, senza creare duplicati e creando sempre un backup pre-migrazione.
 */
export class DataMigrationManager {
  private readLegacyArray(adapter: StorageAdapter, key: string): unknown[] {
    const read = safeAdapterGetItem(adapter, key);
    if (!read.ok || !read.value) return [];
    try {
      const parsed = JSON.parse(read.value);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private readLegacyOperationalData(
    adapter: StorageAdapter,
    validator: DataIntegrityValidator
  ): {
    plans: PersonalPlan[];
    missions: AdaptiveMission[];
    growthGoals: GrowthGoal[];
    hasAny: boolean;
  } {
    const rawPlans = this.readLegacyArray(adapter, PLANS_STORAGE_KEY);
    const rawMissions = this.readLegacyArray(adapter, MEMORY_STORAGE_KEYS.missions);
    const rawGoals = this.readLegacyArray(adapter, MEMORY_STORAGE_KEYS.growthGoals);

    const { snapshot } = validator.validateAndSanitize({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      plans: rawPlans,
      missions: rawMissions,
      growthGoals: rawGoals,
      preferences: {},
    });

    const hasAny =
      snapshot.plans.length > 0 ||
      snapshot.missions.length > 0 ||
      snapshot.growthGoals.length > 0;

    return {
      plans: snapshot.plans,
      missions: snapshot.missions,
      growthGoals: snapshot.growthGoals,
      hasAny,
    };
  }

  migrate(
    raw: unknown,
    adapter: StorageAdapter,
    validator: DataIntegrityValidator,
    options?: { allowLegacyMigration?: boolean }
  ): {
    snapshot: OperationalDataSnapshot;
    migrated: boolean;
    fromVersion: number;
    backupWriteResult?: StorageWriteResult;
  } {
    const nowIso = new Date().toISOString();
    const allowLegacyMigration = options?.allowLegacyMigration !== false;

    // Caso 1: nessun dato operativo presente -> prova migrazione da chiavi legacy solo se non bloccata da tombstone/guardia
    if (!raw) {
      if (!allowLegacyMigration) {
        return {
          snapshot: createEmptySnapshot(nowIso),
          migrated: false,
          fromVersion: CURRENT_SCHEMA_VERSION,
        };
      }
      const legacy = this.readLegacyOperationalData(adapter, validator);
      if (legacy.hasAny) {
        const backupWriteResult = safeAdapterSetItem(
          adapter,
          OPERATIONAL_BACKUP_KEY,
          JSON.stringify({
            backedUpAt: nowIso,
            plans: legacy.plans,
            missions: legacy.missions,
            growthGoals: legacy.growthGoals,
          })
        );
        const { snapshot } = validator.validateAndSanitize({
          schemaVersion: CURRENT_SCHEMA_VERSION,
          updatedAt: nowIso,
          revision: 1,
          legacyMigrationCompleted: true,
          plans: legacy.plans,
          missions: legacy.missions,
          growthGoals: legacy.growthGoals,
          preferences: {},
        });
        return { snapshot, migrated: true, fromVersion: 0, backupWriteResult };
      }
      return {
        snapshot: createEmptySnapshot(nowIso),
        migrated: false,
        fromVersion: CURRENT_SCHEMA_VERSION,
      };
    }

    // Caso 2: payload esistente (v0, v1 o senza flag legacyMigrationCompleted)
    const obj = raw as Record<string, unknown>;
    const payload =
      obj.payload && typeof obj.payload === "object"
        ? (obj.payload as Record<string, unknown>)
        : obj;
    const fromVersion =
      typeof payload.schemaVersion === "number"
        ? payload.schemaVersion
        : typeof obj.schemaVersion === "number"
        ? obj.schemaVersion
        : 0;
    const alreadyMigrated =
      fromVersion >= CURRENT_SCHEMA_VERSION && payload.legacyMigrationCompleted === true;

    if (!alreadyMigrated) {
      if (!allowLegacyMigration) {
        const { snapshot: sanitizedOnly } = validator.validateAndSanitize(payload);
        return {
          snapshot: {
            ...sanitizedOnly,
            schemaVersion: CURRENT_SCHEMA_VERSION,
            legacyMigrationCompleted: true,
          },
          migrated: false,
          fromVersion,
        };
      }
      const backupWriteResult = safeAdapterSetItem(
        adapter,
        OPERATIONAL_BACKUP_KEY,
        JSON.stringify(raw)
      );
      const { snapshot: sanitizedExisting } = validator.validateAndSanitize(payload);
      const legacy = this.readLegacyOperationalData(adapter, validator);

      // Unione sicura: i dati operativi esistenti hanno precedenza, nessun duplicato e nessuna sovrascrittura con array vuoti
      const mergedPlans = dedupeById([...sanitizedExisting.plans, ...legacy.plans]);
      const mergedMissions = dedupeById([...sanitizedExisting.missions, ...legacy.missions]);
      const mergedGoals = dedupeById([...sanitizedExisting.growthGoals, ...legacy.growthGoals]);

      const snapshot: OperationalDataSnapshot = {
        ...sanitizedExisting,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        updatedAt: nowIso,
        legacyMigrationCompleted: true,
        plans: mergedPlans,
        missions: mergedMissions,
        growthGoals: mergedGoals,
      };
      return { snapshot, migrated: true, fromVersion, backupWriteResult };
    }

    const { snapshot } = validator.validateAndSanitize(payload);
    return { snapshot, migrated: false, fromVersion };
  }
}

function isIndexedDbMirrorPort(candidate: unknown): candidate is IndexedDbMirrorPort {
  if (!candidate || typeof candidate !== "object") return false;
  const obj = candidate as Partial<IndexedDbMirrorPort>;
  return (
    typeof obj.get === "function" &&
    typeof obj.put === "function" &&
    typeof obj.delete === "function" &&
    typeof obj.isSupported === "function" &&
    typeof obj.getDbName === "function" &&
    typeof obj.getLastResult === "function"
  );
}

function resolveRepositoryIdbMirror(
  options?: DataRepositoryOptions
): { idbMirror: IndexedDbMirrorPort; idbMirrorEnabled: boolean } {
  if (
    options?.disableIndexedDb === true ||
    options?.idbMirror === null ||
    options?.idbMirror === false
  ) {
    return {
      idbMirror: new IndexedDbMirror({ enabled: false, idbFactory: null }),
      idbMirrorEnabled: false,
    };
  }

  if (options?.idbMirror && isIndexedDbMirrorPort(options.idbMirror)) {
    return {
      idbMirror: options.idbMirror,
      idbMirrorEnabled: true,
    };
  }

  if (options?.idbMirror && typeof options.idbMirror === "object") {
    const mirrorOpts = options.idbMirror as IndexedDbMirrorOptions;
    const mirror = new IndexedDbMirror(mirrorOpts);
    const enabled = mirrorOpts.enabled !== false && mirrorOpts.idbFactory !== null;
    return {
      idbMirror: mirror,
      idbMirrorEnabled: enabled,
    };
  }

  if (options?.isolated === true) {
    return {
      idbMirror: new IndexedDbMirror({ enabled: false, idbFactory: null }),
      idbMirrorEnabled: false,
    };
  }

  return {
    idbMirror: new IndexedDbMirror(),
    idbMirrorEnabled: true,
  };
}

interface ParsedSnapshotCandidate {
  state: "missing" | "valid" | "corrupted";
  snapshot?: OperationalDataSnapshot;
  revision: number;
  updatedAt: string;
  updatedAtMs: number;
  source?: RecordSource;
  rawStr?: string;
  validationErrorCode?: RecoveryValidationErrorCode;
  reason?: string;
}

interface ParsedTombstoneCandidate {
  state: "missing" | "valid" | "corrupted";
  tombstone?: OperationalDeletionTombstone;
  validationErrorCode?: RecoveryValidationErrorCode;
  reason?: string;
}

interface ParsedDeletionGuardCandidate {
  state: "missing" | "valid" | "corrupted";
  guard?: OperationalDeletionGuardRecord;
  validationErrorCode?: RecoveryValidationErrorCode;
  reason?: string;
}

interface LocalDeletionGuardState {
  status: DeletionGuardStatus;
  guard: OperationalDeletionGuardRecord | null;
  errorCode?: StorageErrorCode;
  validationErrorCode?: RecoveryValidationErrorCode;
  reason?: string;
}

const runtimeDeletionGuardsByStorage = new WeakMap<object, OperationalDeletionGuardRecord>();

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function parseTimestampMs(iso: unknown): number {
  if (typeof iso !== "string" || iso.trim().length === 0) return Number.NaN;
  return Date.parse(iso);
}

function extractEnvelopeRevision(raw: Record<string, unknown>, payload: Record<string, unknown>): number {
  if (typeof payload.revision === "number" && Number.isInteger(payload.revision) && payload.revision >= 0) {
    return payload.revision;
  }
  if (typeof raw.revision === "number" && Number.isInteger(raw.revision) && raw.revision >= 0) {
    return raw.revision;
  }
  return 0;
}

function doesSnapshotSupersedeBoundary(
  snapshotRevision: number,
  snapshotUpdatedAtMs: number,
  deletedRevision: number,
  deletedAt: string,
  requireRevisionAdvanceWhenLocal: boolean
): boolean {
  const boundaryMs = parseTimestampMs(deletedAt);
  // Qualsiasi snapshot con timestamp strettamente precedente alla cancellazione appartiene al ciclo pre-cancellazione
  // e non può mai resuscitare i dati cancellati (es. copia stale in IndexedDB con revisione > deletedRevision locale).
  if (
    Number.isFinite(snapshotUpdatedAtMs) &&
    Number.isFinite(boundaryMs) &&
    snapshotUpdatedAtMs < boundaryMs
  ) {
    return false;
  }
  if (snapshotRevision > deletedRevision) {
    return true;
  }
  if (snapshotRevision === deletedRevision) {
    return (
      Number.isFinite(snapshotUpdatedAtMs) &&
      Number.isFinite(boundaryMs) &&
      snapshotUpdatedAtMs > boundaryMs
    );
  }
  if (!requireRevisionAdvanceWhenLocal) {
    return (
      snapshotRevision >= 1 &&
      Number.isFinite(snapshotUpdatedAtMs) &&
      Number.isFinite(boundaryMs) &&
      snapshotUpdatedAtMs > boundaryMs
    );
  }
  return false;
}

function doesSnapshotSupersedeTombstone(
  snapshotRevision: number,
  snapshotUpdatedAtMs: number,
  tombstone: OperationalDeletionTombstone,
  requireRevisionAdvanceWhenTombstoneLocal: boolean
): boolean {
  return doesSnapshotSupersedeBoundary(
    snapshotRevision,
    snapshotUpdatedAtMs,
    tombstone.deletedRevision,
    tombstone.deletedAt,
    requireRevisionAdvanceWhenTombstoneLocal
  );
}

function doesSnapshotSupersedeGuard(
  snapshotRevision: number,
  snapshotUpdatedAtMs: number,
  guard: OperationalDeletionGuardRecord
): boolean {
  return doesSnapshotSupersedeBoundary(
    snapshotRevision,
    snapshotUpdatedAtMs,
    guard.deletedRevision,
    guard.deletedAt,
    true
  );
}

function selectLatestDeletionGuard(
  ...candidates: Array<OperationalDeletionGuardRecord | null | undefined>
): OperationalDeletionGuardRecord | null {
  let best: OperationalDeletionGuardRecord | null = null;
  for (const cand of candidates) {
    if (!cand) continue;
    if (!best) {
      best = cand;
      continue;
    }
    if (cand.deletedRevision > best.deletedRevision) {
      best = cand;
      continue;
    }
    if (cand.deletedRevision === best.deletedRevision) {
      const candMs = parseTimestampMs(cand.deletedAt);
      const bestMs = parseTimestampMs(best.deletedAt);
      if (Number.isFinite(candMs) && (!Number.isFinite(bestMs) || candMs >= bestMs)) {
        best = cand;
      }
    }
  }
  return best;
}

function selectLatestTombstone(
  ...candidates: Array<OperationalDeletionTombstone | null | undefined>
): OperationalDeletionTombstone | null {
  let best: OperationalDeletionTombstone | null = null;
  for (const cand of candidates) {
    if (!cand) continue;
    if (!best) {
      best = cand;
      continue;
    }
    if (cand.deletedRevision > best.deletedRevision) {
      best = cand;
      continue;
    }
    if (cand.deletedRevision === best.deletedRevision) {
      const candMs = parseTimestampMs(cand.deletedAt);
      const bestMs = parseTimestampMs(best.deletedAt);
      if (Number.isFinite(candMs) && (!Number.isFinite(bestMs) || candMs > bestMs)) {
        best = cand;
      }
    }
  }
  return best;
}

/**
 * Repository centralizzato per i DATI OPERATIVI di AURA AI.
 * Funziona localmente anche quando il consenso alla memoria personale AI è disattivato.
 */
export class DataRepository {
  private readonly adapter: StorageAdapter;
  private readonly storageBindingKey: object | null;
  private readonly idbMirror: IndexedDbMirrorPort;
  private readonly idbMirrorEnabled: boolean;
  private readonly hasExplicitIdbMirror: boolean;
  private readonly validator = new DataIntegrityValidator();
  private readonly migrationManager = new DataMigrationManager();
  private readonly technicalLogs: TechnicalLogEntry[] = [];
  private writeLock = false;
  private lastWriteResult: StorageWriteResult | null = null;
  private mutationCounter = 0;
  private lastKnownRevision = 0;
  private sessionDeletionTombstone: OperationalDeletionTombstone | null = null;
  private idbVerificationState:
    | "not_applicable"
    | "unverified"
    | "verified_clean"
    | "verified_blocked"
    | "unavailable"
    | "corrupted";
  private idbVerifiedAtMutationCounter: number | null = null;
  private idbTombstoneSnapshotForGate: OperationalDeletionTombstone | null = null;
  private initialLocalRecoveryChecked = false;
  private inFlightBootVerifyPromise: Promise<{
    gateReport: BootProtectionGateReport;
    recoveryResult: MirrorRecoveryResult | null;
  }> | null = null;

  constructor(
    storage?: MinimalWebStorage | StorageAdapter | null,
    options?: DataRepositoryOptions
  ) {
    if (storage && "isAvailable" in storage) {
      this.adapter = storage;
      this.storageBindingKey = storage;
    } else {
      if (storage && typeof storage === "object") {
        this.storageBindingKey = storage;
      } else {
        let browserStorageKey: object | null = null;
        try {
          if (typeof window !== "undefined" && window.localStorage) {
            browserStorageKey = window.localStorage;
          }
        } catch {
          browserStorageKey = null;
        }
        this.storageBindingKey = browserStorageKey;
      }
      const local = new LocalStorageAdapter(storage);
      const hasExplicitStorageArg = storage !== undefined;
      const inBrowserContext = typeof window !== "undefined";
      this.adapter =
        local.isAvailable() || hasExplicitStorageArg || local.wasAccessBlocked() || inBrowserContext
          ? local
          : new MemoryStorageAdapter();
    }
    const resolvedMirror = resolveRepositoryIdbMirror(options);
    this.idbMirror = resolvedMirror.idbMirror;
    this.idbMirrorEnabled = resolvedMirror.idbMirrorEnabled;
    this.hasExplicitIdbMirror =
      resolvedMirror.idbMirrorEnabled &&
      options?.idbMirror !== undefined &&
      options?.idbMirror !== null &&
      options?.idbMirror !== false;

    if (!this.requiresIndexedDbVerification()) {
      this.idbVerificationState = "not_applicable";
    } else if (!this.idbMirror.isSupported()) {
      this.idbVerificationState = "unavailable";
    } else {
      this.idbVerificationState = "unverified";
    }
  }

  private hasGlobalIndexedDbSignal(): boolean {
    try {
      return typeof indexedDB !== "undefined";
    } catch {
      return true;
    }
  }

  private requiresIndexedDbVerification(): boolean {
    if (!this.idbMirrorEnabled) return false;
    return this.hasExplicitIdbMirror || this.hasGlobalIndexedDbSignal();
  }

  private log(level: TechnicalLogEntry["level"], event: string, details?: string) {
    this.technicalLogs.unshift({
      timestamp: new Date().toISOString(),
      level,
      event,
      details,
    });
    if (this.technicalLogs.length > 50) {
      this.technicalLogs.length = 50;
    }
  }

  isIndexedDbEnabled(): boolean {
    return this.idbMirrorEnabled;
  }

  sharesStorageBinding(
    storage: MinimalWebStorage | StorageAdapter | null | undefined
  ): boolean {
    if (!storage || typeof storage !== "object") return false;
    return this.storageBindingKey === storage || this.adapter === storage;
  }

  getStorageStatus(): {
    adapterName: string;
    indexedDbSupported: boolean;
    available: boolean;
    schemaVersion: number;
  } {
    return {
      adapterName: this.adapter.name,
      indexedDbSupported: this.idbMirrorEnabled && this.idbMirror.isSupported(),
      available: this.adapter.isAvailable(),
      schemaVersion: CURRENT_SCHEMA_VERSION,
    };
  }

  getLastWriteResult(): StorageWriteResult | null {
    return this.lastWriteResult ? { ...this.lastWriteResult } : null;
  }

  getTechnicalLogs(): TechnicalLogEntry[] {
    return [...this.technicalLogs];
  }

  private buildEnvelopeForSnapshot(
    snapshot: OperationalDataSnapshot,
    source: StorageRecordEnvelope<OperationalDataSnapshot>["source"] = "user"
  ): { envelope: StorageRecordEnvelope<OperationalDataSnapshot>; serialized: string } {
    const envelope: StorageRecordEnvelope<OperationalDataSnapshot> = {
      id: OPERATIONAL_STORAGE_KEY,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      createdAt: snapshot.updatedAt,
      updatedAt: snapshot.updatedAt,
      revision: snapshot.revision,
      source,
      status: "active",
      domain: "operational",
      payload: snapshot,
    };
    return { envelope, serialized: JSON.stringify(envelope) };
  }

  private parseTombstoneRaw(rawStr: string | null | undefined): ParsedTombstoneCandidate {
    if (!rawStr) {
      return { state: "missing" };
    }
    const validation = validateOperationalEnvelopeValue(rawStr, {
      key: ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
      maxSupportedSchemaVersion: CURRENT_SCHEMA_VERSION,
    });
    if (!validation.ok) {
      return {
        state: "corrupted",
        validationErrorCode: validation.validationErrorCode,
        reason: validation.reason,
      };
    }
    try {
      const parsed = JSON.parse(validation.serialized) as OperationalDeletionTombstone;
      return { state: "valid", tombstone: parsed };
    } catch {
      return {
        state: "corrupted",
        validationErrorCode: "INVALID_JSON",
        reason: "Tombstone JSON non leggibile.",
      };
    }
  }

  private parseTombstoneReadResult(read: {
    ok: boolean;
    value: string | null;
    errorCode?: StorageErrorCode;
  }): LocalTombstoneState {
    if (!read.ok) {
      return {
        status: "unavailable",
        tombstone: null,
        errorCode: read.errorCode ?? "STORAGE_UNAVAILABLE",
        reason: "Impossibile leggere il tombstone operativo dallo storage locale.",
      };
    }
    if (read.value === null || read.value.length === 0) {
      return {
        status: "missing",
        tombstone: null,
      };
    }
    const parsed = this.parseTombstoneRaw(read.value);
    if (parsed.state === "valid" && parsed.tombstone) {
      return {
        status: "valid",
        tombstone: parsed.tombstone,
      };
    }
    return {
      status: "corrupted",
      tombstone: null,
      validationErrorCode: parsed.validationErrorCode ?? "INVALID_TOMBSTONE",
      reason: parsed.reason ?? "Tombstone operativo locale corrotto o non valido.",
    };
  }

  private readLocalTombstoneState(): LocalTombstoneState {
    const read = safeAdapterGetItem(this.adapter, OPERATIONAL_TOMBSTONE_KEY);
    return this.parseTombstoneReadResult(read);
  }

  getLocalTombstoneState(): LocalTombstoneState {
    return this.readLocalTombstoneState();
  }

  private getRuntimeDeletionGuard(): OperationalDeletionGuardRecord | null {
    const fromBinding = this.storageBindingKey
      ? runtimeDeletionGuardsByStorage.get(this.storageBindingKey) ?? null
      : null;
    const fromAdapter = runtimeDeletionGuardsByStorage.get(this.adapter) ?? null;
    return selectLatestDeletionGuard(fromBinding, fromAdapter);
  }

  private setRuntimeDeletionGuard(guard: OperationalDeletionGuardRecord): void {
    if (this.storageBindingKey) {
      runtimeDeletionGuardsByStorage.set(this.storageBindingKey, guard);
    }
    runtimeDeletionGuardsByStorage.set(this.adapter, guard);
  }

  private clearRuntimeDeletionGuard(): void {
    if (this.storageBindingKey) {
      runtimeDeletionGuardsByStorage.delete(this.storageBindingKey);
    }
    runtimeDeletionGuardsByStorage.delete(this.adapter);
  }

  private parseDeletionGuardRaw(rawStr: string | null | undefined): ParsedDeletionGuardCandidate {
    if (!rawStr) {
      return { state: "missing" };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawStr);
    } catch {
      return {
        state: "corrupted",
        validationErrorCode: "INVALID_JSON",
        reason: "Guardia di cancellazione JSON non leggibile.",
      };
    }
    if (!isPlainRecord(parsed)) {
      return {
        state: "corrupted",
        validationErrorCode: "INVALID_TOMBSTONE",
        reason: "Struttura guardia di cancellazione non valida.",
      };
    }
    if (parsed.id !== OPERATIONAL_DELETION_GUARD_KEY) {
      return {
        state: "corrupted",
        validationErrorCode: "REJECTED_KEY",
        reason: "Identificativo guardia di cancellazione non valido.",
      };
    }
    if (parsed.domain !== "operational") {
      return {
        state: "corrupted",
        validationErrorCode: "REJECTED_DOMAIN",
        reason: "Dominio guardia di cancellazione non valido.",
      };
    }
    if (parsed.status !== "archived") {
      return {
        state: "corrupted",
        validationErrorCode: "REJECTED_STATUS",
        reason: "Stato guardia di cancellazione non valido.",
      };
    }
    if (
      typeof parsed.schemaVersion !== "number" ||
      !Number.isInteger(parsed.schemaVersion) ||
      parsed.schemaVersion < 1 ||
      parsed.schemaVersion > CURRENT_SCHEMA_VERSION
    ) {
      return {
        state: "corrupted",
        validationErrorCode:
          typeof parsed.schemaVersion === "number" && parsed.schemaVersion > CURRENT_SCHEMA_VERSION
            ? "UNSUPPORTED_FUTURE_SCHEMA"
            : "INVALID_TOMBSTONE",
        reason: "Versione schema guardia di cancellazione non valida.",
      };
    }
    if (
      parsed.recordType !== "operational_deletion_guard" ||
      parsed.legacyMigrationBlocked !== true ||
      typeof parsed.partialDeletion !== "boolean" ||
      (parsed.reason !== "tombstone_persist_failed" && parsed.reason !== "partial_deletion") ||
      typeof parsed.deletedRevision !== "number" ||
      !Number.isInteger(parsed.deletedRevision) ||
      parsed.deletedRevision < 0 ||
      typeof parsed.deletedAt !== "string" ||
      !Number.isFinite(parseTimestampMs(parsed.deletedAt))
    ) {
      return {
        state: "corrupted",
        validationErrorCode: "INVALID_TOMBSTONE",
        reason: "Campi guardia di cancellazione non validi o corrotti.",
      };
    }

    return {
      state: "valid",
      guard: parsed as unknown as OperationalDeletionGuardRecord,
    };
  }

  private parseDeletionGuardReadResult(read: {
    ok: boolean;
    value: string | null;
    errorCode?: StorageErrorCode;
  }): LocalDeletionGuardState {
    const runtimeGuard = this.getRuntimeDeletionGuard();
    if (!read.ok) {
      return {
        status: "unavailable_guard",
        guard: runtimeGuard,
        errorCode: read.errorCode ?? "STORAGE_UNAVAILABLE",
        reason: "Impossibile verificare la guardia locale di cancellazione.",
      };
    }
    if (read.value !== null && read.value.length > 0) {
      const parsed = this.parseDeletionGuardRaw(read.value);
      if (parsed.state === "valid" && parsed.guard) {
        return {
          status: "active_persisted_guard",
          guard: selectLatestDeletionGuard(parsed.guard, runtimeGuard),
        };
      }
      return {
        status: "corrupted_guard",
        guard: runtimeGuard,
        validationErrorCode: parsed.validationErrorCode ?? "INVALID_TOMBSTONE",
        reason: parsed.reason ?? "Guardia locale di cancellazione corrotta.",
      };
    }
    if (runtimeGuard) {
      return {
        status: "active_runtime_guard",
        guard: runtimeGuard,
      };
    }
    return {
      status: "inactive",
      guard: null,
    };
  }

  private readDeletionGuardState(): LocalDeletionGuardState {
    const read = safeAdapterGetItem(this.adapter, OPERATIONAL_DELETION_GUARD_KEY);
    return this.parseDeletionGuardReadResult(read);
  }

  getDeletionGuardStatus(): DeletionGuardStatus {
    return this.readDeletionGuardState().status;
  }

  private verifyLocalTombstonePersisted(expected: OperationalDeletionTombstone): boolean {
    const read = safeAdapterGetItem(this.adapter, OPERATIONAL_TOMBSTONE_KEY);
    const state = this.parseTombstoneReadResult(read);
    return (
      state.status === "valid" &&
      state.tombstone !== null &&
      state.tombstone.deletedAt === expected.deletedAt &&
      state.tombstone.deletedRevision === expected.deletedRevision
    );
  }

  private verifyLocalGuardPersisted(expected: OperationalDeletionGuardRecord): boolean {
    const read = safeAdapterGetItem(this.adapter, OPERATIONAL_DELETION_GUARD_KEY);
    const state = this.parseDeletionGuardReadResult(read);
    return (
      state.status === "active_persisted_guard" &&
      state.guard !== null &&
      state.guard.deletedAt === expected.deletedAt &&
      state.guard.deletedRevision === expected.deletedRevision
    );
  }

  private computeDeletionProtectionAssessment(params: {
    localTombstoneState: LocalTombstoneState;
    deletionGuardState: LocalDeletionGuardState;
    mirrorTombstoneStatus?: MirrorTombstoneStatus;
    deletionAttemptFailedWithoutBlock?: boolean;
  }): DeletionProtectionAssessment {
    const { localTombstoneState, deletionGuardState } = params;
    const mirrorTombstoneStatus: MirrorTombstoneStatus =
      params.mirrorTombstoneStatus ??
      (!this.idbMirrorEnabled || !this.idbMirror.isSupported() ? "unavailable" : "unknown");

    const localTombstonePersisted = localTombstoneState.status === "valid";
    const localGuardPersisted = deletionGuardState.status === "active_persisted_guard";
    const localPersistentVerified = localTombstonePersisted || localGuardPersisted;
    const indexedDbPersistentVerified = mirrorTombstoneStatus === "valid";
    const hasRuntimeBlock =
      this.sessionDeletionTombstone !== null ||
      deletionGuardState.status === "active_runtime_guard";

    const corrupted =
      localTombstoneState.status === "corrupted" ||
      deletionGuardState.status === "corrupted_guard" ||
      mirrorTombstoneStatus === "corrupted";

    const localUnavailable =
      localTombstoneState.status === "unavailable" ||
      deletionGuardState.status === "unavailable_guard";

    if (corrupted) {
      return {
        level: "protection_corrupted",
        durableGuarantee: false,
        postRestartProtected: false,
        runtimeBlocked: true,
        protectionUnavailable: localUnavailable,
        corrupted: true,
        localPersistentVerified,
        localTombstonePersisted,
        localGuardPersisted,
        indexedDbPersistentVerified,
        requiresExplicitUserDecision: true,
        localTombstoneStatus: localTombstoneState.status,
        deletionGuardStatus: deletionGuardState.status,
        mirrorTombstoneStatus,
        reason:
          "Protezione di cancellazione corrotta o non valida: comportamento fail-closed attivo.",
      };
    }

    if (localUnavailable) {
      return {
        level: "protection_unavailable",
        durableGuarantee: false,
        postRestartProtected: false,
        runtimeBlocked: true,
        protectionUnavailable: true,
        corrupted: false,
        localPersistentVerified: false,
        localTombstonePersisted: false,
        localGuardPersisted: false,
        indexedDbPersistentVerified,
        requiresExplicitUserDecision: true,
        localTombstoneStatus: localTombstoneState.status,
        deletionGuardStatus: deletionGuardState.status,
        mirrorTombstoneStatus,
        reason:
          "Storage locale non accessibile per verificare la protezione di cancellazione: blocco fail-closed attivo.",
      };
    }

    if (localPersistentVerified && indexedDbPersistentVerified) {
      return {
        level: "dual_persistent",
        durableGuarantee: true,
        postRestartProtected: true,
        runtimeBlocked: true,
        protectionUnavailable: false,
        corrupted: false,
        localPersistentVerified: true,
        localTombstonePersisted,
        localGuardPersisted,
        indexedDbPersistentVerified: true,
        requiresExplicitUserDecision: false,
        localTombstoneStatus: localTombstoneState.status,
        deletionGuardStatus: deletionGuardState.status,
        mirrorTombstoneStatus,
        reason: "Protezione persistente verificata su storage locale e mirror IndexedDB.",
      };
    }

    if (localPersistentVerified) {
      return {
        level: "local_persistent",
        durableGuarantee: true,
        postRestartProtected: true,
        runtimeBlocked: true,
        protectionUnavailable: false,
        corrupted: false,
        localPersistentVerified: true,
        localTombstonePersisted,
        localGuardPersisted,
        indexedDbPersistentVerified: false,
        requiresExplicitUserDecision: false,
        localTombstoneStatus: localTombstoneState.status,
        deletionGuardStatus: deletionGuardState.status,
        mirrorTombstoneStatus,
        reason: "Protezione persistente verificata sullo storage locale.",
      };
    }

    if (indexedDbPersistentVerified) {
      return {
        level: "indexeddb_persistent",
        durableGuarantee: true,
        postRestartProtected: true,
        runtimeBlocked: true,
        protectionUnavailable: false,
        corrupted: false,
        localPersistentVerified: false,
        localTombstonePersisted: false,
        localGuardPersisted: false,
        indexedDbPersistentVerified: true,
        requiresExplicitUserDecision: false,
        localTombstoneStatus: localTombstoneState.status,
        deletionGuardStatus: deletionGuardState.status,
        mirrorTombstoneStatus,
        reason: "Protezione persistente verificata sul mirror IndexedDB.",
      };
    }

    if (hasRuntimeBlock) {
      return {
        level: "runtime_only",
        durableGuarantee: false,
        postRestartProtected: false,
        runtimeBlocked: true,
        protectionUnavailable: true,
        corrupted: false,
        localPersistentVerified: false,
        localTombstonePersisted: false,
        localGuardPersisted: false,
        indexedDbPersistentVerified: false,
        requiresExplicitUserDecision: true,
        localTombstoneStatus: localTombstoneState.status,
        deletionGuardStatus: deletionGuardState.status,
        mirrorTombstoneStatus,
        reason:
          "Nessun supporto durevole disponibile: protezione attiva solo nella sessione runtime corrente e persa al riavvio completo del processo.",
      };
    }

    if (
      mirrorTombstoneStatus === "failed" ||
      (this.requiresIndexedDbVerification() && mirrorTombstoneStatus === "unavailable") ||
      params.deletionAttemptFailedWithoutBlock ||
      !this.adapter.isAvailable()
    ) {
      return {
        level: "protection_unavailable",
        durableGuarantee: false,
        postRestartProtected: false,
        runtimeBlocked: false,
        protectionUnavailable: true,
        corrupted: false,
        localPersistentVerified: false,
        localTombstonePersisted: false,
        localGuardPersisted: false,
        indexedDbPersistentVerified: false,
        requiresExplicitUserDecision: true,
        localTombstoneStatus: localTombstoneState.status,
        deletionGuardStatus: deletionGuardState.status,
        mirrorTombstoneStatus,
        reason: "Supporto durevole per verificare o persistere la protezione non disponibile.",
      };
    }

    return {
      level: "none",
      durableGuarantee: false,
      postRestartProtected: false,
      runtimeBlocked: false,
      protectionUnavailable: false,
      corrupted: false,
      localPersistentVerified: false,
      localTombstonePersisted: false,
      localGuardPersisted: false,
      indexedDbPersistentVerified: false,
      requiresExplicitUserDecision: false,
      localTombstoneStatus: localTombstoneState.status,
      deletionGuardStatus: deletionGuardState.status,
      mirrorTombstoneStatus,
      reason: "Nessuna protezione di cancellazione attiva.",
    };
  }

  private getEffectiveMirrorTombstoneStatus(): MirrorTombstoneStatus {
    if (!this.requiresIndexedDbVerification()) {
      return !this.idbMirrorEnabled || !this.idbMirror.isSupported() ? "unavailable" : "unknown";
    }
    if (!this.idbMirror.isSupported() || this.idbVerificationState === "unavailable") {
      return "unavailable";
    }
    if (this.idbVerificationState === "corrupted") {
      return "corrupted";
    }
    if (this.idbVerificationState === "verified_blocked") {
      return "valid";
    }
    if (this.idbVerificationState === "verified_clean") {
      return "missing";
    }
    return "unknown";
  }

  private hasPendingLegacyOperationalData(
    primaryRead: { ok: boolean; value: string | null },
    primaryCandidate: ParsedSnapshotCandidate
  ): boolean {
    if (primaryCandidate.state === "valid" && primaryRead.ok && primaryRead.value) {
      try {
        const parsed = JSON.parse(primaryRead.value) as Record<string, unknown>;
        if (isPlainRecord(parsed)) {
          const payload = isPlainRecord(parsed.payload) ? parsed.payload : parsed;
          const schemaVer =
            typeof payload.schemaVersion === "number"
              ? payload.schemaVersion
              : typeof parsed.schemaVersion === "number"
              ? parsed.schemaVersion
              : 0;
          const alreadyMigrated =
            schemaVer >= CURRENT_SCHEMA_VERSION && payload.legacyMigrationCompleted === true;
          return !alreadyMigrated;
        }
      } catch {
        return false;
      }
      return false;
    }

    if (primaryCandidate.state !== "missing") {
      return false;
    }

    const readArr = (key: string): unknown[] => {
      const read = safeAdapterGetItem(this.adapter, key);
      if (!read.ok || !read.value) return [];
      try {
        const parsed = JSON.parse(read.value);
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };

    const { snapshot } = this.validator.validateAndSanitize({
      schemaVersion: CURRENT_SCHEMA_VERSION,
      plans: readArr(PLANS_STORAGE_KEY),
      missions: readArr(MEMORY_STORAGE_KEYS.missions),
      growthGoals: readArr(MEMORY_STORAGE_KEYS.growthGoals),
      preferences: {},
    });

    return (
      snapshot.plans.length > 0 ||
      snapshot.missions.length > 0 ||
      snapshot.growthGoals.length > 0
    );
  }

  private evaluateBootProtectionGate(overrideMirrorTombstoneStatus?: MirrorTombstoneStatus): BootProtectionGateReport {
    const localTombstoneState = this.readLocalTombstoneState();
    const deletionGuardState = this.readDeletionGuardState();
    const primaryRead = safeAdapterGetItem(this.adapter, OPERATIONAL_STORAGE_KEY);
    const primaryCandidate = primaryRead.ok
      ? this.parseCandidateRaw(primaryRead.value, false)
      : ({
          state: "missing",
          revision: 0,
          updatedAt: "",
          updatedAtMs: Number.NaN,
        } satisfies ParsedSnapshotCandidate);

    const idbRequired = this.requiresIndexedDbVerification();
    const mirrorTombstoneStatus =
      overrideMirrorTombstoneStatus ?? this.getEffectiveMirrorTombstoneStatus();
    const idbVerified =
      !idbRequired ||
      this.idbVerificationState === "verified_clean" ||
      this.idbVerificationState === "verified_blocked";

    const assessment = this.computeDeletionProtectionAssessment({
      localTombstoneState,
      deletionGuardState,
      mirrorTombstoneStatus,
    });

    const localTombstone = selectLatestTombstone(
      localTombstoneState.status === "valid" ? localTombstoneState.tombstone : null,
      this.sessionDeletionTombstone
    );
    const idbTombstone =
      this.idbVerificationState === "verified_blocked" ? this.idbTombstoneSnapshotForGate : null;
    const effectiveTombstone = selectLatestTombstone(localTombstone, idbTombstone);
    const activeGuard =
      deletionGuardState.status === "active_persisted_guard" ||
      deletionGuardState.status === "active_runtime_guard"
        ? deletionGuardState.guard
        : null;

    const primarySupersedesTombstone =
      !effectiveTombstone ||
      (primaryCandidate.state === "valid" &&
        primaryCandidate.source !== "migration" &&
        doesSnapshotSupersedeTombstone(
          primaryCandidate.revision,
          primaryCandidate.updatedAtMs,
          effectiveTombstone,
          true
        ));
    const primarySupersedesGuard =
      !activeGuard ||
      (primaryCandidate.state === "valid" &&
        primaryCandidate.source !== "migration" &&
        doesSnapshotSupersedeGuard(
          primaryCandidate.revision,
          primaryCandidate.updatedAtMs,
          activeGuard
        ));
    const hasSupersedingUserPrimary =
      primaryCandidate.state === "valid" &&
      primaryCandidate.source !== "migration" &&
      primarySupersedesTombstone &&
      primarySupersedesGuard;

    const legacyPending = this.hasPendingLegacyOperationalData(primaryRead, primaryCandidate);

    let status: BootProtectionGateStatus;
    let reason: string;
    let safeToLoad = false;
    let legacyMigrationAllowed = false;
    let backupRecoveryAllowed = false;
    let blocked = true;

    if (
      localTombstoneState.status === "corrupted" ||
      deletionGuardState.status === "corrupted_guard" ||
      mirrorTombstoneStatus === "corrupted"
    ) {
      status = "protection_corrupted";
      reason = "Protezione anti-resurrezione corrotta o non valida: boot bloccato fail-closed.";
    } else if (
      localTombstoneState.status === "unavailable" ||
      deletionGuardState.status === "unavailable_guard" ||
      !this.adapter.isAvailable()
    ) {
      status = "protection_unavailable";
      reason = "Storage locale non accessibile per verificare la protezione: boot bloccato fail-closed.";
    } else if (
      (effectiveTombstone !== null ||
        this.idbVerificationState === "verified_blocked" ||
        mirrorTombstoneStatus === "valid") &&
      !hasSupersedingUserPrimary
    ) {
      status = "blocked_by_tombstone";
      reason = "Tombstone operativo attivo: migrazione legacy e recupero da backup/mirror bloccati.";
    } else if (activeGuard !== null && !hasSupersedingUserPrimary) {
      status = "blocked_by_guard";
      reason = "Guardia di cancellazione attiva: migrazione legacy e recupero da backup bloccati.";
    } else if (
      idbRequired &&
      (!this.idbMirror.isSupported() ||
        this.idbVerificationState === "unavailable" ||
        mirrorTombstoneStatus === "failed" ||
        mirrorTombstoneStatus === "unavailable")
    ) {
      status = "protection_unavailable";
      reason =
        "IndexedDB non disponibile o in errore: impossibile verificare l'assenza di tombstone, migrazione legacy e recupero da backup bloccati.";
    } else if (idbRequired && !idbVerified) {
      status = "protection_unknown";
      reason =
        "Verifica asincrona del tombstone IndexedDB non ancora completata: migrazione legacy e recupero da backup bloccati fino a recoverFromMirrorAsync().";
    } else if (legacyPending) {
      status = "legacy_migration_pending";
      safeToLoad = true;
      legacyMigrationAllowed = true;
      backupRecoveryAllowed = true;
      blocked = false;
      reason =
        "Protezione verificata senza blocchi attivi: migrazione controllata delle chiavi legacy autorizzata.";
    } else {
      status = "safe_to_load";
      safeToLoad = true;
      legacyMigrationAllowed = true;
      backupRecoveryAllowed = true;
      blocked = false;
      reason = "Protezione verificata: caricamento operativo sicuro.";
    }

    return {
      status,
      safeToLoad,
      legacyMigrationAllowed,
      backupRecoveryAllowed,
      legacyMigrationPending: legacyPending,
      indexedDbVerificationRequired: idbRequired,
      indexedDbVerified: idbVerified,
      blocked,
      protectionLevel: assessment.level,
      localTombstoneStatus: localTombstoneState.status,
      deletionGuardStatus: deletionGuardState.status,
      mirrorTombstoneStatus,
      reason,
    };
  }

  getBootProtectionGateReport(): BootProtectionGateReport {
    return this.evaluateBootProtectionGate();
  }

  getBootProtectionGateStatus(): BootProtectionGateStatus {
    return this.evaluateBootProtectionGate().status;
  }

  async ensureBootRecoveryVerifiedAsync(): Promise<{
    gateReport: BootProtectionGateReport;
    recoveryResult: MirrorRecoveryResult | null;
  }> {
    if (this.inFlightBootVerifyPromise) {
      return this.inFlightBootVerifyPromise;
    }

    const run = (async () => {
      const idbPending =
        this.requiresIndexedDbVerification() && this.idbVerificationState === "unverified";
      const localBootPending =
        !this.requiresIndexedDbVerification() && !this.initialLocalRecoveryChecked;
      let recoveryResult: MirrorRecoveryResult | null = null;
      if (idbPending || localBootPending) {
        recoveryResult = await this.recoverFromMirrorAsync();
        this.initialLocalRecoveryChecked = true;
      }
      return {
        gateReport: this.evaluateBootProtectionGate(),
        recoveryResult,
      };
    })();

    this.inFlightBootVerifyPromise = run;
    try {
      return await run;
    } finally {
      if (this.inFlightBootVerifyPromise === run) {
        this.inFlightBootVerifyPromise = null;
      }
    }
  }

  async verifyBootProtectionAsync(): Promise<BootProtectionGateReport> {
    if (this.inFlightBootVerifyPromise) {
      return (await this.inFlightBootVerifyPromise).gateReport;
    }
    if (
      this.requiresIndexedDbVerification() &&
      this.idbVerificationState === "unverified"
    ) {
      return (await this.ensureBootRecoveryVerifiedAsync()).gateReport;
    }
    return this.evaluateBootProtectionGate();
  }

  getDeletionProtectionAssessment(): DeletionProtectionAssessment {
    const localTombstoneState = this.readLocalTombstoneState();
    const deletionGuardState = this.readDeletionGuardState();
    const mirrorTombstoneStatus = this.getEffectiveMirrorTombstoneStatus();
    const assessment = this.computeDeletionProtectionAssessment({
      localTombstoneState,
      deletionGuardState,
      mirrorTombstoneStatus,
    });
    return {
      ...assessment,
      bootGateStatus: this.evaluateBootProtectionGate(mirrorTombstoneStatus).status,
    };
  }

  async assessDeletionProtectionAsync(): Promise<DeletionProtectionAssessment> {
    const localTombstoneState = this.readLocalTombstoneState();
    const deletionGuardState = this.readDeletionGuardState();
    let mirrorTombstoneStatus: MirrorTombstoneStatus = "unavailable";

    if (this.idbMirrorEnabled && this.idbMirror.isSupported()) {
      try {
        const read = await this.idbMirror.get(ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY);
        if (read.status === "unsupported") {
          mirrorTombstoneStatus = "unavailable";
        } else if (read.status === "failed") {
          mirrorTombstoneStatus = "failed";
        } else if (read.status === "rejected") {
          mirrorTombstoneStatus = "corrupted";
        } else if (!read.found || read.status === "not_found") {
          mirrorTombstoneStatus = "missing";
        } else {
          const parsed = this.parseTombstoneRaw(read.value);
          mirrorTombstoneStatus =
            parsed.state === "valid"
              ? "valid"
              : parsed.state === "corrupted"
              ? "corrupted"
              : "missing";
        }
      } catch {
        mirrorTombstoneStatus = "failed";
      }
    }

    const assessment = this.computeDeletionProtectionAssessment({
      localTombstoneState,
      deletionGuardState,
      mirrorTombstoneStatus,
    });
    return {
      ...assessment,
      bootGateStatus: this.evaluateBootProtectionGate(mirrorTombstoneStatus).status,
    };
  }

  private parseCandidateRaw(
    rawStr: string | null | undefined,
    strictEnvelopeMode: boolean
  ): ParsedSnapshotCandidate {
    if (!rawStr) {
      return {
        state: "missing",
        revision: 0,
        updatedAt: "",
        updatedAtMs: Number.NaN,
      };
    }

    if (strictEnvelopeMode) {
      const check = validateOperationalEnvelopeValue(rawStr, {
        key: ALLOWED_OPERATIONAL_IDB_KEY,
        maxSupportedSchemaVersion: CURRENT_SCHEMA_VERSION,
      });
      if (!check.ok) {
        return {
          state: "corrupted",
          revision: 0,
          updatedAt: "",
          updatedAtMs: Number.NaN,
          validationErrorCode: check.validationErrorCode,
          reason: check.reason,
        };
      }
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawStr);
    } catch {
      return {
        state: "corrupted",
        revision: 0,
        updatedAt: "",
        updatedAtMs: Number.NaN,
        validationErrorCode: "INVALID_JSON",
        reason: "JSON operativo non valido o corrotto.",
      };
    }

    if (!isPlainRecord(parsed)) {
      return {
        state: "corrupted",
        revision: 0,
        updatedAt: "",
        updatedAtMs: Number.NaN,
        validationErrorCode: "INVALID_ENVELOPE",
        reason: "Struttura snapshot operativo non valida.",
      };
    }

    if (
      parsed.recordType === "operational_tombstone" ||
      parsed.id === OPERATIONAL_TOMBSTONE_KEY ||
      parsed.recordType === "operational_deletion_guard" ||
      parsed.id === OPERATIONAL_DELETION_GUARD_KEY
    ) {
      return {
        state: "corrupted",
        revision: 0,
        updatedAt: "",
        updatedAtMs: Number.NaN,
        validationErrorCode: "INVALID_TOMBSTONE",
        reason: "Un tombstone non può essere trattato come snapshot attivo.",
      };
    }

    if (parsed.domain !== undefined && parsed.domain !== "operational") {
      return {
        state: "corrupted",
        revision: 0,
        updatedAt: "",
        updatedAtMs: Number.NaN,
        validationErrorCode: "REJECTED_DOMAIN",
        reason: `Dominio non operativo rilevato (${String(parsed.domain)}).`,
      };
    }

    if (parsed.status === "corrupted" || (parsed.status !== undefined && parsed.status !== "active")) {
      return {
        state: "corrupted",
        revision: 0,
        updatedAt: "",
        updatedAtMs: Number.NaN,
        validationErrorCode: "REJECTED_STATUS",
        reason: `Stato record operativo non valido (${String(parsed.status)}).`,
      };
    }

    const rootSchema = parsed.schemaVersion;
    if (rootSchema !== undefined) {
      if (typeof rootSchema !== "number" || !Number.isInteger(rootSchema) || rootSchema < 1) {
        return {
          state: "corrupted",
          revision: 0,
          updatedAt: "",
          updatedAtMs: Number.NaN,
          validationErrorCode: "INVALID_ENVELOPE",
          reason: "Versione schema envelope non valida.",
        };
      }
      if (rootSchema > CURRENT_SCHEMA_VERSION) {
        return {
          state: "corrupted",
          revision: 0,
          updatedAt: "",
          updatedAtMs: Number.NaN,
          validationErrorCode: "UNSUPPORTED_FUTURE_SCHEMA",
          reason: `Schema v${rootSchema} successivo alla versione supportata v${CURRENT_SCHEMA_VERSION}.`,
        };
      }
    }

    const payloadCandidate =
      parsed.payload !== undefined ? parsed.payload : parsed;
    if (!isPlainRecord(payloadCandidate)) {
      return {
        state: "corrupted",
        revision: 0,
        updatedAt: "",
        updatedAtMs: Number.NaN,
        validationErrorCode: "INVALID_PAYLOAD",
        reason: "Payload operativo mancante o non valido.",
      };
    }

    if (payloadCandidate.schemaVersion !== undefined) {
      if (
        typeof payloadCandidate.schemaVersion !== "number" ||
        !Number.isInteger(payloadCandidate.schemaVersion) ||
        payloadCandidate.schemaVersion < 1
      ) {
        return {
          state: "corrupted",
          revision: 0,
          updatedAt: "",
          updatedAtMs: Number.NaN,
          validationErrorCode: "INVALID_PAYLOAD",
          reason: "Versione schema del payload non valida.",
        };
      }
      if (payloadCandidate.schemaVersion > CURRENT_SCHEMA_VERSION) {
        return {
          state: "corrupted",
          revision: 0,
          updatedAt: "",
          updatedAtMs: Number.NaN,
          validationErrorCode: "UNSUPPORTED_FUTURE_SCHEMA",
          reason: `Schema payload v${payloadCandidate.schemaVersion} successivo a v${CURRENT_SCHEMA_VERSION}.`,
        };
      }
    }

    if (
      !Array.isArray(payloadCandidate.plans) ||
      !Array.isArray(payloadCandidate.missions) ||
      !Array.isArray(payloadCandidate.growthGoals)
    ) {
      return {
        state: "corrupted",
        revision: 0,
        updatedAt: "",
        updatedAtMs: Number.NaN,
        validationErrorCode: "INVALID_PAYLOAD",
        reason: "Array operativi (plans, missions, growthGoals) mancanti o danneggiati.",
      };
    }

    if (
      payloadCandidate.preferences !== undefined &&
      !isPlainRecord(payloadCandidate.preferences)
    ) {
      return {
        state: "corrupted",
        revision: 0,
        updatedAt: "",
        updatedAtMs: Number.NaN,
        validationErrorCode: "INVALID_PAYLOAD",
        reason: "Campo 'preferences' del payload non valido.",
      };
    }

    if (
      strictEnvelopeMode &&
      typeof parsed.revision === "number" &&
      typeof payloadCandidate.revision === "number" &&
      parsed.revision !== payloadCandidate.revision
    ) {
      return {
        state: "corrupted",
        revision: 0,
        updatedAt: "",
        updatedAtMs: Number.NaN,
        validationErrorCode: "INVALID_ENVELOPE",
        reason: "Incoerenza tra revisione dell'envelope e revisione del payload.",
      };
    }

    const { snapshot, report } = this.validator.validateAndSanitize(payloadCandidate);
    if (report.totalRecords > 0 && report.validRecords === 0) {
      return {
        state: "corrupted",
        revision: 0,
        updatedAt: "",
        updatedAtMs: Number.NaN,
        validationErrorCode: "INVALID_PAYLOAD",
        reason: "Tutti i record del payload risultano corrotti.",
      };
    }

    const revision = extractEnvelopeRevision(parsed, payloadCandidate);
    const parsedSource: RecordSource | undefined =
      parsed.source === "user" ||
      parsed.source === "migration" ||
      parsed.source === "import" ||
      parsed.source === "engine"
        ? parsed.source
        : undefined;
    const normalizedSnapshot: OperationalDataSnapshot = {
      ...snapshot,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      revision,
      legacyMigrationCompleted: true,
    };
    const updatedAt = normalizedSnapshot.updatedAt;
    return {
      state: "valid",
      snapshot: normalizedSnapshot,
      revision,
      updatedAt,
      updatedAtMs: parseTimestampMs(updatedAt),
      source: parsedSource,
      rawStr,
    };
  }

  private readRawRevision(key: string): number {
    const read = safeAdapterGetItem(this.adapter, key);
    if (!read.ok || !read.value) return 0;
    try {
      const parsed = JSON.parse(read.value) as Record<string, unknown>;
      if (!isPlainRecord(parsed)) return 0;
      const payload = isPlainRecord(parsed.payload) ? parsed.payload : parsed;
      return extractEnvelopeRevision(parsed, payload);
    } catch {
      return 0;
    }
  }

  private chooseNewerSnapshotCandidate(
    primary: ParsedSnapshotCandidate,
    secondary: ParsedSnapshotCandidate
  ): { winner: "primary" | "secondary" | "equal"; candidate: ParsedSnapshotCandidate } {
    if (primary.state !== "valid" && secondary.state === "valid") {
      return { winner: "secondary", candidate: secondary };
    }
    if (primary.state === "valid" && secondary.state !== "valid") {
      return { winner: "primary", candidate: primary };
    }
    if (primary.state !== "valid" && secondary.state !== "valid") {
      return { winner: "equal", candidate: primary };
    }

    const pSnap = primary.snapshot!;
    const sSnap = secondary.snapshot!;
    const pHasData =
      primary.revision >= 1 ||
      pSnap.plans.length > 0 ||
      pSnap.missions.length > 0 ||
      pSnap.growthGoals.length > 0;
    const sHasData =
      secondary.revision >= 1 ||
      sSnap.plans.length > 0 ||
      sSnap.missions.length > 0 ||
      sSnap.growthGoals.length > 0;

    if (!pHasData && sHasData) {
      return { winner: "secondary", candidate: secondary };
    }
    if (pHasData && !sHasData) {
      return { winner: "primary", candidate: primary };
    }

    const pTimeValid = Number.isFinite(primary.updatedAtMs);
    const sTimeValid = Number.isFinite(secondary.updatedAtMs);

    if (
      primary.revision === secondary.revision &&
      primary.updatedAt === secondary.updatedAt &&
      pSnap.plans.length === sSnap.plans.length &&
      pSnap.missions.length === sSnap.missions.length &&
      pSnap.growthGoals.length === sSnap.growthGoals.length
    ) {
      return { winner: "equal", candidate: primary };
    }

    if (secondary.revision > primary.revision) {
      // Protezione anti-regressione post-wipe: se il dato locale ha un timestamp strettamente più recente
      // (es. storage locale azzerato + nuovo salvataggio locale con rev ripartita da 1), prevale il dato locale più recente.
      if (pTimeValid && sTimeValid && primary.updatedAtMs > secondary.updatedAtMs) {
        return { winner: "primary", candidate: primary };
      }
      return { winner: "secondary", candidate: secondary };
    }

    if (primary.revision > secondary.revision) {
      if (pTimeValid && sTimeValid && secondary.updatedAtMs > primary.updatedAtMs) {
        return { winner: "secondary", candidate: secondary };
      }
      return { winner: "primary", candidate: primary };
    }

    if (sTimeValid && (!pTimeValid || secondary.updatedAtMs > primary.updatedAtMs)) {
      return { winner: "secondary", candidate: secondary };
    }
    return { winner: "primary", candidate: primary };
  }

  private applyRecoveredSnapshotLocally(
    snapshot: OperationalDataSnapshot,
    source: StorageRecordEnvelope<OperationalDataSnapshot>["source"] = "engine"
  ): StorageWriteResult {
    const normalized: OperationalDataSnapshot = {
      ...snapshot,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      revision: Math.max(1, snapshot.revision),
      legacyMigrationCompleted: true,
      plans: dedupeById(snapshot.plans),
      missions: dedupeById(snapshot.missions),
      growthGoals: dedupeById(snapshot.growthGoals),
    };
    const { serialized } = this.buildEnvelopeForSnapshot(normalized, source);
    const primaryWrite = safeAdapterSetItem(this.adapter, OPERATIONAL_STORAGE_KEY, serialized);
    if (!primaryWrite.ok) {
      return primaryWrite;
    }
    const existingBackup = safeAdapterGetItem(this.adapter, OPERATIONAL_BACKUP_KEY);
    const backupParsed = this.parseCandidateRaw(existingBackup.value, false);
    if (backupParsed.state !== "valid" || normalized.revision >= backupParsed.revision) {
      const backupWrite = safeAdapterSetItem(this.adapter, OPERATIONAL_BACKUP_KEY, serialized);
      if (!backupWrite.ok) {
        this.log(
          "warn",
          "recovery_backup_write_failed",
          `${backupWrite.status}:${backupWrite.errorCode ?? "UNKNOWN"}`
        );
      }
    }
    return primaryWrite;
  }

  private recoverSnapshotFromBackup(): OperationalDataSnapshot | null {
    const backupRead = safeAdapterGetItem(this.adapter, OPERATIONAL_BACKUP_KEY);
    if (!backupRead.ok || !backupRead.value) {
      return null;
    }
    const parsedBackup = this.parseCandidateRaw(backupRead.value, false);
    if (parsedBackup.state === "valid" && parsedBackup.snapshot) {
      this.log("info", "backup_recovered");
      return parsedBackup.snapshot;
    }
    // Compatibilità fallback con snapshot backup legacy senza array completi ma JSON valido non corrotto
    try {
      const raw = JSON.parse(backupRead.value);
      if (!isPlainRecord(raw)) return null;
      if (raw.status === "corrupted" || (raw.domain !== undefined && raw.domain !== "operational")) {
        return null;
      }
      if (typeof raw.schemaVersion === "number" && raw.schemaVersion > CURRENT_SCHEMA_VERSION) {
        return null;
      }
      if (
        raw.recordType === "operational_tombstone" ||
        raw.id === OPERATIONAL_TOMBSTONE_KEY ||
        raw.recordType === "operational_deletion_guard" ||
        raw.id === OPERATIONAL_DELETION_GUARD_KEY
      ) {
        return null;
      }
      const { snapshot } = this.validator.validateAndSanitize(
        (raw as Record<string, unknown>).payload ?? raw
      );
      this.log("info", "backup_recovered");
      return snapshot;
    } catch {
      return null;
    }
  }

  loadSnapshot(): OperationalDataSnapshot {
    const gate = this.evaluateBootProtectionGate();
    const localTombstoneState = this.readLocalTombstoneState();
    const deletionGuardState = this.readDeletionGuardState();

    if (
      localTombstoneState.status === "corrupted" ||
      localTombstoneState.status === "unavailable"
    ) {
      this.log(
        "warn",
        localTombstoneState.status === "corrupted"
          ? "tombstone_corrupted_fail_closed"
          : "tombstone_unavailable_fail_closed",
        localTombstoneState.validationErrorCode ?? localTombstoneState.errorCode
      );
      return createEmptySnapshot();
    }

    if (
      deletionGuardState.status === "corrupted_guard" ||
      deletionGuardState.status === "unavailable_guard"
    ) {
      this.log(
        "warn",
        deletionGuardState.status === "corrupted_guard"
          ? "deletion_guard_corrupted_fail_closed"
          : "deletion_guard_unavailable_fail_closed",
        deletionGuardState.validationErrorCode ?? deletionGuardState.errorCode
      );
      return createEmptySnapshot();
    }

    if (gate.status === "protection_corrupted" || !this.adapter.isAvailable()) {
      this.log("warn", "boot_gate_fail_closed", gate.status);
      return createEmptySnapshot();
    }

    const localTombstone = selectLatestTombstone(
      localTombstoneState.status === "valid" ? localTombstoneState.tombstone : null,
      this.sessionDeletionTombstone,
      this.idbVerificationState === "verified_blocked" ? this.idbTombstoneSnapshotForGate : null
    );
    const activeGuard =
      deletionGuardState.status === "active_persisted_guard" ||
      deletionGuardState.status === "active_runtime_guard"
        ? deletionGuardState.guard
        : null;
    const hasDeletionBlocker =
      localTombstone !== null ||
      activeGuard !== null ||
      this.idbVerificationState === "verified_blocked";

    const primaryRead = safeAdapterGetItem(this.adapter, OPERATIONAL_STORAGE_KEY);
    if (!primaryRead.ok) {
      this.log("warn", "storage_read_unavailable", primaryRead.errorCode);
      if (hasDeletionBlocker || !gate.backupRecoveryAllowed) {
        if (!gate.backupRecoveryAllowed) {
          this.log("warn", "boot_gate_backup_recovery_blocked", gate.status);
        }
        return createEmptySnapshot();
      }
      return this.recoverSnapshotFromBackup() ?? createEmptySnapshot();
    }

    const rawStr = primaryRead.value;
    if (!rawStr) {
      // Regola G & C3-C2b-G & C3-C2b-I: con tombstone, guardia o verifica IndexedDB non ancora completata/disponibile,
      // nessuna migrazione automatica dalle chiavi legacy è consentita.
      if (hasDeletionBlocker || !gate.legacyMigrationAllowed) {
        if (!gate.legacyMigrationAllowed) {
          this.log("warn", "boot_gate_legacy_migration_blocked", gate.status);
        }
        return createEmptySnapshot();
      }
      const { snapshot, migrated, fromVersion, backupWriteResult } =
        this.migrationManager.migrate(null, this.adapter, this.validator, {
          allowLegacyMigration: true,
        });
      if (backupWriteResult && !backupWriteResult.ok) {
        this.log("warn", "migration_backup_write_failed", backupWriteResult.errorCode);
      }
      if (migrated) {
        this.persistSnapshot(snapshot, "migration");
        if (this.lastWriteResult && !this.lastWriteResult.ok) {
          this.log(
            "warn",
            "migration_persist_failed_fail_closed",
            `${this.lastWriteResult.status}:${this.lastWriteResult.errorCode ?? "WRITE_ERROR"}`
          );
          return createEmptySnapshot();
        }
        this.log("info", "migration_completed", `from v${fromVersion} to v${CURRENT_SCHEMA_VERSION}`);
      }
      return snapshot;
    }

    try {
      const parsed = JSON.parse(rawStr);
      if (!isPlainRecord(parsed)) {
        throw new Error("Invalid operational snapshot structure");
      }
      if (
        parsed.recordType === "operational_tombstone" ||
        parsed.id === OPERATIONAL_TOMBSTONE_KEY ||
        parsed.recordType === "operational_deletion_guard" ||
        parsed.id === OPERATIONAL_DELETION_GUARD_KEY ||
        parsed.status === "corrupted" ||
        (parsed.domain !== undefined && parsed.domain !== "operational") ||
        (typeof parsed.schemaVersion === "number" && parsed.schemaVersion > CURRENT_SCHEMA_VERSION)
      ) {
        throw new Error("Rejected invalid or unsupported operational envelope");
      }
      const payloadObj = isPlainRecord(parsed.payload) ? parsed.payload : parsed;
      if (
        typeof payloadObj.schemaVersion === "number" &&
        payloadObj.schemaVersion > CURRENT_SCHEMA_VERSION
      ) {
        throw new Error("Rejected unsupported future payload schema");
      }

      const payloadFromVersion =
        typeof payloadObj.schemaVersion === "number"
          ? payloadObj.schemaVersion
          : typeof parsed.schemaVersion === "number"
          ? parsed.schemaVersion
          : 0;
      const payloadAlreadyMigrated =
        payloadFromVersion >= CURRENT_SCHEMA_VERSION &&
        payloadObj.legacyMigrationCompleted === true;

      if (
        (parsed.source === "migration" || !payloadAlreadyMigrated) &&
        !gate.legacyMigrationAllowed
      ) {
        this.log("warn", "boot_gate_unverified_migration_snapshot_blocked", gate.status);
        return createEmptySnapshot();
      }

      if (hasDeletionBlocker) {
        if (parsed.source === "migration") {
          return createEmptySnapshot();
        }
        const snapRev = extractEnvelopeRevision(parsed, payloadObj);
        const snapMs = parseTimestampMs(payloadObj.updatedAt ?? parsed.updatedAt);
        if (localTombstone && !doesSnapshotSupersedeTombstone(snapRev, snapMs, localTombstone, true)) {
          return createEmptySnapshot();
        }
        if (activeGuard && !doesSnapshotSupersedeGuard(snapRev, snapMs, activeGuard)) {
          return createEmptySnapshot();
        }
      }

      const allowLegacyMigrationHere = !hasDeletionBlocker && gate.legacyMigrationAllowed;
      const { snapshot, migrated, fromVersion, backupWriteResult } =
        this.migrationManager.migrate(parsed, this.adapter, this.validator, {
          allowLegacyMigration: allowLegacyMigrationHere,
        });

      this.lastKnownRevision = Math.max(this.lastKnownRevision, snapshot.revision);
      if (backupWriteResult && !backupWriteResult.ok) {
        this.log("warn", "migration_backup_write_failed", backupWriteResult.errorCode);
      }
      if (migrated) {
        this.log("info", "migration_completed", `from v${fromVersion} to v${CURRENT_SCHEMA_VERSION}`);
        this.persistSnapshot(snapshot, "migration");
      }
      return snapshot;
    } catch {
      this.log("warn", "corrupted_storage_detected", "Attempting safe backup recovery");
      if (hasDeletionBlocker || !gate.backupRecoveryAllowed) {
        if (!gate.backupRecoveryAllowed) {
          this.log("warn", "boot_gate_backup_recovery_blocked", gate.status);
        }
        return createEmptySnapshot();
      }
      return this.recoverSnapshotFromBackup() ?? createEmptySnapshot();
    }
  }

  private async mirrorWriteWithPostTombstoneCleanup(
    serializedEnvelope: string,
    expectedMutationCounter: number,
    allowTombstoneCleanup: boolean
  ): Promise<void> {
    if (!this.idbMirrorEnabled) return;
    try {
      if (!allowTombstoneCleanup) {
        const tombRead = await this.idbMirror.get(ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY);
        if (
          tombRead.status === "failed" ||
          tombRead.status === "rejected" ||
          (tombRead.status === "succeeded" && tombRead.found)
        ) {
          this.log(
            "warn",
            "non_voluntary_mirror_write_blocked_by_idb_tombstone",
            tombRead.status
          );
          return;
        }
        if (this.mutationCounter !== expectedMutationCounter) {
          return;
        }
      }

      const putRes = await this.idbMirror.put(OPERATIONAL_STORAGE_KEY, serializedEnvelope);
      if (!putRes.ok) {
        this.log(
          "warn",
          "mirror_put_failed",
          `${putRes.status}:${putRes.errorCode ?? "UNKNOWN"}`
        );
        return;
      }
      if (!allowTombstoneCleanup || this.mutationCounter !== expectedMutationCounter) {
        return;
      }
      const tombDeleteRes = await this.idbMirror.delete(ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY);
      if (!tombDeleteRes.ok && tombDeleteRes.status !== "unsupported") {
        this.log(
          "warn",
          "mirror_tombstone_delete_failed",
          `${tombDeleteRes.status}:${tombDeleteRes.errorCode ?? "UNKNOWN"}`
        );
      }
    } catch {
      this.log("warn", "mirror_put_unexpected_error");
    }
  }

  persistSnapshot(
    snapshot: OperationalDataSnapshot,
    source: StorageRecordEnvelope<OperationalDataSnapshot>["source"] = "user"
  ): OperationalDataSnapshot {
    if (this.writeLock) {
      this.log("warn", "concurrent_write_prevented");
      this.lastWriteResult = {
        ok: false,
        status: "failed",
        errorCode: "WRITE_ERROR",
        message: "Concurrent write prevented",
      };
      return snapshot;
    }
    this.writeLock = true;
    try {
      const localTombstoneState = this.readLocalTombstoneState();
      const deletionGuardState = this.readDeletionGuardState();
      const isVoluntaryUserWrite = source === "user" || source === "import";

      // Fail-closed: migrazioni o engine automatici non possono mai scrivere o rimuovere tombstone/guardie
      // né persistere prima che la verifica di protezione (incluso IndexedDB se abilitato) sia completata.
      if (
        (localTombstoneState.status !== "missing" ||
          this.sessionDeletionTombstone !== null ||
          deletionGuardState.status !== "inactive" ||
          this.idbVerificationState === "unverified" ||
          this.idbVerificationState === "unavailable" ||
          this.idbVerificationState === "corrupted" ||
          this.idbVerificationState === "verified_blocked") &&
        !isVoluntaryUserWrite
      ) {
        this.log(
          "warn",
          "non_voluntary_write_blocked_by_tombstone",
          localTombstoneState.status !== "missing"
            ? localTombstoneState.status
            : deletionGuardState.status !== "inactive"
            ? deletionGuardState.status
            : this.idbVerificationState
        );
        this.lastWriteResult = {
          ok: false,
          status: "failed",
          errorCode:
            localTombstoneState.status === "unavailable"
              ? localTombstoneState.errorCode ?? "STORAGE_UNAVAILABLE"
              : deletionGuardState.status === "unavailable_guard"
              ? deletionGuardState.errorCode ?? "STORAGE_UNAVAILABLE"
              : "WRITE_ERROR",
          message: "Scrittura automatica bloccata da tombstone, guardia o boot gate non verificato.",
        };
        return snapshot;
      }

      if (
        localTombstoneState.status === "unavailable" ||
        deletionGuardState.status === "unavailable_guard"
      ) {
        const unavailableErrCode =
          localTombstoneState.status === "unavailable"
            ? localTombstoneState.errorCode ?? "STORAGE_UNAVAILABLE"
            : deletionGuardState.errorCode ?? "STORAGE_UNAVAILABLE";
        this.log(
          "warn",
          "voluntary_write_blocked_tombstone_unavailable",
          unavailableErrCode
        );
        this.lastWriteResult = {
          ok: false,
          status: "failed",
          errorCode: unavailableErrCode,
          message: "Impossibile verificare lo stato del tombstone o guardia locale nello storage.",
        };
        return snapshot;
      }

      const localTombstone =
        localTombstoneState.status === "valid" ? localTombstoneState.tombstone : null;
      const activeTombstone = selectLatestTombstone(
        localTombstone,
        this.sessionDeletionTombstone,
        this.idbTombstoneSnapshotForGate
      );
      const activeGuard =
        deletionGuardState.status === "active_persisted_guard" ||
        deletionGuardState.status === "active_runtime_guard"
          ? deletionGuardState.guard
          : null;
      const existingLocalRev = this.readRawRevision(OPERATIONAL_STORAGE_KEY);
      const baseRevision = Math.max(
        snapshot.revision ?? 0,
        activeTombstone?.deletedRevision ?? 0,
        activeGuard?.deletedRevision ?? 0,
        this.lastKnownRevision,
        existingLocalRev,
        0
      );

      const nowIso = new Date().toISOString();
      const nextSnapshot: OperationalDataSnapshot = {
        ...snapshot,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        updatedAt: nowIso,
        revision: baseRevision + 1,
        legacyMigrationCompleted: true,
        plans: dedupeById(snapshot.plans),
        missions: dedupeById(snapshot.missions),
        growthGoals: dedupeById(snapshot.growthGoals),
      };

      const { serialized } = this.buildEnvelopeForSnapshot(nextSnapshot, source);
      const hadActiveOrCorruptProtection =
        localTombstoneState.status !== "missing" ||
        this.sessionDeletionTombstone !== null ||
        deletionGuardState.status !== "inactive" ||
        this.idbTombstoneSnapshotForGate !== null;

      // Non copiare in backup eventuali dati pre-cancellazione ancora presenti prima che la nuova scrittura primaria riesca.
      if (!hadActiveOrCorruptProtection) {
        const existingRead = safeAdapterGetItem(this.adapter, OPERATIONAL_STORAGE_KEY);
        if (
          existingRead.ok &&
          existingRead.value &&
          isValidBackupCandidate(existingRead.value)
        ) {
          const backupWrite = safeAdapterSetItem(
            this.adapter,
            OPERATIONAL_BACKUP_KEY,
            existingRead.value
          );
          if (!backupWrite.ok) {
            this.log(
              "warn",
              "backup_write_failed",
              `${backupWrite.status}:${backupWrite.errorCode ?? "UNKNOWN"}`
            );
          }
        }
      }

      const primaryWrite = safeAdapterSetItem(
        this.adapter,
        OPERATIONAL_STORAGE_KEY,
        serialized
      );
      this.lastWriteResult = primaryWrite;

      if (!primaryWrite.ok) {
        this.log(
          "error",
          primaryWrite.status === "unverifiable"
            ? "snapshot_write_unverifiable"
            : "snapshot_write_failed",
          `${primaryWrite.errorCode ?? "WRITE_ERROR"}:${primaryWrite.message ?? ""}`
        );
        return snapshot;
      }

      // Se era attivo un tombstone o una guardia (valido o corrotto), allinea anche il backup al nuovo snapshot volontario
      // per evitare che eventuali vecchi backup pre-cancellazione possano riemergere in futuro.
      if (hadActiveOrCorruptProtection) {
        const syncedBackup = safeAdapterSetItem(
          this.adapter,
          OPERATIONAL_BACKUP_KEY,
          serialized
        );
        if (!syncedBackup.ok) {
          safeAdapterRemoveItem(this.adapter, OPERATIONAL_BACKUP_KEY);
        }
      }

      // Solo dopo aver persistito con successo il nuovo snapshot: aggiorna contatore e supera tombstone/guardia.
      this.mutationCounter += 1;
      const postMutationCounter = this.mutationCounter;
      this.lastKnownRevision = Math.max(this.lastKnownRevision, nextSnapshot.revision);
      this.sessionDeletionTombstone = null;
      this.idbTombstoneSnapshotForGate = null;
      this.clearRuntimeDeletionGuard();
      if (
        this.idbVerificationState === "verified_clean" ||
        (isVoluntaryUserWrite && this.idbVerificationState === "verified_blocked")
      ) {
        this.idbVerificationState = "verified_clean";
        this.idbVerifiedAtMutationCounter = postMutationCounter;
      }

      if (localTombstoneState.status === "valid") {
        const tombRemove = safeAdapterRemoveItem(this.adapter, OPERATIONAL_TOMBSTONE_KEY);
        if (!tombRemove.ok) {
          this.log(
            "warn",
            "local_tombstone_remove_failed",
            `${tombRemove.status}:${tombRemove.errorCode ?? "WRITE_ERROR"}`
          );
        }
      } else if (localTombstoneState.status === "corrupted" && isVoluntaryUserWrite) {
        // Regola esplicita e verificabile: solo una nuova scrittura volontaria utente/import già persistita
        // può rimuovere un tombstone locale corrotto dopo aver escluso qualsiasi dato pre-esistente.
        const corruptTombRemove = safeAdapterRemoveItem(this.adapter, OPERATIONAL_TOMBSTONE_KEY);
        if (corruptTombRemove.ok) {
          this.log("info", "corrupted_tombstone_superseded_by_voluntary_write");
        } else {
          this.log(
            "warn",
            "corrupted_tombstone_remove_failed",
            `${corruptTombRemove.status}:${corruptTombRemove.errorCode ?? "WRITE_ERROR"}`
          );
        }
      }

      if (
        deletionGuardState.status === "active_persisted_guard" ||
        deletionGuardState.status === "corrupted_guard"
      ) {
        const guardRemove = safeAdapterRemoveItem(this.adapter, OPERATIONAL_DELETION_GUARD_KEY);
        if (!guardRemove.ok) {
          this.log(
            "warn",
            "local_deletion_guard_remove_failed",
            `${guardRemove.status}:${guardRemove.errorCode ?? "WRITE_ERROR"}`
          );
        }
      }

      if (this.idbMirrorEnabled) {
        void this.mirrorWriteWithPostTombstoneCleanup(
          serialized,
          postMutationCounter,
          isVoluntaryUserWrite
        );
      }
      this.log("info", "snapshot_saved", `rev=${nextSnapshot.revision}`);
      return nextSnapshot;
    } finally {
      this.writeLock = false;
    }
  }

  getPlans(): PersonalPlan[] {
    return this.loadSnapshot().plans;
  }

  savePlans(plans: PersonalPlan[]): OperationalDataSnapshot {
    const current = this.loadSnapshot();
    return this.persistSnapshot({ ...current, plans });
  }

  getMissions(): AdaptiveMission[] {
    return this.loadSnapshot().missions;
  }

  saveMissions(missions: AdaptiveMission[]): OperationalDataSnapshot {
    const current = this.loadSnapshot();
    return this.persistSnapshot({ ...current, missions });
  }

  getGrowthGoals(): GrowthGoal[] {
    return this.loadSnapshot().growthGoals;
  }

  saveGrowthGoals(growthGoals: GrowthGoal[]): OperationalDataSnapshot {
    const current = this.loadSnapshot();
    return this.persistSnapshot({ ...current, growthGoals });
  }

  savePreferences(preferences: OperationalPreferences): OperationalDataSnapshot {
    const current = this.loadSnapshot();
    return this.persistSnapshot({
      ...current,
      preferences: { ...current.preferences, ...preferences },
    });
  }

  verifyIntegrity(): IntegrityReport {
    const read = safeAdapterGetItem(this.adapter, OPERATIONAL_STORAGE_KEY);
    if (!read.ok) {
      return {
        valid: false,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        checkedAt: new Date().toISOString(),
        totalRecords: 0,
        validRecords: 0,
        corruptedRecords: 0,
        recoveredCount: 0,
        issues: ["Storage operativo non accessibile o non verificabile."],
      };
    }
    const rawStr = read.value;
    if (!rawStr) {
      return {
        valid: true,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        checkedAt: new Date().toISOString(),
        totalRecords: 0,
        validRecords: 0,
        corruptedRecords: 0,
        recoveredCount: 0,
        issues: [],
      };
    }
    try {
      const parsed = JSON.parse(rawStr);
      const { report } = this.validator.validateAndSanitize(parsed.payload ?? parsed);
      return report;
    } catch {
      return {
        valid: false,
        schemaVersion: CURRENT_SCHEMA_VERSION,
        checkedAt: new Date().toISOString(),
        totalRecords: 0,
        validRecords: 0,
        corruptedRecords: 1,
        recoveredCount: 0,
        issues: ["JSON nello storage operativo non leggibile."],
      };
    }
  }

  private buildTombstoneRecord(): {
    tombstone: OperationalDeletionTombstone;
    serialized: string;
    previousTombstoneState: LocalTombstoneState;
  } {
    const previousTombstoneState = this.readLocalTombstoneState();
    const existingGuardState = this.readDeletionGuardState();
    const existingValidTombstone =
      previousTombstoneState.status === "valid"
        ? previousTombstoneState.tombstone
        : this.sessionDeletionTombstone;
    const deletedRevision = Math.max(
      this.readRawRevision(OPERATIONAL_STORAGE_KEY),
      this.readRawRevision(OPERATIONAL_BACKUP_KEY),
      existingValidTombstone?.deletedRevision ?? 0,
      existingGuardState.guard?.deletedRevision ?? 0,
      this.lastKnownRevision,
      0
    );
    const nowIso = new Date().toISOString();
    const tombstone: OperationalDeletionTombstone = {
      id: OPERATIONAL_TOMBSTONE_KEY,
      recordType: "operational_tombstone",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      domain: "operational",
      status: "archived",
      deletedAt: nowIso,
      deletedRevision,
      source: "user",
      scope: "operational_only",
      reason: "user_delete",
    };
    return {
      tombstone,
      serialized: JSON.stringify(tombstone),
      previousTombstoneState,
    };
  }

  private activateDeletionGuard(
    tombstone: OperationalDeletionTombstone,
    reason: OperationalDeletionGuardRecord["reason"],
    partialDeletion: boolean,
    persistMarkerLocally: boolean
  ): {
    deletionGuardActive: boolean;
    deletionGuardPersistedLocal: boolean;
  } {
    const guard: OperationalDeletionGuardRecord = {
      id: OPERATIONAL_DELETION_GUARD_KEY,
      recordType: "operational_deletion_guard",
      schemaVersion: CURRENT_SCHEMA_VERSION,
      domain: "operational",
      status: "archived",
      deletedAt: tombstone.deletedAt,
      deletedRevision: tombstone.deletedRevision,
      partialDeletion,
      legacyMigrationBlocked: true,
      reason,
    };
    this.setRuntimeDeletionGuard(guard);

    let persistedMarker = false;
    if (persistMarkerLocally) {
      const guardWrite = safeAdapterSetItem(
        this.adapter,
        OPERATIONAL_DELETION_GUARD_KEY,
        JSON.stringify(guard)
      );
      persistedMarker = guardWrite.ok && this.verifyLocalGuardPersisted(guard);
      if (!persistedMarker) {
        this.log(
          "warn",
          "operational_deletion_guard_persist_failed",
          guardWrite.ok
            ? "unverifiable:READBACK_MISMATCH"
            : `${guardWrite.status}:${guardWrite.errorCode ?? "WRITE_ERROR"}`
        );
      }
    }
    return {
      deletionGuardActive: true,
      deletionGuardPersistedLocal: persistedMarker,
    };
  }

  private executeLocalTombstoneAndDelete(): {
    ok: boolean;
    deletedLocal: boolean;
    partialDeletion: boolean;
    tombstonePersistedLocal: boolean;
    deletionGuardActive: boolean;
    deletionGuardPersistedLocal: boolean;
    tombstone: OperationalDeletionTombstone;
    serializedTombstone: string;
    localWriteResult: StorageWriteResult;
    errors: string[];
  } {
    const errors: string[] = [];
    const {
      tombstone,
      serialized: serializedTombstone,
      previousTombstoneState,
    } = this.buildTombstoneRecord();
    const hadPreviousTombstone =
      previousTombstoneState.status === "valid" ||
      previousTombstoneState.status === "corrupted";

    const prePrimaryRead = safeAdapterGetItem(this.adapter, OPERATIONAL_STORAGE_KEY);
    const preBackupRead = safeAdapterGetItem(this.adapter, OPERATIONAL_BACKUP_KEY);
    const prePlansRead = safeAdapterGetItem(this.adapter, PLANS_STORAGE_KEY);

    let tombWriteResult = safeAdapterSetItem(
      this.adapter,
      OPERATIONAL_TOMBSTONE_KEY,
      serializedTombstone
    );
    if (tombWriteResult.ok && !this.verifyLocalTombstonePersisted(tombstone)) {
      tombWriteResult = {
        ok: false,
        status: "unverifiable",
        errorCode: "WRITE_ERROR",
        message: "Verifica readback del tombstone operativo locale fallita.",
      };
    }
    let quotaDeferredTombstone = false;

    if (!tombWriteResult.ok) {
      if (tombWriteResult.errorCode === "QUOTA_EXCEEDED") {
        // Se la quota locale è piena, rimuove prima i payload operativi per liberare spazio per il tombstone.
        quotaDeferredTombstone = true;
      } else {
        this.lastWriteResult = tombWriteResult;
        errors.push(
          `Impossibile salvare il tombstone locale (${tombWriteResult.errorCode ?? tombWriteResult.status}).`
        );
        this.log(
          "error",
          "operational_tombstone_write_failed",
          `${tombWriteResult.status}:${tombWriteResult.errorCode ?? "WRITE_ERROR"}`
        );
        return {
          ok: false,
          deletedLocal: false,
          partialDeletion: false,
          tombstonePersistedLocal: false,
          deletionGuardActive: false,
          deletionGuardPersistedLocal: false,
          tombstone,
          serializedTombstone,
          localWriteResult: tombWriteResult,
          errors,
        };
      }
    }

    const removePrimary = safeAdapterRemoveItem(this.adapter, OPERATIONAL_STORAGE_KEY);
    const removeBackup = safeAdapterRemoveItem(this.adapter, OPERATIONAL_BACKUP_KEY);
    const removePlans = safeAdapterRemoveItem(this.adapter, PLANS_STORAGE_KEY);
    const removeResults = [removePrimary, removeBackup, removePlans];
    const failedRemove = removeResults.find((r) => !r.ok);

    if (failedRemove) {
      this.lastWriteResult = failedRemove;
      const primaryRemoved =
        removePrimary.ok && (!prePrimaryRead.ok || prePrimaryRead.value !== null);
      const backupRemoved =
        removeBackup.ok && (!preBackupRead.ok || preBackupRead.value !== null);
      const plansRemoved =
        removePlans.ok && (!prePlansRead.ok || prePlansRead.value !== null);
      const partialDeletion = primaryRemoved || backupRemoved || plansRemoved;

      let tombstoneStillPersisted = false;
      let guardStatus = {
        deletionGuardActive: false,
        deletionGuardPersistedLocal: false,
      };

      if (partialDeletion) {
        if (quotaDeferredTombstone) {
          tombWriteResult = safeAdapterSetItem(
            this.adapter,
            OPERATIONAL_TOMBSTONE_KEY,
            serializedTombstone
          );
          if (tombWriteResult.ok && !this.verifyLocalTombstonePersisted(tombstone)) {
            tombWriteResult = {
              ok: false,
              status: "unverifiable",
              errorCode: "WRITE_ERROR",
              message: "Verifica readback del tombstone operativo locale fallita.",
            };
          }
        }
        tombstoneStillPersisted =
          tombWriteResult.ok && this.verifyLocalTombstonePersisted(tombstone);
        this.mutationCounter += 1;
        this.lastKnownRevision = Math.max(this.lastKnownRevision, tombstone.deletedRevision);
        this.sessionDeletionTombstone = tombstone;
        guardStatus = this.activateDeletionGuard(
          tombstone,
          "partial_deletion",
          true,
          !tombstoneStillPersisted
        );
        if (tombstoneStillPersisted) {
          safeAdapterRemoveItem(this.adapter, OPERATIONAL_DELETION_GUARD_KEY);
        }
      } else if (!hadPreviousTombstone && tombWriteResult.ok) {
        safeAdapterRemoveItem(this.adapter, OPERATIONAL_TOMBSTONE_KEY);
      }

      errors.push(
        `Impossibile rimuovere i dati operativi locali (${failedRemove.errorCode ?? failedRemove.status}).`
      );
      this.log(
        "error",
        partialDeletion ? "operational_data_partial_delete_failed" : "operational_data_delete_failed",
        `${failedRemove.status}:${failedRemove.errorCode ?? "WRITE_ERROR"}`
      );
      return {
        ok: false,
        deletedLocal: false,
        partialDeletion,
        tombstonePersistedLocal: tombstoneStillPersisted,
        deletionGuardActive: guardStatus.deletionGuardActive,
        deletionGuardPersistedLocal: guardStatus.deletionGuardPersistedLocal,
        tombstone,
        serializedTombstone,
        localWriteResult: failedRemove,
        errors,
      };
    }

    if (quotaDeferredTombstone) {
      tombWriteResult = safeAdapterSetItem(
        this.adapter,
        OPERATIONAL_TOMBSTONE_KEY,
        serializedTombstone
      );
      if (tombWriteResult.ok && !this.verifyLocalTombstonePersisted(tombstone)) {
        tombWriteResult = {
          ok: false,
          status: "unverifiable",
          errorCode: "WRITE_ERROR",
          message: "Verifica readback del tombstone operativo locale fallita.",
        };
      }
      if (!tombWriteResult.ok) {
        errors.push(
          `Dati locali eliminati, ma scrittura tombstone locale fallita (${tombWriteResult.errorCode ?? tombWriteResult.status}).`
        );
        this.log(
          "warn",
          "operational_tombstone_post_delete_write_failed",
          `${tombWriteResult.status}:${tombWriteResult.errorCode ?? "WRITE_ERROR"}`
        );
      }
    }

    const verifiedLocalTombstone =
      tombWriteResult.ok && this.verifyLocalTombstonePersisted(tombstone);
    if (!verifiedLocalTombstone && tombWriteResult.ok) {
      tombWriteResult = {
        ok: false,
        status: "unverifiable",
        errorCode: "WRITE_ERROR",
        message: "Verifica readback del tombstone operativo locale fallita.",
      };
      errors.push("Dati locali eliminati, ma verifica readback del tombstone locale fallita.");
    }

    this.mutationCounter += 1;
    this.lastKnownRevision = Math.max(this.lastKnownRevision, tombstone.deletedRevision);
    this.sessionDeletionTombstone = tombstone;

    let guardStatus = {
      deletionGuardActive: false,
      deletionGuardPersistedLocal: false,
    };
    if (verifiedLocalTombstone) {
      this.clearRuntimeDeletionGuard();
      safeAdapterRemoveItem(this.adapter, OPERATIONAL_DELETION_GUARD_KEY);
    } else {
      guardStatus = this.activateDeletionGuard(
        tombstone,
        "tombstone_persist_failed",
        false,
        true
      );
    }

    this.lastWriteResult = verifiedLocalTombstone
      ? { ok: true, status: "succeeded" }
      : tombWriteResult;

    return {
      ok: verifiedLocalTombstone,
      deletedLocal: true,
      partialDeletion: false,
      tombstonePersistedLocal: verifiedLocalTombstone,
      deletionGuardActive: guardStatus.deletionGuardActive,
      deletionGuardPersistedLocal: guardStatus.deletionGuardPersistedLocal,
      tombstone,
      serializedTombstone,
      localWriteResult: this.lastWriteResult,
      errors,
    };
  }

  private async executeMirrorTombstoneAndDelete(
    serializedTombstone: string,
    expectedMutationCounter: number
  ): Promise<{
    tombstoneRes: IndexedDbMirrorWriteResult | null;
    deleteRes: IndexedDbMirrorWriteResult | null;
    tombstonePersistedMirror: boolean;
    deletedMirror: boolean;
    errors: string[];
  }> {
    const errors: string[] = [];
    if (!this.idbMirrorEnabled) {
      return {
        tombstoneRes: null,
        deleteRes: null,
        tombstonePersistedMirror: false,
        deletedMirror: false,
        errors,
      };
    }

    try {
      // 1. Scrive prima il tombstone IndexedDB nella coda FIFO condivisa.
      const tombstoneRes = await this.idbMirror.put(
        ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY,
        serializedTombstone
      );
      if (tombstoneRes.status === "unsupported") {
        return {
          tombstoneRes,
          deleteRes: null,
          tombstonePersistedMirror: false,
          deletedMirror: false,
          errors,
        };
      }
      if (!tombstoneRes.ok) {
        errors.push(
          `Scrittura tombstone IndexedDB fallita (${tombstoneRes.errorCode ?? tombstoneRes.status}).`
        );
        this.log(
          "warn",
          "mirror_tombstone_write_failed",
          `${tombstoneRes.status}:${tombstoneRes.errorCode ?? "UNKNOWN"}`
        );
        return {
          tombstoneRes,
          deleteRes: null,
          tombstonePersistedMirror: false,
          deletedMirror: false,
          errors,
        };
      }

      // 2. Rimuove il record operativo IndexedDB SOLO dopo aver stabilito la protezione del tombstone
      //    e solo se nessuna nuova mutazione utente è sopraggiunta nel frattempo.
      if (this.mutationCounter !== expectedMutationCounter) {
        return {
          tombstoneRes,
          deleteRes: null,
          tombstonePersistedMirror: true,
          deletedMirror: false,
          errors,
        };
      }

      const deleteRes = await this.idbMirror.delete(OPERATIONAL_STORAGE_KEY);
      if (!deleteRes.ok) {
        errors.push(
          `Rimozione dato operativo IndexedDB fallita (${deleteRes.errorCode ?? deleteRes.status}).`
        );
        this.log(
          "warn",
          "mirror_delete_failed",
          `${deleteRes.status}:${deleteRes.errorCode ?? "UNKNOWN"}`
        );
        return {
          tombstoneRes,
          deleteRes,
          tombstonePersistedMirror: true,
          deletedMirror: false,
          errors,
        };
      }

      return {
        tombstoneRes,
        deleteRes,
        tombstonePersistedMirror: true,
        deletedMirror: true,
        errors,
      };
    } catch {
      errors.push("Errore inatteso durante cancellazione su mirror IndexedDB.");
      this.log("warn", "mirror_delete_unexpected_error");
      return {
        tombstoneRes: null,
        deleteRes: null,
        tombstonePersistedMirror: false,
        deletedMirror: false,
        errors,
      };
    }
  }

  /**
   * API sincrona di cancellazione dei dati operativi.
   * Restituisce `true` SOLO se i dati operativi locali sono stati eliminati E il tombstone locale
   * persistente è stato salvato con successo (oltre ad accodare la cancellazione asincrona su IndexedDB).
   * Limite sincrono documentato: l'esito asincrono delle operazioni IndexedDB non viene atteso qui;
   * usare `deleteOperationalDataAsync()` per la verifica completa anche sul mirror IndexedDB.
   */
  deleteOperationalData(confirmed: boolean): boolean {
    if (!confirmed) {
      this.log("warn", "delete_blocked_missing_confirmation");
      return false;
    }
    const localPhase = this.executeLocalTombstoneAndDelete();
    if (!localPhase.deletedLocal) {
      if (localPhase.partialDeletion && this.idbMirrorEnabled) {
        if (this.requiresIndexedDbVerification()) {
          this.idbVerificationState = "unverified";
          this.idbVerifiedAtMutationCounter = null;
          this.idbTombstoneSnapshotForGate = null;
        }
        const expectedCounter = this.mutationCounter;
        void this.executeMirrorTombstoneAndDelete(
          localPhase.serializedTombstone,
          expectedCounter
        );
      }
      return false;
    }
    if (this.idbMirrorEnabled) {
      if (this.requiresIndexedDbVerification()) {
        this.idbVerificationState = "unverified";
        this.idbVerifiedAtMutationCounter = null;
        this.idbTombstoneSnapshotForGate = null;
      }
      const expectedCounter = this.mutationCounter;
      void this.executeMirrorTombstoneAndDelete(
        localPhase.serializedTombstone,
        expectedCounter
      );
    }
    if (!localPhase.tombstonePersistedLocal) {
      this.log("warn", "operational_data_deleted_without_persistent_local_tombstone");
      return false;
    }
    this.log("info", "operational_data_deleted");
    return true;
  }

  private resolveMirrorTombstoneStatusFromWrite(
    tombstoneRes: IndexedDbMirrorWriteResult | null
  ): MirrorTombstoneStatus {
    if (!this.idbMirrorEnabled || !tombstoneRes || tombstoneRes.status === "unsupported") {
      return "unavailable";
    }
    if (tombstoneRes.ok) {
      return "valid";
    }
    if (tombstoneRes.status === "rejected") {
      return "corrupted";
    }
    return "failed";
  }

  async deleteOperationalDataAsync(confirmed = true): Promise<OperationalDeletionResult> {
    if (!confirmed) {
      this.log("warn", "delete_blocked_missing_confirmation");
      const currentAssessment = this.getDeletionProtectionAssessment();
      return {
        ok: false,
        deletedLocal: false,
        deletedMirror: false,
        tombstonePersistedLocal: false,
        tombstonePersistedMirror: false,
        localProtectionPersisted: false,
        deletionGuardActive: false,
        deletionGuardPersistedLocal: false,
        protectionLevel: currentAssessment.level,
        durableGuarantee: currentAssessment.durableGuarantee,
        postRestartProtected: currentAssessment.postRestartProtected,
        requiresExplicitUserDecision: currentAssessment.requiresExplicitUserDecision,
        protectionAssessment: currentAssessment,
        status: "blocked",
        errors: ["Conferma esplicita richiesta per eliminare i dati operativi."],
        message: "Cancellazione bloccata: conferma esplicita mancante.",
      };
    }

    const localPhase = this.executeLocalTombstoneAndDelete();
    if (!localPhase.deletedLocal) {
      if (localPhase.partialDeletion && this.idbMirrorEnabled) {
        const expectedCounter = this.mutationCounter;
        const mirrorPhasePartial = await this.executeMirrorTombstoneAndDelete(
          localPhase.serializedTombstone,
          expectedCounter
        );
        const partialAssessment = this.computeDeletionProtectionAssessment({
          localTombstoneState: this.readLocalTombstoneState(),
          deletionGuardState: this.readDeletionGuardState(),
          mirrorTombstoneStatus: this.resolveMirrorTombstoneStatusFromWrite(
            mirrorPhasePartial.tombstoneRes
          ),
        });
        return {
          ok: false,
          deletedLocal: false,
          deletedMirror: mirrorPhasePartial.deletedMirror,
          tombstonePersistedLocal: localPhase.tombstonePersistedLocal,
          tombstonePersistedMirror: mirrorPhasePartial.tombstonePersistedMirror,
          localProtectionPersisted: localPhase.tombstonePersistedLocal,
          deletionGuardActive: localPhase.deletionGuardActive,
          deletionGuardPersistedLocal: localPhase.deletionGuardPersistedLocal,
          protectionLevel: partialAssessment.level,
          durableGuarantee: partialAssessment.durableGuarantee,
          postRestartProtected: partialAssessment.postRestartProtected,
          requiresExplicitUserDecision: partialAssessment.requiresExplicitUserDecision,
          protectionAssessment: partialAssessment,
          status: "partial_failure",
          tombstone: localPhase.tombstone,
          localWriteResult: localPhase.localWriteResult,
          mirrorTombstoneResult: mirrorPhasePartial.tombstoneRes,
          mirrorDeleteResult: mirrorPhasePartial.deleteRes,
          errors: [...localPhase.errors, ...mirrorPhasePartial.errors],
          message:
            partialAssessment.durableGuarantee
              ? "Cancellazione locale eseguita solo parzialmente; attivata protezione persistente anti-resurrezione."
              : "Cancellazione locale eseguita solo parzialmente; protezione attiva solo per la sessione corrente senza garanzia dopo il riavvio.",
        };
      }

      const failedAssessment = this.computeDeletionProtectionAssessment({
        localTombstoneState: this.readLocalTombstoneState(),
        deletionGuardState: this.readDeletionGuardState(),
        mirrorTombstoneStatus:
          !this.idbMirrorEnabled || !this.idbMirror.isSupported() ? "unavailable" : "unknown",
        deletionAttemptFailedWithoutBlock: !localPhase.partialDeletion,
      });

      return {
        ok: false,
        deletedLocal: false,
        deletedMirror: false,
        tombstonePersistedLocal: localPhase.tombstonePersistedLocal,
        tombstonePersistedMirror: false,
        localProtectionPersisted: localPhase.tombstonePersistedLocal,
        deletionGuardActive: localPhase.deletionGuardActive,
        deletionGuardPersistedLocal: localPhase.deletionGuardPersistedLocal,
        protectionLevel: failedAssessment.level,
        durableGuarantee: failedAssessment.durableGuarantee,
        postRestartProtected: failedAssessment.postRestartProtected,
        requiresExplicitUserDecision: failedAssessment.requiresExplicitUserDecision,
        protectionAssessment: failedAssessment,
        status: "failed",
        tombstone: localPhase.tombstone,
        localWriteResult: localPhase.localWriteResult,
        errors: localPhase.errors,
        message: "Cancellazione dei dati operativi locali non riuscita.",
      };
    }

    const expectedCounter = this.mutationCounter;
    const mirrorPhase = await this.executeMirrorTombstoneAndDelete(
      localPhase.serializedTombstone,
      expectedCounter
    );

    if (this.requiresIndexedDbVerification() && this.mutationCounter === expectedCounter) {
      if (mirrorPhase.tombstonePersistedMirror) {
        this.idbVerificationState = "verified_blocked";
        this.idbTombstoneSnapshotForGate = localPhase.tombstone;
        this.idbVerifiedAtMutationCounter = this.mutationCounter;
      } else if (mirrorPhase.tombstoneRes?.status === "rejected") {
        this.idbVerificationState = "corrupted";
        this.idbTombstoneSnapshotForGate = null;
        this.idbVerifiedAtMutationCounter = null;
      } else {
        this.idbVerificationState = "unavailable";
        this.idbTombstoneSnapshotForGate = null;
        this.idbVerifiedAtMutationCounter = null;
      }
    }

    const allErrors = [...localPhase.errors, ...mirrorPhase.errors];
    const mirrorUsed =
      this.idbMirrorEnabled &&
      mirrorPhase.tombstoneRes !== null &&
      mirrorPhase.tombstoneRes.status !== "unsupported";
    const mirrorFailed =
      mirrorUsed && (!mirrorPhase.tombstonePersistedMirror || !mirrorPhase.deletedMirror);

    const completed =
      localPhase.tombstonePersistedLocal && !mirrorFailed && allErrors.length === 0;
    const status: OperationalDeletionResult["status"] = completed
      ? "completed"
      : "partial_failure";

    const assessment = this.computeDeletionProtectionAssessment({
      localTombstoneState: this.readLocalTombstoneState(),
      deletionGuardState: this.readDeletionGuardState(),
      mirrorTombstoneStatus: this.resolveMirrorTombstoneStatusFromWrite(mirrorPhase.tombstoneRes),
    });

    if (completed) {
      this.log("info", "operational_data_deleted_async");
    } else {
      this.log("warn", "operational_data_delete_partial_failure", allErrors.join("; "));
    }

    let message = "Dati operativi eliminati con protezione tombstone completata.";
    if (!assessment.durableGuarantee) {
      message =
        "Dati operativi locali eliminati, ma nessun supporto durevole è disponibile: protezione attiva solo in memoria runtime e persa al riavvio completo.";
    } else if (!localPhase.tombstonePersistedLocal && mirrorFailed) {
      message =
        "Dati locali eliminati, ma protezione tombstone fallita sia in locale che su IndexedDB.";
    } else if (!localPhase.tombstonePersistedLocal) {
      message =
        "Dati locali eliminati, ma il tombstone locale non è stato persistito; protezione locale persistente assente.";
    } else if (mirrorFailed) {
      message =
        "Dati locali e tombstone locale protetti, ma aggiornamento tombstone/cancellazione su IndexedDB parzialmente fallito.";
    }

    return {
      ok: completed,
      deletedLocal: true,
      deletedMirror: mirrorPhase.deletedMirror,
      tombstonePersistedLocal: localPhase.tombstonePersistedLocal,
      tombstonePersistedMirror: mirrorPhase.tombstonePersistedMirror,
      localProtectionPersisted: localPhase.tombstonePersistedLocal,
      deletionGuardActive: localPhase.deletionGuardActive,
      deletionGuardPersistedLocal: localPhase.deletionGuardPersistedLocal,
      protectionLevel: assessment.level,
      durableGuarantee: assessment.durableGuarantee,
      postRestartProtected: assessment.postRestartProtected,
      requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
      protectionAssessment: assessment,
      status,
      tombstone: localPhase.tombstone,
      localWriteResult: localPhase.localWriteResult,
      mirrorTombstoneResult: mirrorPhase.tombstoneRes,
      mirrorDeleteResult: mirrorPhase.deleteRes,
      errors: allErrors,
      message,
    };
  }

  private hasConcurrentLocalChange(
    baselineCounter: number,
    baselinePrimaryRead: { ok: boolean; value: string | null },
    baselineTombstoneRead: { ok: boolean; value: string | null },
    baselineGuardRead: { ok: boolean; value: string | null }
  ): boolean {
    if (this.mutationCounter !== baselineCounter) {
      return true;
    }
    const postPrimaryRead = safeAdapterGetItem(this.adapter, OPERATIONAL_STORAGE_KEY);
    const postTombstoneRead = safeAdapterGetItem(this.adapter, OPERATIONAL_TOMBSTONE_KEY);
    const postGuardRead = safeAdapterGetItem(this.adapter, OPERATIONAL_DELETION_GUARD_KEY);
    return (
      postPrimaryRead.ok !== baselinePrimaryRead.ok ||
      postPrimaryRead.value !== baselinePrimaryRead.value ||
      postTombstoneRead.ok !== baselineTombstoneRead.ok ||
      postTombstoneRead.value !== baselineTombstoneRead.value ||
      postGuardRead.ok !== baselineGuardRead.ok ||
      postGuardRead.value !== baselineGuardRead.value
    );
  }

  private finalizeRecoveryResult(
    result: MirrorRecoveryResult,
    overrideMirrorTombstoneStatus?: MirrorTombstoneStatus
  ): MirrorRecoveryResult {
    const bootGateReport = this.evaluateBootProtectionGate(overrideMirrorTombstoneStatus);
    const resolvedAssessment =
      result.protectionAssessment ??
      this.computeDeletionProtectionAssessment({
        localTombstoneState: this.readLocalTombstoneState(),
        deletionGuardState: this.readDeletionGuardState(),
        mirrorTombstoneStatus:
          overrideMirrorTombstoneStatus ?? this.getEffectiveMirrorTombstoneStatus(),
      });
    return {
      ...result,
      protectionLevel: result.protectionLevel ?? resolvedAssessment.level,
      durableGuarantee: result.durableGuarantee ?? resolvedAssessment.durableGuarantee,
      requiresExplicitUserDecision:
        result.requiresExplicitUserDecision ?? resolvedAssessment.requiresExplicitUserDecision,
      protectionAssessment: resolvedAssessment,
      bootGateStatus: bootGateReport.status,
      bootGateReport,
      legacyMigrationBlocked:
        result.legacyMigrationBlocked ??
        (bootGateReport.blocked || result.status === "blocked_by_tombstone"),
    };
  }

  async recoverFromMirrorAsync(): Promise<MirrorRecoveryResult> {
    try {
      const baselineCounter = this.mutationCounter;
      const baselinePrimaryRead = safeAdapterGetItem(this.adapter, OPERATIONAL_STORAGE_KEY);
      const baselineBackupRead = safeAdapterGetItem(this.adapter, OPERATIONAL_BACKUP_KEY);
      const baselineTombstoneRead = safeAdapterGetItem(this.adapter, OPERATIONAL_TOMBSTONE_KEY);
      const baselineGuardRead = safeAdapterGetItem(this.adapter, OPERATIONAL_DELETION_GUARD_KEY);

      const localPrimary = baselinePrimaryRead.ok
        ? this.parseCandidateRaw(baselinePrimaryRead.value, false)
        : ({
            state: "missing",
            revision: 0,
            updatedAt: "",
            updatedAtMs: Number.NaN,
          } satisfies ParsedSnapshotCandidate);
      const localBackup = baselineBackupRead.ok
        ? this.parseCandidateRaw(baselineBackupRead.value, false)
        : ({
            state: "missing",
            revision: 0,
            updatedAt: "",
            updatedAtMs: Number.NaN,
          } satisfies ParsedSnapshotCandidate);
      const localTombstoneState = this.parseTombstoneReadResult(baselineTombstoneRead);
      const deletionGuardState = this.parseDeletionGuardReadResult(baselineGuardRead);
      const localTombstone =
        localTombstoneState.status === "valid" ? localTombstoneState.tombstone : null;
      const activeGuard =
        deletionGuardState.status === "active_persisted_guard" ||
        deletionGuardState.status === "active_runtime_guard"
          ? deletionGuardState.guard
          : null;

      if (!this.idbMirrorEnabled || !this.idbMirror.isSupported()) {
        const idbRequired = this.requiresIndexedDbVerification();
        if (idbRequired) {
          this.idbVerificationState = "unavailable";
          this.idbVerifiedAtMutationCounter = null;
          this.idbTombstoneSnapshotForGate = null;
        }
        const disabledResult: IndexedDbMirrorReadResult = {
          ok: false,
          operation: "get",
          key: ALLOWED_OPERATIONAL_IDB_KEY,
          status: "unsupported",
          found: false,
          value: null,
          errorCode: this.hasGlobalIndexedDbSignal() ? "SECURITY_ERROR" : "UNSUPPORTED",
          message: "IndexedDB non disponibile o disabilitato.",
        };

        if (
          localTombstoneState.status === "corrupted" ||
          localTombstoneState.status === "unavailable"
        ) {
          this.log(
            "warn",
            "recovery_blocked_by_opaque_local_tombstone",
            localTombstoneState.status
          );
          const assessment = this.computeDeletionProtectionAssessment({
            localTombstoneState,
            deletionGuardState,
            mirrorTombstoneStatus: "unavailable",
          });
          return this.finalizeRecoveryResult(
            {
              ok: false,
              applied: false,
              status: "blocked_by_tombstone",
              recordKind: "deletion_tombstone",
              sourceWinner: "tombstone",
              tombstone: null,
              localTombstoneStatus: localTombstoneState.status,
              deletionGuardStatus: deletionGuardState.status,
              protectionLevel: assessment.level,
              durableGuarantee: assessment.durableGuarantee,
              requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
              protectionAssessment: assessment,
              legacyMigrationBlocked: true,
              validationErrorCode: localTombstoneState.validationErrorCode,
              snapshot: createEmptySnapshot(),
              mirrorResult: disabledResult,
              message:
                localTombstoneState.status === "corrupted"
                  ? "Recovery bloccato fail-closed: tombstone operativo locale corrotto o non valido."
                  : "Recovery bloccato fail-closed: tombstone operativo locale non leggibile.",
            },
            "unavailable"
          );
        }

        if (
          deletionGuardState.status === "corrupted_guard" ||
          deletionGuardState.status === "unavailable_guard"
        ) {
          this.log(
            "warn",
            "recovery_blocked_by_opaque_deletion_guard",
            deletionGuardState.status
          );
          const assessment = this.computeDeletionProtectionAssessment({
            localTombstoneState,
            deletionGuardState,
            mirrorTombstoneStatus: "unavailable",
          });
          return this.finalizeRecoveryResult(
            {
              ok: false,
              applied: false,
              status: "blocked_by_tombstone",
              recordKind: "deletion_tombstone",
              sourceWinner: "tombstone",
              tombstone: null,
              localTombstoneStatus: localTombstoneState.status,
              deletionGuardStatus: deletionGuardState.status,
              protectionLevel: assessment.level,
              durableGuarantee: assessment.durableGuarantee,
              requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
              protectionAssessment: assessment,
              legacyMigrationBlocked: true,
              validationErrorCode: deletionGuardState.validationErrorCode,
              snapshot: createEmptySnapshot(),
              mirrorResult: disabledResult,
              message:
                deletionGuardState.status === "corrupted_guard"
                  ? "Recovery bloccato fail-closed: guardia locale di cancellazione corrotta o non valida."
                  : "Recovery bloccato fail-closed: guardia locale di cancellazione non leggibile.",
            },
            "unavailable"
          );
        }

        const activeLocalTombstone = selectLatestTombstone(
          localTombstone,
          this.sessionDeletionTombstone
        );
        const blockedByLocalTombstone =
          activeLocalTombstone !== null &&
          (localPrimary.state !== "valid" ||
            localPrimary.source === "migration" ||
            !doesSnapshotSupersedeTombstone(
              localPrimary.revision,
              localPrimary.updatedAtMs,
              activeLocalTombstone,
              true
            ));
        const blockedByActiveGuard =
          activeGuard !== null &&
          (localPrimary.state !== "valid" ||
            localPrimary.source === "migration" ||
            !doesSnapshotSupersedeGuard(
              localPrimary.revision,
              localPrimary.updatedAtMs,
              activeGuard
            ));

        if (blockedByLocalTombstone || blockedByActiveGuard) {
          if (
            localPrimary.state === "valid" &&
            localPrimary.source === "migration" &&
            baselinePrimaryRead.ok
          ) {
            safeAdapterRemoveItem(this.adapter, OPERATIONAL_STORAGE_KEY);
            safeAdapterRemoveItem(this.adapter, OPERATIONAL_BACKUP_KEY);
            this.mutationCounter += 1;
            this.log("warn", "spurious_migration_reverted_by_tombstone");
          }
          const assessment = this.computeDeletionProtectionAssessment({
            localTombstoneState,
            deletionGuardState,
            mirrorTombstoneStatus: "unavailable",
          });
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: false,
              status: "blocked_by_tombstone",
              recordKind: "deletion_tombstone",
              sourceWinner: "tombstone",
              tombstone: activeLocalTombstone,
              localTombstoneStatus: localTombstoneState.status,
              deletionGuardStatus: deletionGuardState.status,
              protectionLevel: assessment.level,
              durableGuarantee: assessment.durableGuarantee,
              requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
              protectionAssessment: assessment,
              legacyMigrationBlocked: true,
              snapshot: createEmptySnapshot(),
              mirrorResult: disabledResult,
              message: blockedByLocalTombstone
                ? "Recovery bloccato dal tombstone operativo locale."
                : "Recovery bloccato dalla guardia di cancellazione operativa locale.",
            },
            "unavailable"
          );
        }

        if (
          !idbRequired &&
          localPrimary.state === "corrupted" &&
          localBackup.state === "valid" &&
          localBackup.snapshot
        ) {
          const writeRes = this.applyRecoveredSnapshotLocally(localBackup.snapshot, "engine");
          if (!writeRes.ok) {
            return this.finalizeRecoveryResult(
              {
                ok: false,
                applied: false,
                status: "storage_write_failed",
                sourceWinner: "backup",
                snapshot: localBackup.snapshot,
                localTombstoneStatus: localTombstoneState.status,
                deletionGuardStatus: deletionGuardState.status,
                mirrorResult: disabledResult,
                localWriteResult: writeRes,
                message: "Impossibile ripristinare il backup nello storage locale.",
              },
              "unavailable"
            );
          }
          this.mutationCounter += 1;
          this.lastKnownRevision = Math.max(this.lastKnownRevision, localBackup.snapshot.revision);
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: true,
              status: "recovered_from_backup",
              recordKind: "active_snapshot",
              sourceWinner: "backup",
              snapshot: localBackup.snapshot,
              localTombstoneStatus: localTombstoneState.status,
              deletionGuardStatus: deletionGuardState.status,
              mirrorResult: disabledResult,
              localWriteResult: writeRes,
              message: "Dati operativi ripristinati dal backup locale.",
            },
            "unavailable"
          );
        }

        const safeLocalPrimary =
          localPrimary.state === "valid" &&
          localPrimary.snapshot &&
          !(idbRequired && localPrimary.source === "migration")
            ? localPrimary.snapshot
            : createEmptySnapshot();

        return this.finalizeRecoveryResult(
          {
            ok: false,
            applied: false,
            status: "mirror_unavailable",
            sourceWinner:
              safeLocalPrimary.plans.length > 0 ||
              safeLocalPrimary.missions.length > 0 ||
              safeLocalPrimary.growthGoals.length > 0 ||
              (localPrimary.state === "valid" && localPrimary.source !== "migration")
                ? "local"
                : "none",
            snapshot: safeLocalPrimary,
            localTombstoneStatus: localTombstoneState.status,
            deletionGuardStatus: deletionGuardState.status,
            legacyMigrationBlocked: idbRequired,
            mirrorResult: disabledResult,
            message: idbRequired
              ? "IndexedDB non disponibile: verifica tombstone impossibile, migrazione legacy e backup bloccati."
              : "Mirror IndexedDB non disponibile o disabilitato.",
          },
          "unavailable"
        );
      }

      // Letture asincrone su IndexedDB senza trattenere writeLock per non bloccare le API sincrone.
      const mirrorTombstoneRead = await this.idbMirror.get(ALLOWED_OPERATIONAL_IDB_TOMBSTONE_KEY);
      const mirrorDataRead = await this.idbMirror.get(ALLOWED_OPERATIONAL_IDB_KEY);

      // Rilettura post-await & protezione race condition.
      if (
        this.hasConcurrentLocalChange(
          baselineCounter,
          baselinePrimaryRead,
          baselineTombstoneRead,
          baselineGuardRead
        )
      ) {
        this.log("warn", "recovery_aborted_concurrent_mutation");
        this.idbVerifiedAtMutationCounter = null;
        if (this.idbVerificationState === "verified_clean") {
          this.idbVerificationState = this.requiresIndexedDbVerification()
            ? "unverified"
            : "not_applicable";
        }
        return this.finalizeRecoveryResult({
          ok: false,
          applied: false,
          status: "concurrent_mutation_conflict",
          sourceWinner: "local",
          snapshot: this.loadSnapshot(),
          localTombstoneStatus: this.readLocalTombstoneState().status,
          deletionGuardStatus: this.readDeletionGuardState().status,
          mirrorResult: mirrorDataRead,
          concurrentMutationDetected: true,
          message:
            "Mutazione locale concorrente rilevata durante il recovery asincrono; risultato del mirror scartato.",
        });
      }

      const mirrorUnavailable =
        mirrorDataRead.status === "unsupported" || mirrorDataRead.status === "failed";

      const mirrorTombstoneParsed =
        mirrorTombstoneRead.status === "succeeded" && mirrorTombstoneRead.found
          ? this.parseTombstoneRaw(mirrorTombstoneRead.value)
          : mirrorTombstoneRead.status === "rejected"
          ? ({
              state: "corrupted",
              validationErrorCode:
                mirrorTombstoneRead.validationErrorCode ?? "INVALID_TOMBSTONE",
              reason: mirrorTombstoneRead.message,
            } satisfies ParsedTombstoneCandidate)
          : ({ state: "missing" } satisfies ParsedTombstoneCandidate);

      const mirrorTombstoneStatus: MirrorTombstoneStatus =
        mirrorTombstoneRead.status === "unsupported"
          ? "unavailable"
          : mirrorTombstoneRead.status === "failed"
          ? "failed"
          : mirrorTombstoneParsed.state === "corrupted"
          ? "corrupted"
          : mirrorTombstoneParsed.state === "valid"
          ? "valid"
          : "missing";

      // Fail-closed: tombstone o guardia locale corrotti/non leggibili bloccano qualsiasi recupero da mirror o backup
      // senza mai cancellarli né interpretarli come assenti.
      if (localTombstoneState.status === "corrupted") {
        if (this.requiresIndexedDbVerification()) {
          if (mirrorTombstoneStatus === "valid") {
            this.idbVerificationState = "verified_blocked";
            this.idbTombstoneSnapshotForGate = mirrorTombstoneParsed.tombstone ?? null;
          } else if (mirrorTombstoneStatus === "corrupted") {
            this.idbVerificationState = "corrupted";
          } else if (mirrorTombstoneStatus === "failed" || mirrorTombstoneStatus === "unavailable") {
            this.idbVerificationState = "unavailable";
          }
        }
        this.log(
          "warn",
          "recovery_blocked_by_corrupted_local_tombstone",
          localTombstoneState.validationErrorCode ?? "INVALID_TOMBSTONE"
        );
        const assessment = this.computeDeletionProtectionAssessment({
          localTombstoneState,
          deletionGuardState,
          mirrorTombstoneStatus,
        });
        return this.finalizeRecoveryResult(
          {
            ok: false,
            applied: false,
            status: "blocked_by_tombstone",
            recordKind: "deletion_tombstone",
            sourceWinner: "tombstone",
            tombstone: null,
            localTombstoneStatus: "corrupted",
            deletionGuardStatus: deletionGuardState.status,
            protectionLevel: assessment.level,
            durableGuarantee: assessment.durableGuarantee,
            requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
            protectionAssessment: assessment,
            legacyMigrationBlocked: true,
            validationErrorCode: localTombstoneState.validationErrorCode,
            snapshot: createEmptySnapshot(),
            mirrorResult: mirrorDataRead,
            message:
              "Recovery bloccato fail-closed: tombstone operativo locale corrotto o non valido.",
          },
          mirrorTombstoneStatus
        );
      }

      if (localTombstoneState.status === "unavailable") {
        if (this.requiresIndexedDbVerification()) {
          if (mirrorTombstoneStatus === "valid") {
            this.idbVerificationState = "verified_blocked";
            this.idbTombstoneSnapshotForGate = mirrorTombstoneParsed.tombstone ?? null;
          } else if (mirrorTombstoneStatus === "corrupted") {
            this.idbVerificationState = "corrupted";
          } else if (mirrorTombstoneStatus === "failed" || mirrorTombstoneStatus === "unavailable") {
            this.idbVerificationState = "unavailable";
          }
        }
        const assessment = this.computeDeletionProtectionAssessment({
          localTombstoneState,
          deletionGuardState,
          mirrorTombstoneStatus,
        });
        // Se anche il mirror è non disponibile (es. SecurityError su entrambi gli storage) e non esiste backup applicabile,
        // segnala mirror_unavailable preservando comunque protezione fail-closed (nessun recupero da backup).
        if (mirrorUnavailable && !baselineBackupRead.ok) {
          return this.finalizeRecoveryResult(
            {
              ok: false,
              applied: false,
              status: "mirror_unavailable",
              sourceWinner: "none",
              tombstone: null,
              localTombstoneStatus: "unavailable",
              deletionGuardStatus: deletionGuardState.status,
              protectionLevel: assessment.level,
              durableGuarantee: assessment.durableGuarantee,
              requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
              protectionAssessment: assessment,
              legacyMigrationBlocked: true,
              snapshot: createEmptySnapshot(),
              mirrorResult: mirrorDataRead,
              message: mirrorDataRead.message ?? "Storage locale e mirror IndexedDB non accessibili.",
            },
            mirrorTombstoneStatus
          );
        }
        this.log(
          "warn",
          "recovery_blocked_by_unavailable_local_tombstone",
          localTombstoneState.errorCode ?? "STORAGE_UNAVAILABLE"
        );
        return this.finalizeRecoveryResult(
          {
            ok: false,
            applied: false,
            status: "blocked_by_tombstone",
            recordKind: "deletion_tombstone",
            sourceWinner: "tombstone",
            tombstone: null,
            localTombstoneStatus: "unavailable",
            deletionGuardStatus: deletionGuardState.status,
            protectionLevel: assessment.level,
            durableGuarantee: assessment.durableGuarantee,
            requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
            protectionAssessment: assessment,
            legacyMigrationBlocked: true,
            snapshot: createEmptySnapshot(),
            mirrorResult: mirrorDataRead,
            message:
              "Recovery bloccato fail-closed: impossibile leggere il tombstone operativo locale dallo storage.",
          },
          mirrorTombstoneStatus
        );
      }

      if (
        deletionGuardState.status === "corrupted_guard" ||
        deletionGuardState.status === "unavailable_guard"
      ) {
        if (this.requiresIndexedDbVerification()) {
          if (mirrorTombstoneStatus === "valid") {
            this.idbVerificationState = "verified_blocked";
            this.idbTombstoneSnapshotForGate = mirrorTombstoneParsed.tombstone ?? null;
          } else if (mirrorTombstoneStatus === "corrupted") {
            this.idbVerificationState = "corrupted";
          } else if (mirrorTombstoneStatus === "failed" || mirrorTombstoneStatus === "unavailable") {
            this.idbVerificationState = "unavailable";
          }
        }
        this.log(
          "warn",
          "recovery_blocked_by_opaque_deletion_guard",
          deletionGuardState.status
        );
        const assessment = this.computeDeletionProtectionAssessment({
          localTombstoneState,
          deletionGuardState,
          mirrorTombstoneStatus,
        });
        return this.finalizeRecoveryResult(
          {
            ok: false,
            applied: false,
            status: "blocked_by_tombstone",
            recordKind: "deletion_tombstone",
            sourceWinner: "tombstone",
            tombstone: null,
            localTombstoneStatus: localTombstoneState.status,
            deletionGuardStatus: deletionGuardState.status,
            protectionLevel: assessment.level,
            durableGuarantee: assessment.durableGuarantee,
            requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
            protectionAssessment: assessment,
            legacyMigrationBlocked: true,
            validationErrorCode: deletionGuardState.validationErrorCode,
            snapshot: createEmptySnapshot(),
            mirrorResult: mirrorDataRead,
            message:
              deletionGuardState.status === "corrupted_guard"
                ? "Recovery bloccato fail-closed: guardia locale di cancellazione corrotta o non valida."
                : "Recovery bloccato fail-closed: guardia locale di cancellazione non leggibile.",
          },
          mirrorTombstoneStatus
        );
      }

      if (mirrorTombstoneParsed.state === "corrupted") {
        if (this.requiresIndexedDbVerification()) {
          this.idbVerificationState = "corrupted";
          this.idbVerifiedAtMutationCounter = null;
          this.idbTombstoneSnapshotForGate = null;
        }
        this.log(
          "warn",
          "recovery_blocked_by_corrupted_mirror_tombstone",
          mirrorTombstoneParsed.validationErrorCode ?? "INVALID_TOMBSTONE"
        );
        const assessment = this.computeDeletionProtectionAssessment({
          localTombstoneState,
          deletionGuardState,
          mirrorTombstoneStatus: "corrupted",
        });
        return this.finalizeRecoveryResult(
          {
            ok: false,
            applied: false,
            status: "blocked_by_tombstone",
            recordKind: "deletion_tombstone",
            sourceWinner: "tombstone",
            tombstone: null,
            localTombstoneStatus: localTombstoneState.status,
            deletionGuardStatus: deletionGuardState.status,
            protectionLevel: assessment.level,
            durableGuarantee: assessment.durableGuarantee,
            requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
            protectionAssessment: assessment,
            legacyMigrationBlocked: true,
            validationErrorCode: mirrorTombstoneParsed.validationErrorCode,
            snapshot: createEmptySnapshot(),
            mirrorResult: mirrorTombstoneRead,
            message:
              "Recovery bloccato fail-closed: tombstone operativo IndexedDB corrotto o non valido.",
          },
          "corrupted"
        );
      }

      const activeLocalTombstone = selectLatestTombstone(
        localTombstone,
        this.sessionDeletionTombstone
      );
      if (mirrorTombstoneRead.status === "failed" || mirrorTombstoneRead.status === "unsupported") {
        if (this.requiresIndexedDbVerification()) {
          this.idbVerificationState = "unavailable";
          this.idbVerifiedAtMutationCounter = null;
          this.idbTombstoneSnapshotForGate = null;
        }
        const effectiveMirrorErrStatus: MirrorTombstoneStatus =
          mirrorTombstoneRead.status === "unsupported" ? "unavailable" : "failed";

        const localBlockedByTombOrGuard =
          (activeLocalTombstone !== null &&
            (localPrimary.state !== "valid" ||
              localPrimary.source === "migration" ||
              !doesSnapshotSupersedeTombstone(
                localPrimary.revision,
                localPrimary.updatedAtMs,
                activeLocalTombstone,
                true
              ))) ||
          (activeGuard !== null &&
            (localPrimary.state !== "valid" ||
              localPrimary.source === "migration" ||
              !doesSnapshotSupersedeGuard(
                localPrimary.revision,
                localPrimary.updatedAtMs,
                activeGuard
              )));

        const assessment = this.computeDeletionProtectionAssessment({
          localTombstoneState,
          deletionGuardState,
          mirrorTombstoneStatus: effectiveMirrorErrStatus,
        });

        if (localBlockedByTombOrGuard) {
          if (
            localPrimary.state === "valid" &&
            localPrimary.source === "migration" &&
            baselinePrimaryRead.ok
          ) {
            safeAdapterRemoveItem(this.adapter, OPERATIONAL_STORAGE_KEY);
            safeAdapterRemoveItem(this.adapter, OPERATIONAL_BACKUP_KEY);
            this.mutationCounter += 1;
            this.log("warn", "spurious_migration_reverted_by_tombstone");
          }
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: false,
              status: "blocked_by_tombstone",
              recordKind: "deletion_tombstone",
              sourceWinner: "tombstone",
              tombstone: activeLocalTombstone,
              localTombstoneStatus: localTombstoneState.status,
              deletionGuardStatus: deletionGuardState.status,
              protectionLevel: assessment.level,
              durableGuarantee: assessment.durableGuarantee,
              requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
              protectionAssessment: assessment,
              legacyMigrationBlocked: true,
              snapshot: createEmptySnapshot(),
              mirrorResult: mirrorTombstoneRead,
              message: "Recovery bloccato dal tombstone o guardia di cancellazione locale.",
            },
            effectiveMirrorErrStatus
          );
        }

        if (
          localPrimary.state === "valid" &&
          localPrimary.source === "migration" &&
          baselinePrimaryRead.ok
        ) {
          safeAdapterRemoveItem(this.adapter, OPERATIONAL_STORAGE_KEY);
          safeAdapterRemoveItem(this.adapter, OPERATIONAL_BACKUP_KEY);
          this.mutationCounter += 1;
          this.log("warn", "unverified_migration_reverted_mirror_unavailable");
        }

        this.log(
          "warn",
          "recovery_mirror_tombstone_read_failed",
          mirrorTombstoneRead.errorCode ?? "UNKNOWN_ERROR"
        );
        const safeSnapshotOnFailure =
          localPrimary.state === "valid" &&
          localPrimary.source !== "migration" &&
          localPrimary.snapshot
            ? localPrimary.snapshot
            : createEmptySnapshot();

        return this.finalizeRecoveryResult(
          {
            ok: false,
            applied: false,
            status: "mirror_unavailable",
            recordKind: null,
            sourceWinner:
              localPrimary.state === "valid" && localPrimary.source !== "migration"
                ? "local"
                : "none",
            localTombstoneStatus: localTombstoneState.status,
            deletionGuardStatus: deletionGuardState.status,
            protectionLevel: assessment.level,
            durableGuarantee: assessment.durableGuarantee,
            requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
            protectionAssessment: assessment,
            legacyMigrationBlocked: true,
            snapshot: safeSnapshotOnFailure,
            mirrorResult: mirrorTombstoneRead,
            message:
              mirrorTombstoneRead.message ??
              "Impossibile verificare lo stato del tombstone operativo in IndexedDB.",
          },
          effectiveMirrorErrStatus
        );
      }

      const mirrorTombstone =
        mirrorTombstoneParsed.state === "valid" ? mirrorTombstoneParsed.tombstone ?? null : null;

      const mirrorRejectedOrCorrupted =
        mirrorDataRead.status === "rejected" ||
        (mirrorDataRead.status === "succeeded" &&
          mirrorDataRead.found &&
          this.parseCandidateRaw(mirrorDataRead.value, true).state === "corrupted");

      const mirrorData: ParsedSnapshotCandidate =
        mirrorDataRead.status === "succeeded" && mirrorDataRead.found
          ? this.parseCandidateRaw(mirrorDataRead.value, true)
          : ({
              state: mirrorDataRead.status === "rejected" ? "corrupted" : "missing",
              revision: 0,
              updatedAt: "",
              updatedAtMs: Number.NaN,
              validationErrorCode: mirrorDataRead.validationErrorCode,
              reason: mirrorDataRead.message,
            } satisfies ParsedSnapshotCandidate);

      const effectiveTombstone = selectLatestTombstone(
        localTombstone,
        this.sessionDeletionTombstone,
        mirrorTombstone
      );

      // Regola G & C3-C2b-G & C3-C2b-H & C3-C2b-I: gestione tombstone, guardia parziale/persistita e superamento controllato su nuova scrittura utente.
      if (effectiveTombstone || activeGuard) {
        const hasLocalTombstone =
          localTombstone !== null ||
          this.sessionDeletionTombstone !== null ||
          activeGuard !== null;
        const localIsAutoMigrationOnly = localPrimary.source === "migration";
        const localSupersedesTombstone =
          !effectiveTombstone ||
          (localPrimary.state === "valid" &&
            !localIsAutoMigrationOnly &&
            doesSnapshotSupersedeTombstone(
              localPrimary.revision,
              localPrimary.updatedAtMs,
              effectiveTombstone,
              hasLocalTombstone
            ));
        const localSupersedesGuard =
          !activeGuard ||
          (localPrimary.state === "valid" &&
            !localIsAutoMigrationOnly &&
            doesSnapshotSupersedeGuard(
              localPrimary.revision,
              localPrimary.updatedAtMs,
              activeGuard
            ));
        const localSupersedes =
          localPrimary.state === "valid" &&
          !localIsAutoMigrationOnly &&
          localSupersedesTombstone &&
          localSupersedesGuard;

        const mirrorSupersedesTombstone =
          !effectiveTombstone ||
          (mirrorData.state === "valid" &&
            doesSnapshotSupersedeTombstone(
              mirrorData.revision,
              mirrorData.updatedAtMs,
              effectiveTombstone,
              true
            ));
        const mirrorSupersedesGuard =
          !activeGuard ||
          (mirrorData.state === "valid" &&
            doesSnapshotSupersedeGuard(
              mirrorData.revision,
              mirrorData.updatedAtMs,
              activeGuard
            ));
        const mirrorSupersedes =
          mirrorData.state === "valid" &&
          mirrorSupersedesTombstone &&
          mirrorSupersedesGuard;

        if (
          localSupersedes &&
          (!mirrorSupersedes ||
            this.chooseNewerSnapshotCandidate(localPrimary, mirrorData).winner !== "secondary")
        ) {
          if (this.requiresIndexedDbVerification()) {
            this.idbVerificationState = "verified_clean";
            this.idbTombstoneSnapshotForGate = null;
            this.idbVerifiedAtMutationCounter = this.mutationCounter;
          }
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: false,
              status: "kept_local",
              recordKind: "active_snapshot",
              sourceWinner: "local",
              snapshot: localPrimary.snapshot,
              tombstone: effectiveTombstone,
              localTombstoneStatus: localTombstoneState.status,
              deletionGuardStatus: deletionGuardState.status,
              mirrorResult: mirrorDataRead,
              message: "Nuovo snapshot locale riconosciuto come successivo al tombstone.",
            },
            mirrorTombstoneStatus
          );
        }

        if (mirrorSupersedes) {
          const writeRes = this.applyRecoveredSnapshotLocally(mirrorData.snapshot!, "engine");
          if (!writeRes.ok) {
            if (this.requiresIndexedDbVerification()) {
              this.idbVerificationState = mirrorTombstone ? "verified_blocked" : "verified_clean";
              this.idbTombstoneSnapshotForGate = mirrorTombstone;
              this.idbVerifiedAtMutationCounter = this.mutationCounter;
            }
            return this.finalizeRecoveryResult(
              {
                ok: false,
                applied: false,
                status: "storage_write_failed",
                recordKind: "active_snapshot",
                sourceWinner: "mirror",
                snapshot: mirrorData.snapshot,
                tombstone: effectiveTombstone,
                localTombstoneStatus: localTombstoneState.status,
                deletionGuardStatus: deletionGuardState.status,
                mirrorResult: mirrorDataRead,
                localWriteResult: writeRes,
                message: "Impossibile applicare lo snapshot recuperato nello storage locale.",
              },
              mirrorTombstoneStatus
            );
          }
          this.mutationCounter += 1;
          this.lastKnownRevision = Math.max(this.lastKnownRevision, mirrorData.snapshot!.revision);
          if (this.requiresIndexedDbVerification()) {
            this.idbVerificationState = "verified_clean";
            this.idbTombstoneSnapshotForGate = null;
            this.idbVerifiedAtMutationCounter = this.mutationCounter;
          }
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: true,
              status: "recovered_from_mirror",
              recordKind: "active_snapshot",
              sourceWinner: "mirror",
              snapshot: mirrorData.snapshot,
              tombstone: effectiveTombstone,
              localTombstoneStatus: localTombstoneState.status,
              deletionGuardStatus: deletionGuardState.status,
              mirrorResult: mirrorDataRead,
              localWriteResult: writeRes,
              message: "Snapshot successivo al tombstone ripristinato dal mirror IndexedDB.",
            },
            mirrorTombstoneStatus
          );
        }

        // Se prima di recoverFromMirrorAsync era presente una migrazione automatica locale mentre esisteva un tombstone IDB,
        // annulla la migrazione spuria prima di applicare o riparare la protezione.
        if (localPrimary.state === "valid" && localIsAutoMigrationOnly && baselinePrimaryRead.ok) {
          safeAdapterRemoveItem(this.adapter, OPERATIONAL_STORAGE_KEY);
          safeAdapterRemoveItem(this.adapter, OPERATIONAL_BACKUP_KEY);
          this.mutationCounter += 1;
          this.log("warn", "spurious_migration_reverted_by_tombstone");
        }

        // Tombstone o guardia di cancellazione prevalgono: nessuna resurrezione da mirror, backup o legacy.
        if (effectiveTombstone) {
          this.sessionDeletionTombstone = effectiveTombstone;
          if (!localTombstone && baselinePrimaryRead.ok && this.adapter.isAvailable()) {
            const repairWrite = safeAdapterSetItem(
              this.adapter,
              OPERATIONAL_TOMBSTONE_KEY,
              JSON.stringify(effectiveTombstone)
            );
            const repaired = repairWrite.ok && this.verifyLocalTombstonePersisted(effectiveTombstone);
            if (!repaired) {
              this.activateDeletionGuard(effectiveTombstone, "tombstone_persist_failed", false, true);
            }
          }
        }
        if (this.requiresIndexedDbVerification()) {
          this.idbVerificationState = mirrorTombstone ? "verified_blocked" : "verified_clean";
          this.idbTombstoneSnapshotForGate = mirrorTombstone;
          this.idbVerifiedAtMutationCounter = this.mutationCounter;
        }
        const postRepairLocalTombstoneState = this.readLocalTombstoneState();
        const postRepairGuardState = this.readDeletionGuardState();
        const assessment = this.computeDeletionProtectionAssessment({
          localTombstoneState: postRepairLocalTombstoneState,
          deletionGuardState: postRepairGuardState,
          mirrorTombstoneStatus,
        });
        return this.finalizeRecoveryResult(
          {
            ok: true,
            applied: false,
            status: "blocked_by_tombstone",
            recordKind: "deletion_tombstone",
            sourceWinner: "tombstone",
            tombstone: effectiveTombstone,
            localTombstoneStatus: postRepairLocalTombstoneState.status,
            deletionGuardStatus: postRepairGuardState.status,
            protectionLevel: assessment.level,
            durableGuarantee: assessment.durableGuarantee,
            requiresExplicitUserDecision: assessment.requiresExplicitUserDecision,
            protectionAssessment: assessment,
            legacyMigrationBlocked: true,
            snapshot: createEmptySnapshot(),
            mirrorResult: mirrorDataRead,
            message: effectiveTombstone
              ? "Tombstone attivo: ripristino di dati operativi precedenti bloccato."
              : "Guardia di cancellazione attiva: ripristino di dati operativi precedenti bloccato.",
          },
          mirrorTombstoneStatus
        );
      }

      // Mirror indisponibile a runtime (es. SecurityError / BLOCKED_TIMEOUT / AbortError).
      // Fail-closed quando IndexedDB è richiesto: nessun recupero da backup potenzialmente obsoleto né migrazione legacy.
      if (mirrorUnavailable) {
        const idbRequired = this.requiresIndexedDbVerification();
        if (idbRequired) {
          this.idbVerificationState = "unavailable";
          this.idbVerifiedAtMutationCounter = null;
          this.idbTombstoneSnapshotForGate = null;
        }
        if (
          !idbRequired &&
          localPrimary.state === "corrupted" &&
          localBackup.state === "valid" &&
          localBackup.snapshot
        ) {
          const writeRes = this.applyRecoveredSnapshotLocally(localBackup.snapshot, "engine");
          if (!writeRes.ok) {
            return this.finalizeRecoveryResult(
              {
                ok: false,
                applied: false,
                status: "storage_write_failed",
                sourceWinner: "backup",
                snapshot: localBackup.snapshot,
                mirrorResult: mirrorDataRead,
                localWriteResult: writeRes,
                message: "Mirror non disponibile e scrittura del backup locale fallita.",
              },
              mirrorTombstoneStatus
            );
          }
          this.mutationCounter += 1;
          this.lastKnownRevision = Math.max(this.lastKnownRevision, localBackup.snapshot.revision);
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: true,
              status: "recovered_from_backup",
              recordKind: "active_snapshot",
              sourceWinner: "backup",
              snapshot: localBackup.snapshot,
              mirrorResult: mirrorDataRead,
              localWriteResult: writeRes,
              message: "Mirror non disponibile; ripristinato il backup locale valido.",
            },
            mirrorTombstoneStatus
          );
        }

        const safeLocalOnUnavailable =
          localPrimary.state === "valid" &&
          !(idbRequired && localPrimary.source === "migration") &&
          localPrimary.snapshot
            ? localPrimary.snapshot
            : createEmptySnapshot();

        return this.finalizeRecoveryResult(
          {
            ok: false,
            applied: false,
            status: "mirror_unavailable",
            sourceWinner:
              localPrimary.state === "valid" && !(idbRequired && localPrimary.source === "migration")
                ? "local"
                : "none",
            snapshot: safeLocalOnUnavailable,
            localTombstoneStatus: localTombstoneState.status,
            deletionGuardStatus: deletionGuardState.status,
            legacyMigrationBlocked: idbRequired,
            mirrorResult: mirrorDataRead,
            message: mirrorDataRead.message ?? "Mirror IndexedDB non disponibile.",
          },
          idbRequired ? "unavailable" : mirrorTombstoneStatus
        );
      }

      // A questo punto la lettura tombstone IDB ha confermato assenza di tombstone e il mirror non è unavailable.
      if (this.requiresIndexedDbVerification()) {
        this.idbVerificationState = "verified_clean";
        this.idbTombstoneSnapshotForGate = null;
        this.idbVerifiedAtMutationCounter = this.mutationCounter;
      }

      // Regola D: IndexedDB corrotto, non valido o schema futuro (ma tombstone IDB confermato assente).
      if (mirrorRejectedOrCorrupted || mirrorData.state === "corrupted") {
        const validationCode =
          mirrorData.validationErrorCode ?? mirrorDataRead.validationErrorCode ?? "INVALID_ENVELOPE";
        this.log("warn", "recovery_mirror_rejected", `${validationCode}`);

        if (localPrimary.state === "valid" && localPrimary.snapshot) {
          return this.finalizeRecoveryResult(
            {
              ok: false,
              applied: false,
              status: "validation_error",
              recordKind: "active_snapshot",
              sourceWinner: "local",
              snapshot: localPrimary.snapshot,
              mirrorResult: mirrorDataRead,
              validationErrorCode: validationCode,
              message:
                mirrorData.reason ??
                mirrorDataRead.message ??
                "Contenuto IndexedDB rifiutato; conservato lo snapshot locale valido.",
            },
            mirrorTombstoneStatus
          );
        }

        if (localPrimary.state === "corrupted" && localBackup.state === "valid" && localBackup.snapshot) {
          const backupWrite = this.applyRecoveredSnapshotLocally(localBackup.snapshot, "engine");
          if (!backupWrite.ok) {
            return this.finalizeRecoveryResult(
              {
                ok: false,
                applied: false,
                status: "storage_write_failed",
                sourceWinner: "backup",
                snapshot: localBackup.snapshot,
                mirrorResult: mirrorDataRead,
                localWriteResult: backupWrite,
                validationErrorCode: validationCode,
                message: "Mirror corrotto e scrittura del backup locale fallita.",
              },
              mirrorTombstoneStatus
            );
          }
          this.mutationCounter += 1;
          this.lastKnownRevision = Math.max(this.lastKnownRevision, localBackup.snapshot.revision);
          if (this.requiresIndexedDbVerification()) {
            this.idbVerifiedAtMutationCounter = this.mutationCounter;
          }
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: true,
              status: "recovered_from_backup",
              recordKind: "active_snapshot",
              sourceWinner: "backup",
              snapshot: localBackup.snapshot,
              mirrorResult: mirrorDataRead,
              localWriteResult: backupWrite,
              validationErrorCode: validationCode,
              message: "Mirror non valido; ripristinato il backup locale integro.",
            },
            mirrorTombstoneStatus
          );
        }

        // Regola F: entrambe le copie corrotte -> stato sicuro vuoto e errore strutturato.
        return this.finalizeRecoveryResult(
          {
            ok: false,
            applied: false,
            status: "validation_error",
            recordKind: null,
            sourceWinner: "none",
            snapshot: createEmptySnapshot(),
            mirrorResult: mirrorDataRead,
            validationErrorCode: validationCode,
            message:
              mirrorData.reason ??
              mirrorDataRead.message ??
              "Contenuto mirror e locale non validi o corrotti.",
          },
          mirrorTombstoneStatus
        );
      }

      // Regola C: LocalStorage primario corrotto -> confronto backup vs mirror.
      if (localPrimary.state === "corrupted") {
        const decision = this.chooseNewerSnapshotCandidate(localBackup, mirrorData);
        if (localBackup.state === "valid" && mirrorData.state !== "valid") {
          const writeRes = this.applyRecoveredSnapshotLocally(localBackup.snapshot!, "engine");
          if (!writeRes.ok) {
            return this.finalizeRecoveryResult(
              {
                ok: false,
                applied: false,
                status: "storage_write_failed",
                sourceWinner: "backup",
                snapshot: localBackup.snapshot,
                mirrorResult: mirrorDataRead,
                localWriteResult: writeRes,
                message: "Impossibile scrivere il backup recuperato nello storage locale.",
              },
              mirrorTombstoneStatus
            );
          }
          this.mutationCounter += 1;
          this.lastKnownRevision = Math.max(this.lastKnownRevision, localBackup.snapshot!.revision);
          if (this.requiresIndexedDbVerification()) {
            this.idbVerifiedAtMutationCounter = this.mutationCounter;
          }
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: true,
              status: "recovered_from_backup",
              recordKind: "active_snapshot",
              sourceWinner: "backup",
              snapshot: localBackup.snapshot,
              mirrorResult: mirrorDataRead,
              localWriteResult: writeRes,
              message: "Storage primario corrotto; ripristinato dal backup locale.",
            },
            mirrorTombstoneStatus
          );
        }

        if (mirrorData.state === "valid" && (localBackup.state !== "valid" || decision.winner === "secondary")) {
          const writeRes = this.applyRecoveredSnapshotLocally(mirrorData.snapshot!, "engine");
          if (!writeRes.ok) {
            return this.finalizeRecoveryResult(
              {
                ok: false,
                applied: false,
                status: "storage_write_failed",
                sourceWinner: "mirror",
                snapshot: mirrorData.snapshot,
                mirrorResult: mirrorDataRead,
                localWriteResult: writeRes,
                message: "Impossibile applicare il ripristino da IndexedDB nello storage locale.",
              },
              mirrorTombstoneStatus
            );
          }
          this.mutationCounter += 1;
          this.lastKnownRevision = Math.max(this.lastKnownRevision, mirrorData.snapshot!.revision);
          if (this.requiresIndexedDbVerification()) {
            this.idbVerifiedAtMutationCounter = this.mutationCounter;
          }
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: true,
              status: "recovered_from_mirror",
              recordKind: "active_snapshot",
              sourceWinner: "mirror",
              snapshot: mirrorData.snapshot,
              mirrorResult: mirrorDataRead,
              localWriteResult: writeRes,
              message: "Storage primario corrotto; ripristinato da IndexedDB.",
            },
            mirrorTombstoneStatus
          );
        }

        if (localBackup.state === "valid") {
          const writeRes = this.applyRecoveredSnapshotLocally(localBackup.snapshot!, "engine");
          if (!writeRes.ok) {
            return this.finalizeRecoveryResult(
              {
                ok: false,
                applied: false,
                status: "storage_write_failed",
                sourceWinner: "backup",
                snapshot: localBackup.snapshot,
                mirrorResult: mirrorDataRead,
                localWriteResult: writeRes,
                message: "Impossibile scrivere il backup locale nello storage primario.",
              },
              mirrorTombstoneStatus
            );
          }
          this.mutationCounter += 1;
          this.lastKnownRevision = Math.max(this.lastKnownRevision, localBackup.snapshot!.revision);
          if (this.requiresIndexedDbVerification()) {
            this.idbVerifiedAtMutationCounter = this.mutationCounter;
          }
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: true,
              status: "recovered_from_backup",
              recordKind: "active_snapshot",
              sourceWinner: "backup",
              snapshot: localBackup.snapshot,
              mirrorResult: mirrorDataRead,
              localWriteResult: writeRes,
              message: "Storage primario corrotto; ripristinato dal backup locale più recente.",
            },
            mirrorTombstoneStatus
          );
        }

        return this.finalizeRecoveryResult(
          {
            ok: false,
            applied: false,
            status: "validation_error",
            recordKind: null,
            sourceWinner: "none",
            snapshot: createEmptySnapshot(),
            mirrorResult: mirrorDataRead,
            validationErrorCode: localPrimary.validationErrorCode ?? "INVALID_ENVELOPE",
            message: "Storage primario corrotto e nessuna copia di backup o mirror valida.",
          },
          mirrorTombstoneStatus
        );
      }

      // Regola B & E: LocalStorage primario assente.
      if (localPrimary.state === "missing") {
        if (mirrorData.state === "valid" && mirrorData.snapshot) {
          const chosen =
            localBackup.state === "valid"
              ? this.chooseNewerSnapshotCandidate(localBackup, mirrorData)
              : { winner: "secondary" as const, candidate: mirrorData };

          const targetSnap = chosen.candidate.snapshot!;
          const writeRes = this.applyRecoveredSnapshotLocally(targetSnap, "engine");
          if (!writeRes.ok) {
            return this.finalizeRecoveryResult(
              {
                ok: false,
                applied: false,
                status: "storage_write_failed",
                recordKind: "active_snapshot",
                sourceWinner: chosen.winner === "primary" ? "backup" : "mirror",
                snapshot: targetSnap,
                mirrorResult: mirrorDataRead,
                localWriteResult: writeRes,
                message: "Impossibile scrivere i dati recuperati nello storage locale.",
              },
              mirrorTombstoneStatus
            );
          }
          this.mutationCounter += 1;
          this.lastKnownRevision = Math.max(this.lastKnownRevision, targetSnap.revision);
          if (this.requiresIndexedDbVerification()) {
            this.idbVerifiedAtMutationCounter = this.mutationCounter;
          }
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: true,
              status: chosen.winner === "primary" ? "recovered_from_backup" : "recovered_from_mirror",
              recordKind: "active_snapshot",
              sourceWinner: chosen.winner === "primary" ? "backup" : "mirror",
              snapshot: targetSnap,
              mirrorResult: mirrorDataRead,
              localWriteResult: writeRes,
              message:
                chosen.winner === "primary"
                  ? "Dati operativi ripristinati dal backup locale."
                  : "Dati operativi recuperati dal mirror IndexedDB.",
            },
            mirrorTombstoneStatus
          );
        }

        if (localBackup.state === "valid" && localBackup.snapshot) {
          const writeRes = this.applyRecoveredSnapshotLocally(localBackup.snapshot, "engine");
          if (!writeRes.ok) {
            return this.finalizeRecoveryResult(
              {
                ok: false,
                applied: false,
                status: "storage_write_failed",
                sourceWinner: "backup",
                snapshot: localBackup.snapshot,
                mirrorResult: mirrorDataRead,
                localWriteResult: writeRes,
                message: "Impossibile ripristinare il backup nello storage locale.",
              },
              mirrorTombstoneStatus
            );
          }
          this.mutationCounter += 1;
          this.lastKnownRevision = Math.max(this.lastKnownRevision, localBackup.snapshot.revision);
          if (this.requiresIndexedDbVerification()) {
            this.idbVerifiedAtMutationCounter = this.mutationCounter;
          }
          return this.finalizeRecoveryResult(
            {
              ok: true,
              applied: true,
              status: "recovered_from_backup",
              recordKind: "active_snapshot",
              sourceWinner: "backup",
              snapshot: localBackup.snapshot,
              mirrorResult: mirrorDataRead,
              localWriteResult: writeRes,
              message: "Dati operativi ripristinati dal backup locale.",
            },
            mirrorTombstoneStatus
          );
        }

        // Regola E: entrambe le copie assenti.
        return this.finalizeRecoveryResult(
          {
            ok: true,
            applied: false,
            status: "no_action_needed",
            recordKind: null,
            sourceWinner: "none",
            snapshot: createEmptySnapshot(),
            mirrorResult: mirrorDataRead,
            message: "Nessun dato operativo presente in locale o in IndexedDB.",
          },
          mirrorTombstoneStatus
        );
      }

      // Regola A: LocalStorage primario valido.
      if (mirrorData.state !== "valid" || !mirrorData.snapshot) {
        return this.finalizeRecoveryResult(
          {
            ok: true,
            applied: false,
            status: "kept_local",
            recordKind: "active_snapshot",
            sourceWinner: "local",
            snapshot: localPrimary.snapshot,
            mirrorResult: mirrorDataRead,
            message: "Snapshot locale valido mantenuto; mirror IndexedDB assente.",
          },
          mirrorTombstoneStatus
        );
      }

      const reconciliation = this.chooseNewerSnapshotCandidate(localPrimary, mirrorData);
      if (reconciliation.winner === "equal") {
        return this.finalizeRecoveryResult(
          {
            ok: true,
            applied: false,
            status: "already_in_sync",
            recordKind: "active_snapshot",
            sourceWinner: "local",
            snapshot: localPrimary.snapshot,
            mirrorResult: mirrorDataRead,
            message: "Snapshot locale e mirror IndexedDB già allineati.",
          },
          mirrorTombstoneStatus
        );
      }

      if (reconciliation.winner === "primary") {
        return this.finalizeRecoveryResult(
          {
            ok: true,
            applied: false,
            status: "kept_local",
            recordKind: "active_snapshot",
            sourceWinner: "local",
            snapshot: localPrimary.snapshot,
            mirrorResult: mirrorDataRead,
            message: "Mantenuto lo snapshot locale più recente.",
          },
          mirrorTombstoneStatus
        );
      }

      // Mirror più recente e coerente -> applica in locale.
      const writeRes = this.applyRecoveredSnapshotLocally(mirrorData.snapshot, "engine");
      if (!writeRes.ok) {
        return this.finalizeRecoveryResult(
          {
            ok: false,
            applied: false,
            status: "storage_write_failed",
            recordKind: "active_snapshot",
            sourceWinner: "mirror",
            snapshot: mirrorData.snapshot,
            mirrorResult: mirrorDataRead,
            localWriteResult: writeRes,
            message: "Impossibile aggiornare lo storage locale con lo snapshot più recente del mirror.",
          },
          mirrorTombstoneStatus
        );
      }
      this.mutationCounter += 1;
      this.lastKnownRevision = Math.max(this.lastKnownRevision, mirrorData.snapshot.revision);
      if (this.requiresIndexedDbVerification()) {
        this.idbVerifiedAtMutationCounter = this.mutationCounter;
      }
      return this.finalizeRecoveryResult(
        {
          ok: true,
          applied: true,
          status: "recovered_from_mirror",
          recordKind: "active_snapshot",
          sourceWinner: "mirror",
          snapshot: mirrorData.snapshot,
          mirrorResult: mirrorDataRead,
          localWriteResult: writeRes,
          message: "Storage locale aggiornato dallo snapshot più recente in IndexedDB.",
        },
        mirrorTombstoneStatus
      );
    } catch (unexpected) {
      this.log("error", "recovery_unexpected_error");
      const idbRequired = this.requiresIndexedDbVerification();
      if (idbRequired) {
        this.idbVerificationState = "unavailable";
        this.idbVerifiedAtMutationCounter = null;
        this.idbTombstoneSnapshotForGate = null;
      }
      return this.finalizeRecoveryResult(
        {
          ok: false,
          applied: false,
          status: "validation_error",
          recordKind: null,
          sourceWinner: "none",
          snapshot: createEmptySnapshot(),
          legacyMigrationBlocked: idbRequired,
          message:
            unexpected instanceof Error
              ? unexpected.message
              : "Errore imprevisto durante il recovery asincrono.",
        },
        idbRequired ? "failed" : undefined
      );
    }
  }
}

export const OPERATIONAL_EXPORT_TYPE = "aura_operational_data" as const;
export const OPERATIONAL_DIGEST_ALGORITHM = "SHA-256" as const;

export type OperationalDigestStatus =
  | "verified"
  | "missing_legacy"
  | "unavailable"
  | "mismatch"
  | "invalid_format";

export interface OperationalExportEnvelope {
  exportType: typeof OPERATIONAL_EXPORT_TYPE;
  schemaVersion: number;
  exportedAt: string;
  integrityAlgorithm?: typeof OPERATIONAL_DIGEST_ALGORITHM;
  integrityDigest?: string;
  data: OperationalDataSnapshot;
}

export interface OperationalExportResult {
  ok: boolean;
  json?: string;
  counts: {
    plans: number;
    missions: number;
    growthGoals: number;
  };
  schemaVersion: number;
  exportedAt?: string;
  integrityAlgorithm?: typeof OPERATIONAL_DIGEST_ALGORITHM;
  integrityDigest?: string;
  digestStatus: "computed" | "unavailable";
  warning?: string;
  error?: string;
}

export interface OperationalImportPreview extends ImportPreview {
  digestStatus?: OperationalDigestStatus;
  digestAlgorithm?: typeof OPERATIONAL_DIGEST_ALGORITHM;
  hasIntegrityDigest?: boolean;
  warnings?: string[];
  exportSourceValidated?: boolean;
}

const SHA256_HEX_REGEX = /^[0-9a-f]{64}$/;

const ALLOWED_EXPORT_TOP_KEYS = new Set([
  "exportType",
  "schemaVersion",
  "exportedAt",
  "integrityAlgorithm",
  "integrityDigest",
  "data",
]);

const FORBIDDEN_TOP_KEYS = new Set([
  "longTermMemory",
  "shortTermMemory",
  "checkIns",
  "emotionalTrends",
  "consent",
  "consentEnabled",
  "tombstone",
  "guard",
  "authorization",
  "proposal",
  "proposalDigest",
  "singleUseNonce",
  "nonce",
  "apiKey",
  "credentials",
  "secret",
  "token",
  "password",
]);

const ALLOWED_SNAPSHOT_KEYS = new Set([
  "schemaVersion",
  "updatedAt",
  "revision",
  "legacyMigrationCompleted",
  "plans",
  "missions",
  "growthGoals",
  "preferences",
]);

const ALLOWED_PREFERENCE_KEYS = new Set([
  "voiceModeEnabled",
  "autoSpeakResponses",
  "defaultPlanHorizon",
]);

const ALLOWED_GOAL_KEYS = new Set([
  "id",
  "title",
  "description",
  "status",
  "steps",
  "createdAt",
  "updatedAt",
  "completedAt",
  "history",
]);

const ALLOWED_GOAL_STEP_KEYS = new Set(["id", "title", "done"]);
const ALLOWED_GOAL_HISTORY_KEYS = new Set(["id", "date", "type", "summary"]);
const ALLOWED_GOAL_STATUSES = new Set(["attivo", "in_pausa", "completato"]);
const ALLOWED_GOAL_HISTORY_TYPES = new Set([
  "created",
  "edited",
  "paused",
  "resumed",
  "completed",
  "step_added",
  "step_completed",
]);

const ALLOWED_MISSION_KEYS = new Set([
  "id",
  "title",
  "description",
  "category",
  "estimatedMinutes",
  "durationLabel",
  "effortLevel",
  "goal",
  "instructions",
  "createdAt",
  "updatedAt",
  "status",
  "source",
  "adaptationNote",
]);
const ALLOWED_MISSION_STATUSES = new Set([
  "proposta",
  "accettata",
  "completata",
  "rifiutata",
  "annullata",
]);
const ALLOWED_MISSION_EFFORTS = new Set(["basso", "medio", "alto"]);
const ALLOWED_MISSION_SOURCES = new Set(["local-adaptive", "gemini-json", "manual"]);

const ALLOWED_PLAN_KEYS = new Set([
  "id",
  "title",
  "declaredGoal",
  "desiredOutcome",
  "horizon",
  "status",
  "createdAt",
  "updatedAt",
  "targetDate",
  "constraints",
  "dailyMinutesLimit",
  "uncertainties",
  "tasks",
  "revisions",
  "reasoningSummary",
  "progressPercent",
  "source",
  "sessionOnly",
]);
const ALLOWED_PLAN_HORIZONS = new Set(["daily", "weekly", "monthly"]);
const ALLOWED_PLAN_STATUSES = new Set(["active", "paused", "completed", "archived"]);
const ALLOWED_PLAN_SOURCES = new Set(["local", "gemini"]);

const ALLOWED_TASK_KEYS = new Set([
  "id",
  "title",
  "description",
  "priority",
  "status",
  "dueDate",
  "estimatedMinutes",
  "uncertaintyNote",
  "dependencies",
  "resources",
  "subtasks",
  "alternatives",
  "horizonBucket",
  "completedAt",
]);
const ALLOWED_TASK_PRIORITIES = new Set(["alta", "media", "bassa"]);
const ALLOWED_TASK_STATUSES = new Set([
  "pending",
  "in_progress",
  "completed",
  "paused",
  "cancelled",
  "overdue",
]);
const ALLOWED_HORIZON_BUCKETS = new Set(["oggi", "settimana", "mese"]);
const ALLOWED_SUBTASK_KEYS = new Set(["id", "title", "completed"]);
const ALLOWED_PLAN_REVISION_KEYS = new Set([
  "id",
  "timestamp",
  "reason",
  "explanation",
  "changesSummary",
]);

function hasOnlyAllowedKeys(obj: Record<string, unknown>, allowed: Set<string>): string | null {
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) {
      return key;
    }
  }
  return null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || value.trim().length === 0) return false;
  return Number.isFinite(Date.parse(value));
}

function canonicalizeForOperationalDigest(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeForOperationalDigest(item));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const prop = record[key];
      if (prop !== undefined) {
        sorted[key] = canonicalizeForOperationalDigest(prop);
      }
    }
    return sorted;
  }
  return value;
}

async function computeOperationalSha256Hex(
  data: OperationalDataSnapshot
): Promise<{ ok: true; digest: string } | { ok: false; reason: string }> {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle || typeof subtle.digest !== "function" || typeof TextEncoder === "undefined") {
    return {
      ok: false,
      reason: "Web Crypto SHA-256 non disponibile in questo ambiente.",
    };
  }
  try {
    const canonicalJson = JSON.stringify(canonicalizeForOperationalDigest(data));
    const encoded = new TextEncoder().encode(canonicalJson);
    const hashBuffer = await subtle.digest(OPERATIONAL_DIGEST_ALGORITHM, encoded);
    const bytes = new Uint8Array(hashBuffer);
    let hex = "";
    for (let i = 0; i < bytes.length; i += 1) {
      hex += bytes[i].toString(16).padStart(2, "0");
    }
    if (!SHA256_HEX_REGEX.test(hex)) {
      return {
        ok: false,
        reason: "Risultato digest SHA-256 non conforme.",
      };
    }
    return { ok: true, digest: hex };
  } catch {
    return {
      ok: false,
      reason: "Errore durante il calcolo del digest SHA-256.",
    };
  }
}

function isBootGateBlockingBackupOrRestore(repo: DataRepository): {
  blocked: boolean;
  reason?: string;
} {
  const storage = repo.getStorageStatus();
  if (!storage.available) {
    return {
      blocked: true,
      reason: "Archivio locale non disponibile o non verificabile.",
    };
  }
  const gate = repo.getBootProtectionGateReport();
  if (
    gate.status === "protection_unknown" ||
    gate.status === "protection_unavailable" ||
    gate.status === "protection_corrupted" ||
    gate.status === "blocked_by_tombstone" ||
    gate.status === "blocked_by_guard"
  ) {
    return {
      blocked: true,
      reason:
        gate.reason ||
        `Operazione bloccata dallo stato di protezione (${gate.status}).`,
    };
  }
  return { blocked: false };
}

function validateStrictPreferences(raw: unknown): { ok: true; value: OperationalPreferences } | { ok: false; error: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, error: "Sezione 'preferences' non valida: atteso un oggetto." };
  }
  const badKey = hasOnlyAllowedKeys(raw, ALLOWED_PREFERENCE_KEYS);
  if (badKey !== null) {
    return { ok: false, error: `Proprietà non autorizzata in 'preferences': "${badKey}".` };
  }
  if (raw.voiceModeEnabled !== undefined && typeof raw.voiceModeEnabled !== "boolean") {
    return { ok: false, error: "Campo 'preferences.voiceModeEnabled' non valido (atteso booleano)." };
  }
  if (raw.autoSpeakResponses !== undefined && typeof raw.autoSpeakResponses !== "boolean") {
    return { ok: false, error: "Campo 'preferences.autoSpeakResponses' non valido (atteso booleano)." };
  }
  if (
    raw.defaultPlanHorizon !== undefined &&
    (typeof raw.defaultPlanHorizon !== "string" || !ALLOWED_PLAN_HORIZONS.has(raw.defaultPlanHorizon))
  ) {
    return {
      ok: false,
      error: "Campo 'preferences.defaultPlanHorizon' non valido (atteso daily, weekly o monthly).",
    };
  }
  return { ok: true, value: structuredClone(raw) as OperationalPreferences };
}

function validateStrictGoal(raw: unknown, index: number): string | null {
  if (!isPlainRecord(raw)) return `Obiettivo #${index + 1} non valido.`;
  const extra = hasOnlyAllowedKeys(raw, ALLOWED_GOAL_KEYS);
  if (extra !== null) return `Proprietà sconosciuta "${extra}" nell'obiettivo #${index + 1}.`;
  if (!isNonEmptyString(raw.id)) return `ID mancante o non valido nell'obiettivo #${index + 1}.`;
  if (!isNonEmptyString(raw.title)) return `Titolo mancante o non valido nell'obiettivo #${index + 1}.`;
  if (raw.description !== undefined && typeof raw.description !== "string") {
    return `Descrizione non valida nell'obiettivo #${index + 1}.`;
  }
  if (typeof raw.status !== "string" || !ALLOWED_GOAL_STATUSES.has(raw.status)) {
    return `Stato non valido nell'obiettivo #${index + 1}.`;
  }
  if (!isValidIsoTimestamp(raw.createdAt) || !isValidIsoTimestamp(raw.updatedAt)) {
    return `Date non valide nell'obiettivo #${index + 1}.`;
  }
  if (raw.completedAt !== undefined && !isValidIsoTimestamp(raw.completedAt)) {
    return `Data completedAt non valida nell'obiettivo #${index + 1}.`;
  }
  if (!Array.isArray(raw.steps)) return `Elenco 'steps' mancante nell'obiettivo #${index + 1}.`;
  for (let i = 0; i < raw.steps.length; i += 1) {
    const step = raw.steps[i];
    if (!isPlainRecord(step)) return `Passaggio #${i + 1} non valido nell'obiettivo #${index + 1}.`;
    const stepExtra = hasOnlyAllowedKeys(step, ALLOWED_GOAL_STEP_KEYS);
    if (stepExtra !== null) {
      return `Proprietà sconosciuta "${stepExtra}" nel passaggio #${i + 1} dell'obiettivo #${index + 1}.`;
    }
    if (!isNonEmptyString(step.id) || typeof step.title !== "string" || typeof step.done !== "boolean") {
      return `Struttura passaggio #${i + 1} non valida nell'obiettivo #${index + 1}.`;
    }
  }
  if (!Array.isArray(raw.history)) return `Cronologia 'history' mancante nell'obiettivo #${index + 1}.`;
  for (let i = 0; i < raw.history.length; i += 1) {
    const ev = raw.history[i];
    if (!isPlainRecord(ev)) return `Evento cronologia #${i + 1} non valido nell'obiettivo #${index + 1}.`;
    const evExtra = hasOnlyAllowedKeys(ev, ALLOWED_GOAL_HISTORY_KEYS);
    if (evExtra !== null) {
      return `Proprietà sconosciuta "${evExtra}" nella cronologia dell'obiettivo #${index + 1}.`;
    }
    if (
      !isNonEmptyString(ev.id) ||
      !isValidIsoTimestamp(ev.date) ||
      typeof ev.type !== "string" ||
      !ALLOWED_GOAL_HISTORY_TYPES.has(ev.type) ||
      typeof ev.summary !== "string"
    ) {
      return `Evento cronologia #${i + 1} non valido nell'obiettivo #${index + 1}.`;
    }
  }
  return null;
}

function validateStrictMission(raw: unknown, index: number): string | null {
  if (!isPlainRecord(raw)) return `Missione #${index + 1} non valida.`;
  const extra = hasOnlyAllowedKeys(raw, ALLOWED_MISSION_KEYS);
  if (extra !== null) return `Proprietà sconosciuta "${extra}" nella missione #${index + 1}.`;
  if (!isNonEmptyString(raw.id)) return `ID mancante o non valido nella missione #${index + 1}.`;
  if (typeof raw.title !== "string" || typeof raw.description !== "string") {
    return `Titolo o descrizione non validi nella missione #${index + 1}.`;
  }
  if (typeof raw.category !== "string" || typeof raw.durationLabel !== "string" || typeof raw.goal !== "string") {
    return `Campi descrittivi non validi nella missione #${index + 1}.`;
  }
  if (typeof raw.estimatedMinutes !== "number" || !Number.isFinite(raw.estimatedMinutes) || raw.estimatedMinutes < 0) {
    return `Durata stimata non valida nella missione #${index + 1}.`;
  }
  if (typeof raw.effortLevel !== "string" || !ALLOWED_MISSION_EFFORTS.has(raw.effortLevel)) {
    return `Livello di sforzo non valido nella missione #${index + 1}.`;
  }
  if (!isStringArray(raw.instructions)) {
    return `Istruzioni non valide nella missione #${index + 1}.`;
  }
  if (!isValidIsoTimestamp(raw.createdAt)) {
    return `Data createdAt non valida nella missione #${index + 1}.`;
  }
  if (raw.updatedAt !== undefined && !isValidIsoTimestamp(raw.updatedAt)) {
    return `Data updatedAt non valida nella missione #${index + 1}.`;
  }
  if (typeof raw.status !== "string" || !ALLOWED_MISSION_STATUSES.has(raw.status)) {
    return `Stato non valido nella missione #${index + 1}.`;
  }
  if (typeof raw.source !== "string" || !ALLOWED_MISSION_SOURCES.has(raw.source)) {
    return `Origine non valida nella missione #${index + 1}.`;
  }
  if (raw.adaptationNote !== undefined && typeof raw.adaptationNote !== "string") {
    return `Nota di adattamento non valida nella missione #${index + 1}.`;
  }
  return null;
}

function validateStrictPlan(raw: unknown, index: number): string | null {
  if (!isPlainRecord(raw)) return `Piano #${index + 1} non valido.`;
  const extra = hasOnlyAllowedKeys(raw, ALLOWED_PLAN_KEYS);
  if (extra !== null) return `Proprietà sconosciuta "${extra}" nel piano #${index + 1}.`;
  if (!isNonEmptyString(raw.id)) return `ID mancante o non valido nel piano #${index + 1}.`;
  if (
    typeof raw.title !== "string" ||
    typeof raw.declaredGoal !== "string" ||
    typeof raw.desiredOutcome !== "string" ||
    typeof raw.targetDate !== "string" ||
    typeof raw.reasoningSummary !== "string"
  ) {
    return `Campi testuali non validi nel piano #${index + 1}.`;
  }
  if (typeof raw.horizon !== "string" || !ALLOWED_PLAN_HORIZONS.has(raw.horizon)) {
    return `Orizzonte temporale non valido nel piano #${index + 1}.`;
  }
  if (typeof raw.status !== "string" || !ALLOWED_PLAN_STATUSES.has(raw.status)) {
    return `Stato non valido nel piano #${index + 1}.`;
  }
  if (!isValidIsoTimestamp(raw.createdAt) || !isValidIsoTimestamp(raw.updatedAt)) {
    return `Date non valide nel piano #${index + 1}.`;
  }
  if (!isStringArray(raw.constraints) || !isStringArray(raw.uncertainties)) {
    return `Vincoli o incertezze non validi nel piano #${index + 1}.`;
  }
  if (
    typeof raw.dailyMinutesLimit !== "number" ||
    !Number.isFinite(raw.dailyMinutesLimit) ||
    raw.dailyMinutesLimit < 0
  ) {
    return `Limite minuti giornaliero non valido nel piano #${index + 1}.`;
  }
  if (
    typeof raw.progressPercent !== "number" ||
    !Number.isFinite(raw.progressPercent) ||
    raw.progressPercent < 0 ||
    raw.progressPercent > 100
  ) {
    return `Percentuale di avanzamento non valida nel piano #${index + 1}.`;
  }
  if (typeof raw.source !== "string" || !ALLOWED_PLAN_SOURCES.has(raw.source)) {
    return `Origine non valida nel piano #${index + 1}.`;
  }
  if (typeof raw.sessionOnly !== "boolean") {
    return `Flag sessionOnly non valido nel piano #${index + 1}.`;
  }
  if (!Array.isArray(raw.tasks)) return `Elenco 'tasks' mancante nel piano #${index + 1}.`;
  for (let i = 0; i < raw.tasks.length; i += 1) {
    const task = raw.tasks[i];
    if (!isPlainRecord(task)) return `Attività #${i + 1} non valida nel piano #${index + 1}.`;
    const taskExtra = hasOnlyAllowedKeys(task, ALLOWED_TASK_KEYS);
    if (taskExtra !== null) {
      return `Proprietà sconosciuta "${taskExtra}" nell'attività #${i + 1} del piano #${index + 1}.`;
    }
    if (
      !isNonEmptyString(task.id) ||
      typeof task.title !== "string" ||
      typeof task.description !== "string" ||
      typeof task.dueDate !== "string" ||
      typeof task.uncertaintyNote !== "string" ||
      typeof task.estimatedMinutes !== "number" ||
      !Number.isFinite(task.estimatedMinutes) ||
      task.estimatedMinutes < 0 ||
      typeof task.priority !== "string" ||
      !ALLOWED_TASK_PRIORITIES.has(task.priority) ||
      typeof task.status !== "string" ||
      !ALLOWED_TASK_STATUSES.has(task.status) ||
      typeof task.horizonBucket !== "string" ||
      !ALLOWED_HORIZON_BUCKETS.has(task.horizonBucket) ||
      !isStringArray(task.dependencies) ||
      !isStringArray(task.resources) ||
      !isStringArray(task.alternatives) ||
      !Array.isArray(task.subtasks)
    ) {
      return `Struttura attività #${i + 1} non valida nel piano #${index + 1}.`;
    }
    if (task.completedAt !== undefined && !isValidIsoTimestamp(task.completedAt)) {
      return `Data completedAt non valida nell'attività #${i + 1} del piano #${index + 1}.`;
    }
    for (let j = 0; j < task.subtasks.length; j += 1) {
      const sub = task.subtasks[j];
      if (!isPlainRecord(sub)) return `Sotto-attività #${j + 1} non valida nel piano #${index + 1}.`;
      const subExtra = hasOnlyAllowedKeys(sub, ALLOWED_SUBTASK_KEYS);
      if (subExtra !== null) {
        return `Proprietà sconosciuta "${subExtra}" nella sotto-attività #${j + 1} del piano #${index + 1}.`;
      }
      if (!isNonEmptyString(sub.id) || typeof sub.title !== "string" || typeof sub.completed !== "boolean") {
        return `Struttura sotto-attività #${j + 1} non valida nel piano #${index + 1}.`;
      }
    }
  }
  if (!Array.isArray(raw.revisions)) return `Elenco 'revisions' mancante nel piano #${index + 1}.`;
  for (let i = 0; i < raw.revisions.length; i += 1) {
    const rev = raw.revisions[i];
    if (!isPlainRecord(rev)) return `Revisione #${i + 1} non valida nel piano #${index + 1}.`;
    const revExtra = hasOnlyAllowedKeys(rev, ALLOWED_PLAN_REVISION_KEYS);
    if (revExtra !== null) {
      return `Proprietà sconosciuta "${revExtra}" nella revisione #${i + 1} del piano #${index + 1}.`;
    }
    if (
      !isNonEmptyString(rev.id) ||
      !isValidIsoTimestamp(rev.timestamp) ||
      typeof rev.reason !== "string" ||
      typeof rev.explanation !== "string" ||
      !isStringArray(rev.changesSummary)
    ) {
      return `Struttura revisione #${i + 1} non valida nel piano #${index + 1}.`;
    }
  }
  return null;
}

function hasDuplicateIds(items: ReadonlyArray<{ id: string }>): string | null {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) return item.id;
    seen.add(item.id);
  }
  return null;
}

function parseStrictOperationalBackupEnvelope(rawJson: string):
  | {
      ok: true;
      snapshot: OperationalDataSnapshot;
      schemaVersion: number;
      integrityAlgorithm?: typeof OPERATIONAL_DIGEST_ALGORITHM;
      integrityDigest?: string;
    }
  | {
      ok: false;
      error: string;
      digestStatus?: OperationalDigestStatus;
      schemaVersion?: number;
    } {
  if (typeof rawJson !== "string" || rawJson.trim().length === 0) {
    return { ok: false, error: "Il contenuto JSON da importare è vuoto." };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { ok: false, error: "JSON non valido, malformato o troncato." };
  }

  if (!isPlainRecord(parsed)) {
    return { ok: false, error: "Il file JSON non contiene un oggetto valido." };
  }

  // Rifiuto esplicito di esportazioni AI Memory o altri domini
  if (
    parsed.version === "aura-memory-v1" ||
    parsed.exportType === "aura_ai_personal_memory"
  ) {
    return {
      ok: false,
      error:
        "File rifiutato: questo JSON appartiene alla memoria personale AI e non ai dati operativi.",
    };
  }
  for (const forbidden of FORBIDDEN_TOP_KEYS) {
    if (forbidden in parsed) {
      return {
        ok: false,
        error: `File rifiutato: rilevata proprietà non ammessa "${forbidden}".`,
      };
    }
  }

  if (parsed.exportType !== OPERATIONAL_EXPORT_TYPE) {
    return {
      ok: false,
      error: `Formato non valido: atteso exportType "${OPERATIONAL_EXPORT_TYPE}".`,
    };
  }

  const extraTop = hasOnlyAllowedKeys(parsed, ALLOWED_EXPORT_TOP_KEYS);
  if (extraTop !== null) {
    return {
      ok: false,
      error: `Proprietà sconosciuta non consentita nel backup: "${extraTop}".`,
    };
  }

  if (
    typeof parsed.schemaVersion !== "number" ||
    !Number.isInteger(parsed.schemaVersion) ||
    parsed.schemaVersion < 1
  ) {
    return { ok: false, error: "Versione schema del backup mancante o non valida." };
  }
  if (parsed.schemaVersion > CURRENT_SCHEMA_VERSION) {
    return {
      ok: false,
      schemaVersion: parsed.schemaVersion,
      error: `Versione schema non supportata (v${parsed.schemaVersion}). Massimo supportato: v${CURRENT_SCHEMA_VERSION}.`,
    };
  }

  if (parsed.exportedAt !== undefined && !isValidIsoTimestamp(parsed.exportedAt)) {
    return { ok: false, error: "Campo 'exportedAt' non valido nel backup." };
  }

  const hasAlg = parsed.integrityAlgorithm !== undefined;
  const hasDig = parsed.integrityDigest !== undefined;
  let integrityAlgorithm: typeof OPERATIONAL_DIGEST_ALGORITHM | undefined;
  let integrityDigest: string | undefined;
  if (hasAlg || hasDig) {
    if (parsed.integrityAlgorithm !== OPERATIONAL_DIGEST_ALGORITHM) {
      return {
        ok: false,
        digestStatus: "invalid_format",
        error: `Algoritmo di integrità non supportato: atteso "${OPERATIONAL_DIGEST_ALGORITHM}".`,
      };
    }
    if (
      typeof parsed.integrityDigest !== "string" ||
      !SHA256_HEX_REGEX.test(parsed.integrityDigest)
    ) {
      return {
        ok: false,
        digestStatus: "invalid_format",
        error: "Formato digest SHA-256 non valido.",
      };
    }
    integrityAlgorithm = OPERATIONAL_DIGEST_ALGORITHM;
    integrityDigest = parsed.integrityDigest;
  }

  if (!isPlainRecord(parsed.data)) {
    return { ok: false, error: "Sezione 'data' mancante o non valida nel backup." };
  }

  const data = parsed.data;
  const extraData = hasOnlyAllowedKeys(data, ALLOWED_SNAPSHOT_KEYS);
  if (extraData !== null) {
    return {
      ok: false,
      error: `Proprietà sconosciuta non consentita in 'data': "${extraData}".`,
    };
  }

  if (
    data.schemaVersion !== undefined &&
    (typeof data.schemaVersion !== "number" ||
      !Number.isInteger(data.schemaVersion) ||
      data.schemaVersion < 1)
  ) {
    return { ok: false, error: "Campo 'data.schemaVersion' non valido." };
  }
  if (
    typeof data.schemaVersion === "number" &&
    data.schemaVersion > CURRENT_SCHEMA_VERSION
  ) {
    return {
      ok: false,
      schemaVersion: data.schemaVersion,
      error: `Versione schema interna non supportata (v${data.schemaVersion}). Massimo supportato: v${CURRENT_SCHEMA_VERSION}.`,
    };
  }

  if (data.updatedAt !== undefined && !isValidIsoTimestamp(data.updatedAt)) {
    return { ok: false, error: "Campo 'data.updatedAt' non valido." };
  }
  if (
    data.revision !== undefined &&
    (typeof data.revision !== "number" || !Number.isInteger(data.revision) || data.revision < 0)
  ) {
    return { ok: false, error: "Campo 'data.revision' non valido." };
  }
  if (
    data.legacyMigrationCompleted !== undefined &&
    typeof data.legacyMigrationCompleted !== "boolean"
  ) {
    return { ok: false, error: "Campo 'data.legacyMigrationCompleted' non valido." };
  }

  if (
    !Array.isArray(data.plans) ||
    !Array.isArray(data.missions) ||
    !Array.isArray(data.growthGoals)
  ) {
    return {
      ok: false,
      error: "Schema non compatibile: mancano le sezioni operative (plans, missions, growthGoals).",
    };
  }

  const prefsCheck = validateStrictPreferences(data.preferences ?? {});
  if (!prefsCheck.ok) {
    return { ok: false, error: prefsCheck.error };
  }

  for (let i = 0; i < data.plans.length; i += 1) {
    const err = validateStrictPlan(data.plans[i], i);
    if (err) return { ok: false, error: err };
  }
  const dupPlan = hasDuplicateIds(data.plans as Array<{ id: string }>);
  if (dupPlan) return { ok: false, error: `ID piano duplicato nel backup: "${dupPlan}".` };

  for (let i = 0; i < data.missions.length; i += 1) {
    const err = validateStrictMission(data.missions[i], i);
    if (err) return { ok: false, error: err };
  }
  const dupMission = hasDuplicateIds(data.missions as Array<{ id: string }>);
  if (dupMission) return { ok: false, error: `ID missione duplicato nel backup: "${dupMission}".` };

  for (let i = 0; i < data.growthGoals.length; i += 1) {
    const err = validateStrictGoal(data.growthGoals[i], i);
    if (err) return { ok: false, error: err };
  }
  const dupGoal = hasDuplicateIds(data.growthGoals as Array<{ id: string }>);
  if (dupGoal) return { ok: false, error: `ID obiettivo duplicato nel backup: "${dupGoal}".` };

  const snapshot = structuredClone(data) as unknown as OperationalDataSnapshot;
  snapshot.preferences = prefsCheck.value;
  if (snapshot.schemaVersion === undefined) {
    snapshot.schemaVersion = parsed.schemaVersion;
  }

  return {
    ok: true,
    snapshot,
    schemaVersion: parsed.schemaVersion,
    integrityAlgorithm,
    integrityDigest,
  };
}

/**
 * Gestore esportazione separata: dati operativi vs memoria personale AI (solo con consenso).
 */
export class DataExportManager {
  exportOperationalJson(repo: DataRepository): string {
    const snapshot = repo.loadSnapshot();
    const payload: OperationalExportEnvelope = {
      exportType: OPERATIONAL_EXPORT_TYPE,
      schemaVersion: CURRENT_SCHEMA_VERSION,
      exportedAt: new Date().toISOString(),
      data: snapshot,
    };
    return JSON.stringify(payload, null, 2);
  }

  async exportOperationalWithIntegrity(
    repo: DataRepository,
    options?: { bootRecoveryCompleted?: boolean }
  ): Promise<OperationalExportResult> {
    if (options?.bootRecoveryCompleted !== true) {
      return {
        ok: false,
        counts: { plans: 0, missions: 0, growthGoals: 0 },
        schemaVersion: CURRENT_SCHEMA_VERSION,
        digestStatus: "unavailable",
        error: "Esportazione bloccata: il boot recovery non è ancora completato.",
      };
    }

    const gateCheck = isBootGateBlockingBackupOrRestore(repo);
    if (gateCheck.blocked) {
      return {
        ok: false,
        counts: { plans: 0, missions: 0, growthGoals: 0 },
        schemaVersion: CURRENT_SCHEMA_VERSION,
        digestStatus: "unavailable",
        error: gateCheck.reason ?? "Esportazione bloccata dallo stato di protezione.",
      };
    }

    const integrity = repo.verifyIntegrity();
    if (!integrity.valid) {
      return {
        ok: false,
        counts: { plans: 0, missions: 0, growthGoals: 0 },
        schemaVersion: integrity.schemaVersion,
        digestStatus: "unavailable",
        error: `Esportazione bloccata: integrità dati non valida (${integrity.issues[0] ?? "anomalie rilevate"}).`,
      };
    }

    const snapshot = structuredClone(repo.loadSnapshot());
    const exportedAt = new Date().toISOString();
    const digestRes = await computeOperationalSha256Hex(snapshot);
    const envelope: OperationalExportEnvelope = digestRes.ok
      ? {
          exportType: OPERATIONAL_EXPORT_TYPE,
          schemaVersion: CURRENT_SCHEMA_VERSION,
          exportedAt,
          integrityAlgorithm: OPERATIONAL_DIGEST_ALGORITHM,
          integrityDigest: digestRes.digest,
          data: snapshot,
        }
      : {
          exportType: OPERATIONAL_EXPORT_TYPE,
          schemaVersion: CURRENT_SCHEMA_VERSION,
          exportedAt,
          data: snapshot,
        };

    return {
      ok: true,
      json: JSON.stringify(envelope, null, 2),
      counts: {
        plans: snapshot.plans.length,
        missions: snapshot.missions.length,
        growthGoals: snapshot.growthGoals.length,
      },
      schemaVersion: CURRENT_SCHEMA_VERSION,
      exportedAt,
      integrityAlgorithm: digestRes.ok ? OPERATIONAL_DIGEST_ALGORITHM : undefined,
      integrityDigest: digestRes.ok ? digestRes.digest : undefined,
      digestStatus: digestRes.ok ? "computed" : "unavailable",
      warning: digestRes.ok
        ? undefined
        : `${digestRes.reason} Backup generato senza digest verificabile.`,
    };
  }

  exportAiMemoryJson(consentEnabled: boolean, memoryBundle: unknown): string {
    if (!consentEnabled) {
      throw new Error(
        "Esportazione memoria AI bloccata: il consenso alla memoria personale non è attivo."
      );
    }
    return JSON.stringify(
      {
        exportType: "aura_ai_personal_memory",
        schemaVersion: CURRENT_SCHEMA_VERSION,
        exportedAt: new Date().toISOString(),
        consentEnabled: true,
        data: memoryBundle,
      },
      null,
      2
    );
  }
}

function buildInvalidImportPreview(
  error: string,
  schemaVersion = 0,
  digestStatus?: OperationalDigestStatus
): OperationalImportPreview {
  return {
    valid: false,
    schemaVersion,
    error,
    incomingPlans: 0,
    incomingMissions: 0,
    incomingGoals: 0,
    duplicatePlanIds: [],
    duplicateMissionIds: [],
    duplicateGoalIds: [],
    willOverwriteExisting: false,
    digestStatus,
    exportSourceValidated: false,
  };
}

/**
 * Gestore importazione con validazione schema rigorosa, rifiuto AI Memory/schema futuri,
 * verifica SHA-256 canonica, rilevamento duplicati, merge conservativo e overwrite confermato.
 */
export class DataImportManager {
  previewImport(
    rawJson: string,
    currentSnapshot: OperationalDataSnapshot
  ): OperationalImportPreview {
    const strict = parseStrictOperationalBackupEnvelope(rawJson);
    if (!strict.ok) {
      return buildInvalidImportPreview(
        strict.error,
        strict.schemaVersion ?? 0,
        strict.digestStatus
      );
    }

    const { snapshot } = strict;
    const hasDigest = Boolean(strict.integrityDigest);
    const warnings: string[] = [];
    let digestStatus: OperationalDigestStatus = "missing_legacy";

    if (hasDigest) {
      digestStatus = "unavailable";
      warnings.push(
        "Il backup include un digest SHA-256: usa la verifica asincrona (previewImportWithIntegrity) per controllarlo."
      );
    } else {
      warnings.push(
        "Backup privo di digest SHA-256 (formato precedente): struttura verificata, ma integrità crittografica non attestabile."
      );
    }

    const currentPlanIds = new Set(currentSnapshot.plans.map((p) => p.id));
    const currentMissionIds = new Set(currentSnapshot.missions.map((m) => m.id));
    const currentGoalIds = new Set(currentSnapshot.growthGoals.map((g) => g.id));

    const duplicatePlanIds = snapshot.plans
      .filter((p) => currentPlanIds.has(p.id))
      .map((p) => p.id);
    const duplicateMissionIds = snapshot.missions
      .filter((m) => currentMissionIds.has(m.id))
      .map((m) => m.id);
    const duplicateGoalIds = snapshot.growthGoals
      .filter((g) => currentGoalIds.has(g.id))
      .map((g) => g.id);

    const hasExisting =
      currentSnapshot.plans.length > 0 ||
      currentSnapshot.missions.length > 0 ||
      currentSnapshot.growthGoals.length > 0;

    return {
      valid: !hasDigest,
      error: hasDigest
        ? "Verifica SHA-256 richiesta tramite previewImportWithIntegrity prima di importare."
        : undefined,
      schemaVersion: strict.schemaVersion,
      incomingPlans: snapshot.plans.length,
      incomingMissions: snapshot.missions.length,
      incomingGoals: snapshot.growthGoals.length,
      duplicatePlanIds,
      duplicateMissionIds,
      duplicateGoalIds,
      willOverwriteExisting: hasExisting,
      snapshot,
      digestStatus,
      digestAlgorithm: hasDigest ? OPERATIONAL_DIGEST_ALGORITHM : undefined,
      hasIntegrityDigest: hasDigest,
      warnings,
      exportSourceValidated: true,
    };
  }

  async previewImportWithIntegrity(
    rawJson: string,
    currentSnapshot: OperationalDataSnapshot
  ): Promise<OperationalImportPreview> {
    const strict = parseStrictOperationalBackupEnvelope(rawJson);
    if (!strict.ok) {
      return buildInvalidImportPreview(
        strict.error,
        strict.schemaVersion ?? 0,
        strict.digestStatus
      );
    }

    const warnings: string[] = [];
    let digestStatus: OperationalDigestStatus = "missing_legacy";

    if (strict.integrityDigest) {
      const computed = await computeOperationalSha256Hex(strict.snapshot);
      if (!computed.ok) {
        return buildInvalidImportPreview(
          `${computed.reason} Impossibile verificare il digest SHA-256 del backup.`,
          strict.schemaVersion,
          "unavailable"
        );
      }
      if (computed.digest !== strict.integrityDigest) {
        return buildInvalidImportPreview(
          "Integrità compromessa: il digest SHA-256 del backup non corrisponde al contenuto.",
          strict.schemaVersion,
          "mismatch"
        );
      }
      digestStatus = "verified";
    } else {
      warnings.push(
        "Backup precedente privo di digest SHA-256: struttura validata, ma integrità crittografica non verificata."
      );
    }

    const { snapshot } = strict;
    const currentPlanIds = new Set(currentSnapshot.plans.map((p) => p.id));
    const currentMissionIds = new Set(currentSnapshot.missions.map((m) => m.id));
    const currentGoalIds = new Set(currentSnapshot.growthGoals.map((g) => g.id));

    const duplicatePlanIds = snapshot.plans
      .filter((p) => currentPlanIds.has(p.id))
      .map((p) => p.id);
    const duplicateMissionIds = snapshot.missions
      .filter((m) => currentMissionIds.has(m.id))
      .map((m) => m.id);
    const duplicateGoalIds = snapshot.growthGoals
      .filter((g) => currentGoalIds.has(g.id))
      .map((g) => g.id);

    const hasExisting =
      currentSnapshot.plans.length > 0 ||
      currentSnapshot.missions.length > 0 ||
      currentSnapshot.growthGoals.length > 0;

    return {
      valid: true,
      schemaVersion: strict.schemaVersion,
      incomingPlans: snapshot.plans.length,
      incomingMissions: snapshot.missions.length,
      incomingGoals: snapshot.growthGoals.length,
      duplicatePlanIds,
      duplicateMissionIds,
      duplicateGoalIds,
      willOverwriteExisting: hasExisting,
      snapshot,
      digestStatus,
      digestAlgorithm: strict.integrityDigest ? OPERATIONAL_DIGEST_ALGORITHM : undefined,
      hasIntegrityDigest: Boolean(strict.integrityDigest),
      warnings: warnings.length > 0 ? warnings : undefined,
      exportSourceValidated: true,
    };
  }

  applyImport(
    repo: DataRepository,
    preview: ImportPreview,
    options: {
      mode: "merge" | "overwrite";
      confirmed: boolean;
      bootRecoveryCompleted?: boolean;
    }
  ): OperationalDataSnapshot {
    if (!preview.valid || !preview.snapshot) {
      throw new Error(preview.error ?? "Anteprima di importazione non valida.");
    }
    const opPreview = preview as OperationalImportPreview;
    if (
      opPreview.digestStatus === "mismatch" ||
      opPreview.digestStatus === "invalid_format" ||
      (opPreview.hasIntegrityDigest && opPreview.digestStatus !== "verified")
    ) {
      throw new Error(
        "Importazione bloccata: verifica SHA-256 non superata o non eseguita."
      );
    }
    if (options.bootRecoveryCompleted === false) {
      throw new Error(
        "Importazione bloccata: il boot recovery non è ancora completato."
      );
    }

    const gateCheck = isBootGateBlockingBackupOrRestore(repo);
    if (gateCheck.blocked) {
      throw new Error(
        gateCheck.reason ?? "Importazione bloccata dallo stato di protezione."
      );
    }

    const integrity = repo.verifyIntegrity();
    if (!integrity.valid) {
      throw new Error(
        `Importazione bloccata: l'archivio locale presenta anomalie di integrità (${integrity.issues[0] ?? "corruzione rilevata"}).`
      );
    }

    if (options.mode === "overwrite" && !options.confirmed) {
      throw new Error(
        "Conferma esplicita richiesta prima di sovrascrivere i dati esistenti."
      );
    }

    const current = repo.loadSnapshot();
    const incoming = structuredClone(preview.snapshot);
    const saved =
      options.mode === "overwrite"
        ? repo.persistSnapshot(incoming, "import")
        : repo.persistSnapshot(
            {
              ...current,
              // MERGE conservativo: i record e le preferenze già presenti hanno sempre precedenza.
              plans: dedupeById([...current.plans, ...incoming.plans]),
              missions: dedupeById([...current.missions, ...incoming.missions]),
              growthGoals: dedupeById([...current.growthGoals, ...incoming.growthGoals]),
              preferences: { ...incoming.preferences, ...current.preferences },
            },
            "import"
          );

    const writeResult = repo.getLastWriteResult();
    if (!writeResult || !writeResult.ok) {
      throw new Error(
        `Impossibile completare l'importazione nello storage locale (${writeResult?.errorCode ?? writeResult?.status ?? "WRITE_ERROR"}).`
      );
    }
    return saved;
  }
}
