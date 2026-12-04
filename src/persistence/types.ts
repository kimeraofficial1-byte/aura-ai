import type { GrowthGoal } from "../growth/types";
import type { AdaptiveMission } from "../missions/types";
import type { PersonalPlan, PlanHorizon } from "../planning/types";

export const CURRENT_SCHEMA_VERSION = 2;

export type DataDomain = "operational" | "ai_memory" | "session" | "technical";

export type RecordSource = "user" | "migration" | "import" | "engine";

export type RecordStatus = "active" | "corrupted" | "archived";

export interface StorageRecordEnvelope<T> {
  id: string;
  schemaVersion: number;
  createdAt: string;
  updatedAt: string;
  revision: number;
  source: RecordSource;
  status: RecordStatus;
  domain: DataDomain;
  payload: T;
}

export interface OperationalPreferences {
  voiceModeEnabled?: boolean;
  autoSpeakResponses?: boolean;
  defaultPlanHorizon?: PlanHorizon;
}

export interface OperationalDataSnapshot {
  schemaVersion: number;
  updatedAt: string;
  revision: number;
  legacyMigrationCompleted?: boolean;
  plans: PersonalPlan[];
  missions: AdaptiveMission[];
  growthGoals: GrowthGoal[];
  preferences: OperationalPreferences;
}

export interface IntegrityReport {
  valid: boolean;
  schemaVersion: number;
  checkedAt: string;
  totalRecords: number;
  validRecords: number;
  corruptedRecords: number;
  recoveredCount: number;
  issues: string[];
}

export interface ImportPreview {
  valid: boolean;
  schemaVersion: number;
  error?: string;
  incomingPlans: number;
  incomingMissions: number;
  incomingGoals: number;
  duplicatePlanIds: string[];
  duplicateMissionIds: string[];
  duplicateGoalIds: string[];
  willOverwriteExisting: boolean;
  snapshot?: OperationalDataSnapshot;
}

export interface TechnicalLogEntry {
  timestamp: string;
  level: "info" | "warn" | "error";
  event: string;
  details?: string;
}

export type StorageWriteStatus = "succeeded" | "failed" | "unverifiable";

export type StorageErrorCode =
  | "QUOTA_EXCEEDED"
  | "SECURITY_ERROR"
  | "STORAGE_UNAVAILABLE"
  | "WRITE_ERROR";

export interface StorageReadResult {
  ok: boolean;
  value: string | null;
  errorCode?: StorageErrorCode;
  errorName?: string;
  message?: string;
}

export interface StorageWriteResult {
  ok: boolean;
  status: StorageWriteStatus;
  errorCode?: StorageErrorCode;
  errorName?: string;
  message?: string;
}

export interface StorageAdapter {
  readonly name: string;
  isAvailable(): boolean;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  keys(): string[];
  tryGetItem?(key: string): StorageReadResult;
  trySetItem?(key: string, value: string): StorageWriteResult;
  tryRemoveItem?(key: string): StorageWriteResult;
  getLastWriteResult?(): StorageWriteResult | null;
}

export type IndexedDbErrorCode =
  | "QUOTA_EXCEEDED"
  | "SECURITY_ERROR"
  | "ABORT_ERROR"
  | "INVALID_STATE_ERROR"
  | "VERSION_ERROR"
  | "BLOCKED_TIMEOUT"
  | "UNSUPPORTED"
  | "REJECTED_KEY"
  | "REJECTED_DOMAIN"
  | "UNKNOWN_ERROR";

export type IndexedDbClassifiedErrorName =
  | "QuotaExceededError"
  | "SecurityError"
  | "AbortError"
  | "InvalidStateError"
  | "VersionError"
  | "UnknownError";

export type IndexedDbOperationType = "get" | "put" | "delete";

export type IndexedDbOperationStatus =
  | "succeeded"
  | "not_found"
  | "failed"
  | "unsupported"
  | "rejected";

export type OperationalMirrorRecordKind =
  | "active_snapshot"
  | "deletion_tombstone";

export interface OperationalDeletionTombstone {
  id: string;
  recordType: "operational_tombstone";
  schemaVersion: number;
  domain: "operational";
  status: "archived";
  deletedAt: string;
  deletedRevision: number;
  source: RecordSource;
  scope: "operational_only";
  reason?: "user_delete";
}

export type RecoveryValidationErrorCode =
  | "INVALID_JSON"
  | "INVALID_ENVELOPE"
  | "REJECTED_KEY"
  | "REJECTED_DOMAIN"
  | "REJECTED_STATUS"
  | "UNSUPPORTED_FUTURE_SCHEMA"
  | "INVALID_TOMBSTONE"
  | "INVALID_PAYLOAD";

export type RecoveryOutcomeStatus =
  | "recovered_from_mirror"
  | "recovered_from_backup"
  | "kept_local"
  | "already_in_sync"
  | "no_action_needed"
  | "blocked_by_tombstone"
  | "mirror_unavailable"
  | "validation_error"
  | "concurrent_mutation_conflict"
  | "storage_write_failed";

export interface IndexedDbMirrorBaseResult {
  ok: boolean;
  operation: IndexedDbOperationType;
  key: string;
  status: IndexedDbOperationStatus;
  errorCode?: IndexedDbErrorCode;
  errorName?: string;
  classifiedError?: IndexedDbClassifiedErrorName;
  validationErrorCode?: RecoveryValidationErrorCode;
  recordKind?: OperationalMirrorRecordKind;
  message?: string;
  blocked?: boolean;
  timedOut?: boolean;
  aborted?: boolean;
  versionChangeDetected?: boolean;
}

export interface IndexedDbMirrorWriteResult extends IndexedDbMirrorBaseResult {
  operation: "put" | "delete";
}

export interface IndexedDbMirrorReadResult extends IndexedDbMirrorBaseResult {
  operation: "get";
  found: boolean;
  value: string | null;
}

export type IndexedDbMirrorOperationResult =
  | IndexedDbMirrorWriteResult
  | IndexedDbMirrorReadResult;

export interface IndexedDbMirrorOptions {
  dbName?: string;
  storeName?: string;
  version?: number;
  idbFactory?: IDBFactory | null;
  enabled?: boolean;
  openTimeoutMs?: number;
  blockedTimeoutMs?: number;
  transactionTimeoutMs?: number;
  maxSupportedSchemaVersion?: number;
}

export interface IndexedDbMirrorPort {
  getDbName(): string;
  getLastResult(): IndexedDbMirrorOperationResult | null;
  isSupported(): boolean;
  get(key: string): Promise<IndexedDbMirrorReadResult>;
  put(key: string, value: string): Promise<IndexedDbMirrorWriteResult>;
  delete(key: string): Promise<IndexedDbMirrorWriteResult>;
}

export type LocalTombstoneStatus =
  | "missing"
  | "valid"
  | "corrupted"
  | "unavailable";

export interface LocalTombstoneState {
  status: LocalTombstoneStatus;
  tombstone: OperationalDeletionTombstone | null;
  errorCode?: StorageErrorCode;
  validationErrorCode?: RecoveryValidationErrorCode;
  reason?: string;
}

export type DeletionGuardStatus =
  | "inactive"
  | "active_persisted_guard"
  | "active_runtime_guard"
  | "corrupted_guard"
  | "unavailable_guard";

export type DeletionProtectionLevel =
  | "none"
  | "runtime_only"
  | "local_persistent"
  | "indexeddb_persistent"
  | "dual_persistent"
  | "protection_unavailable"
  | "protection_corrupted";

export type MirrorTombstoneStatus =
  | "unknown"
  | "missing"
  | "valid"
  | "corrupted"
  | "unavailable"
  | "failed";

export type BootProtectionGateStatus =
  | "safe_to_load"
  | "blocked_by_tombstone"
  | "blocked_by_guard"
  | "protection_unknown"
  | "protection_unavailable"
  | "protection_corrupted"
  | "legacy_migration_pending";

export interface BootProtectionGateReport {
  status: BootProtectionGateStatus;
  safeToLoad: boolean;
  legacyMigrationAllowed: boolean;
  backupRecoveryAllowed: boolean;
  legacyMigrationPending: boolean;
  indexedDbVerificationRequired: boolean;
  indexedDbVerified: boolean;
  blocked: boolean;
  protectionLevel: DeletionProtectionLevel;
  localTombstoneStatus: LocalTombstoneStatus;
  deletionGuardStatus: DeletionGuardStatus;
  mirrorTombstoneStatus: MirrorTombstoneStatus;
  reason: string;
}

export interface DeletionProtectionAssessment {
  level: DeletionProtectionLevel;
  durableGuarantee: boolean;
  postRestartProtected: boolean;
  runtimeBlocked: boolean;
  protectionUnavailable: boolean;
  corrupted: boolean;
  localPersistentVerified: boolean;
  localTombstonePersisted: boolean;
  localGuardPersisted: boolean;
  indexedDbPersistentVerified: boolean;
  requiresExplicitUserDecision: boolean;
  localTombstoneStatus: LocalTombstoneStatus;
  deletionGuardStatus: DeletionGuardStatus;
  mirrorTombstoneStatus?: MirrorTombstoneStatus;
  bootGateStatus?: BootProtectionGateStatus;
  reason?: string;
}

export interface OperationalDeletionGuardRecord {
  id: string;
  recordType: "operational_deletion_guard";
  schemaVersion: number;
  domain: "operational";
  status: "archived";
  deletedAt: string;
  deletedRevision: number;
  partialDeletion: boolean;
  legacyMigrationBlocked: true;
  reason: "tombstone_persist_failed" | "partial_deletion";
}

export interface MirrorRecoveryResult {
  ok: boolean;
  applied: boolean;
  status: RecoveryOutcomeStatus;
  recordKind?: OperationalMirrorRecordKind | null;
  sourceWinner?: "local" | "backup" | "mirror" | "tombstone" | "none";
  snapshot?: OperationalDataSnapshot;
  tombstone?: OperationalDeletionTombstone | null;
  localTombstoneStatus?: LocalTombstoneStatus;
  deletionGuardStatus?: DeletionGuardStatus;
  protectionLevel?: DeletionProtectionLevel;
  durableGuarantee?: boolean;
  requiresExplicitUserDecision?: boolean;
  protectionAssessment?: DeletionProtectionAssessment;
  bootGateStatus?: BootProtectionGateStatus;
  bootGateReport?: BootProtectionGateReport;
  legacyMigrationBlocked?: boolean;
  mirrorResult?: IndexedDbMirrorOperationResult | null;
  localWriteResult?: StorageWriteResult | null;
  validationErrorCode?: RecoveryValidationErrorCode;
  concurrentMutationDetected?: boolean;
  message?: string;
}

export interface DataRepositoryOptions {
  idbMirror?: IndexedDbMirrorPort | IndexedDbMirrorOptions | null | false;
  disableIndexedDb?: boolean;
  isolated?: boolean;
}

export type OperationalDeletionStatus =
  | "completed"
  | "partial_failure"
  | "blocked"
  | "failed";

export interface OperationalDeletionResult {
  ok: boolean;
  deletedLocal: boolean;
  deletedMirror: boolean;
  tombstonePersistedLocal: boolean;
  tombstonePersistedMirror: boolean;
  localProtectionPersisted?: boolean;
  deletionGuardActive?: boolean;
  deletionGuardPersistedLocal?: boolean;
  protectionLevel?: DeletionProtectionLevel;
  durableGuarantee?: boolean;
  postRestartProtected?: boolean;
  requiresExplicitUserDecision?: boolean;
  protectionAssessment?: DeletionProtectionAssessment;
  status: OperationalDeletionStatus;
  tombstone?: OperationalDeletionTombstone | null;
  localWriteResult?: StorageWriteResult | null;
  mirrorTombstoneResult?: IndexedDbMirrorWriteResult | null;
  mirrorDeleteResult?: IndexedDbMirrorWriteResult | null;
  errors: string[];
  message?: string;
}

