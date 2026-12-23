import type { GrowthGoal, GrowthGoalStatus, GrowthGoalStep } from "../growth/types";
import type { PersonalPlan, PlanHorizon, PlanTask, TaskStatus } from "../planning/types";

export type ConversationalReadIntent =
  | "READ_GOALS"
  | "READ_PLANS"
  | "READ_PROGRESS_SUMMARY"
  | "READ_TIMELINE"
  | "READ_WEEKLY_REFLECTION";

export type ConversationalGoalMutationIntent =
  | "CREATE_GOAL"
  | "EDIT_GOAL"
  | "SET_GOAL_STATUS"
  | "ADD_GOAL_STEP"
  | "TOGGLE_GOAL_STEP"
  | "DELETE_GOAL";

export type ConversationalPlanMutationIntent =
  | "CREATE_PLAN"
  | "EDIT_PLAN"
  | "TOGGLE_PLAN_PAUSE"
  | "TRANSITION_PLAN_TASK"
  | "RECALCULATE_PLAN"
  | "DELETE_PLAN";

export type ConversationalV2Intent =
  | ConversationalReadIntent
  | ConversationalGoalMutationIntent
  | ConversationalPlanMutationIntent;

export type ConversationalEntityDomain = "goal" | "plan" | "progress";

export type ConversationalContextualRef =
  | "recent"
  | "single_or_latest"
  | "first"
  | "last"
  | "active"
  | "paused";

export const OPERATIONAL_RECENT_REF_STORAGE_KEY = "aura_operational_recent_ref_v1";
export const OPERATIONAL_RECENT_REF_SCHEMA_VERSION = 1 as const;

export interface PersistedOperationalRecentRef {
  schemaVersion: typeof OPERATIONAL_RECENT_REF_SCHEMA_VERSION;
  domain: "goal" | "plan";
  entityId: string;
  recordedAt: string;
}

export interface RecentOperationalRefStoragePort {
  load(): string | null;
  save(serialized: string): void;
  clear(): void;
}

export interface ConversationalRecentContext {
  domain: "goal" | "plan";
  entityId: string;
  intent: ConversationalV2Intent;
  recordedAt: string;
  /** Flag esclusivamente runtime: indica un riferimento ripristinato dopo riavvio. */
  restoredFromPersistence?: boolean;
}

export interface ConversationalExtractedSlots {
  title?: string;
  description?: string;
  newTitle?: string;
  newDescription?: string;
  targetGoalHint?: string;
  targetPlanHint?: string;
  stepTitle?: string;
  taskTitle?: string;
  goalStatus?: GrowthGoalStatus;
  planPauseAction?: "pause" | "resume" | "toggle";
  taskStatus?: TaskStatus;
  horizon?: PlanHorizon;
  dailyMinutesLimit?: number;
  recalculateReason?: string;
  contextualRef?: ConversationalContextualRef;
  selectionIndex?: number;
  resolvedTargetId?: string;
  resolvedSubItemId?: string;
}

export type ConversationalMissingField =
  | "goal_title"
  | "plan_goal"
  | "target_goal"
  | "target_plan"
  | "step_title"
  | "target_step"
  | "target_task"
  | "edit_changes"
  | "goal_status"
  | "task_status";

export interface PendingClarificationOption {
  index: number;
  id: string;
  label: string;
  kind: "goal" | "plan" | "step" | "task";
  parentId?: string;
  status?: string;
}

export interface PendingClarificationState {
  id: string;
  intent: ConversationalV2Intent;
  domain: ConversationalEntityDomain;
  originalInput: string;
  missingField: ConversationalMissingField;
  partialSlots: ConversationalExtractedSlots;
  options?: PendingClarificationOption[];
  createdAt: string;
  turnCount: number;
}

export interface ConversationalParseMatch {
  matched: true;
  intent: ConversationalV2Intent;
  domain: ConversationalEntityDomain;
  category: "read" | "goal" | "plan";
  slots: ConversationalExtractedSlots;
  rawInput: string;
  effectiveInput: string;
  fromClarification: boolean;
  clearClarification: boolean;
  reason: string;
}

export interface ConversationalParseUnmatched {
  matched: false;
  rawInput: string;
  clearClarification: boolean;
  topicChanged?: boolean;
  cancelledClarification?: boolean;
  reason: string;
}

export type ConversationalParseResult =
  | ConversationalParseMatch
  | ConversationalParseUnmatched;

export type ResolvedEntityTarget =
  | { kind: "goal"; goal: GrowthGoal }
  | { kind: "goal_step"; goal: GrowthGoal; step: GrowthGoalStep }
  | { kind: "plan"; plan: PersonalPlan }
  | { kind: "plan_task"; plan: PersonalPlan; task: PlanTask };

export type EntityResolutionStatus =
  | "resolved_read"
  | "resolved_unique"
  | "not_found"
  | "ambiguous"
  | "insufficient_parameters"
  | "invalid_contextual_reference";

export interface EntityResolutionOutcome {
  status: EntityResolutionStatus;
  intent: ConversationalV2Intent;
  domain: ConversationalEntityDomain;
  slots: ConversationalExtractedSlots;
  target?: ResolvedEntityTarget;
  candidates?: PendingClarificationOption[];
  missingField?: ConversationalMissingField;
  clarificationState?: PendingClarificationState;
  clarificationQuestion?: string;
  message: string;
}
