import { buildProgressTimeline, buildWeeklyReflection } from "../growth/engine";
import type {
  GrowthAchievement,
  GrowthGoal,
  GrowthGoalStatus,
  ProgressTimelineEntry,
  WeeklyReflection,
} from "../growth/types";
import type { CheckInRecord } from "../memory/types";
import type { AdaptiveMission } from "../missions/types";
import type { OperationalDataSnapshot } from "../persistence/types";
import type {
  PersonalPlan,
  PlanHorizon,
  PlanStatus,
  TaskStatus,
} from "../planning/types";
import type {
  ConversationalExecutionProposal,
  ConversationalExecutionResult,
  ExecutionOutcomeStatus,
} from "./conversationalExecutionEngine";
import { stripTechnicalEngineJargon } from "./conversationalResponseLayer";
import type {
  ConversationalExtractedSlots,
  ConversationalReadIntent,
  ConversationalV2Intent,
  EntityResolutionOutcome,
  PendingClarificationOption,
} from "./conversationalV2Types";

export interface ContextualSnapshotInput {
  snapshot?: Partial<
    Pick<
      OperationalDataSnapshot,
      "growthGoals" | "plans" | "missions" | "updatedAt" | "revision"
    >
  >;
  goals?: ReadonlyArray<GrowthGoal>;
  plans?: ReadonlyArray<PersonalPlan>;
  missions?: ReadonlyArray<AdaptiveMission>;
  achievements?: ReadonlyArray<GrowthAchievement>;
  timelineEntries?: ReadonlyArray<ProgressTimelineEntry>;
  weeklyReflection?: WeeklyReflection;
  /** Eventuali check-in già autorizzati dal chiamante: ignorati se aiMemoryConsentEnabled !== true. */
  checkIns?: ReadonlyArray<CheckInRecord>;
  /** La memoria AI resta disattivata per impostazione predefinita (false). */
  aiMemoryConsentEnabled?: boolean;
  nowIso?: string;
}

export interface ConversationalV2SummaryRequest extends ContextualSnapshotInput {
  intent: ConversationalReadIntent;
  resolution?: EntityResolutionOutcome;
  slots?: ConversationalExtractedSlots;
}

export interface ConversationalV2ProposalResponseInput {
  intent: ConversationalV2Intent;
  proposal?: ConversationalExecutionProposal;
  resolution?: EntityResolutionOutcome;
  cancelled?: boolean;
  aiMemoryConsentEnabled?: boolean;
}

export interface ConversationalV2ExecutionResponseInput {
  result: ConversationalExecutionResult;
  proposal?: ConversationalExecutionProposal;
  resolution?: EntityResolutionOutcome;
  snapshot?: ContextualSnapshotInput;
  aiMemoryConsentEnabled?: boolean;
}

export interface ConversationalV2ResponseInput extends ContextualSnapshotInput {
  intent: ConversationalV2Intent;
  resolution?: EntityResolutionOutcome;
  proposal?: ConversationalExecutionProposal;
  executionResult?: ConversationalExecutionResult;
  cancelled?: boolean;
}

export type ConversationalV2ResponseKind =
  | "summary"
  | "proposal_awaiting_confirmation"
  | "clarification"
  | "not_found"
  | "execution_success"
  | "execution_error"
  | "execution_unverifiable"
  | "cancelled";

export interface ConversationalV2Response {
  text: string;
  kind: ConversationalV2ResponseKind;
  intent: ConversationalV2Intent;
  executionStatus?: ExecutionOutcomeStatus;
  resolutionStatus?: EntityResolutionOutcome["status"];
  isCompletedOperation: boolean;
  isProposalOnly: boolean;
  requiresClarification: boolean;
  verifiable: boolean;
  aiMemoryEnabled: boolean;
  aiMemorySynced: false;
}

const V2_TECHNICAL_LEAK_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bConversationalExecutionEngine\b/gi, replacement: "sistema operativo" },
  { pattern: /\bConversationalEntityResolver\b/gi, replacement: "ricerca dati" },
  { pattern: /\bConversationalIntentParser\b/gi, replacement: "analisi richiesta" },
  { pattern: /\bAuraMemoryStore\b/gi, replacement: "memoria personale" },
  { pattern: /\bexpectedSnapshotRevision\b/gi, replacement: "stato precedente" },
  { pattern: /\bproposalDigest\b/gi, replacement: "riferimento proposta" },
  { pattern: /\bsingleUseNonce\b/gi, replacement: "conferma univoca" },
  { pattern: /\bverifiedPostWrite\b/gi, replacement: "verifica finale" },
  { pattern: /\bpersistedLocally\b/gi, replacement: "salvataggio locale" },
  { pattern: /\bStorageWriteResult\b/gi, replacement: "esito salvataggio" },
  { pattern: /\bQUOTA_EXCEEDED\b/gi, replacement: "spazio esaurito" },
  { pattern: /\bSECURITY_ERROR\b/gi, replacement: "accesso protetto" },
  { pattern: /\bSTORAGE_UNAVAILABLE\b/gi, replacement: "archivio non disponibile" },
  { pattern: /\bWRITE_ERROR\b/gi, replacement: "errore di scrittura" },
  {
    pattern:
      /\b(?:recovery_not_ready|verification_failed|persistence_failed|stale_proposal|invalid_proposal|insufficient_parameters|invalid_contextual_reference)\b/gi,
    replacement: "",
  },
  {
    pattern:
      /\b(?:READ_GOALS|READ_PLANS|READ_PROGRESS_SUMMARY|READ_TIMELINE|READ_WEEKLY_REFLECTION|CREATE_GOAL|EDIT_GOAL|SET_GOAL_STATUS|ADD_GOAL_STEP|TOGGLE_GOAL_STEP|DELETE_GOAL|CREATE_PLAN|EDIT_PLAN|TOGGLE_PLAN_PAUSE|TRANSITION_PLAN_TASK|RECALCULATE_PLAN|DELETE_PLAN)\b/g,
    replacement: "",
  },
  { pattern: /\bv2p-[a-f0-9]+-[a-f0-9]+\b/gi, replacement: "" },
];

function sanitizeConversationalText(text: string): string {
  let cleaned = stripTechnicalEngineJargon(text);
  for (const { pattern, replacement } of V2_TECHNICAL_LEAK_PATTERNS) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned
    .replace(/[ \t]+\./g, ".")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function isReadIntent(intent: ConversationalV2Intent): intent is ConversationalReadIntent {
  return (
    intent === "READ_GOALS" ||
    intent === "READ_PLANS" ||
    intent === "READ_PROGRESS_SUMMARY" ||
    intent === "READ_TIMELINE" ||
    intent === "READ_WEEKLY_REFLECTION"
  );
}

function formatGoalStatusIt(status: GrowthGoalStatus): string {
  switch (status) {
    case "attivo":
      return "attivo";
    case "in_pausa":
      return "in pausa";
    case "completato":
      return "completato";
    default:
      return "salvato";
  }
}

function formatPlanStatusIt(status: PlanStatus): string {
  switch (status) {
    case "active":
      return "attivo";
    case "paused":
      return "in pausa";
    case "completed":
      return "completato";
    case "archived":
      return "archiviato";
    default:
      return "salvato";
  }
}

function formatPlanHorizonIt(horizon: PlanHorizon): string {
  switch (horizon) {
    case "daily":
      return "giornaliero";
    case "weekly":
      return "settimanale";
    case "monthly":
      return "mensile";
    default:
      return "personale";
  }
}

function formatTaskStatusIt(status: TaskStatus): string {
  switch (status) {
    case "pending":
      return "da fare";
    case "in_progress":
      return "in corso";
    case "completed":
      return "completata";
    case "paused":
      return "in pausa";
    case "cancelled":
      return "annullata";
    case "overdue":
      return "in ritardo";
    default:
      return "salvata";
  }
}

function formatIsoDateIt(isoOrDate: string | undefined): string | null {
  if (!isoOrDate || typeof isoOrDate !== "string") return null;
  const match = isoOrDate.trim().match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!match) return null;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

function resolveSnapshotCollections(input?: ContextualSnapshotInput): {
  goals: ReadonlyArray<GrowthGoal>;
  plans: ReadonlyArray<PersonalPlan>;
  missions: ReadonlyArray<AdaptiveMission>;
  achievements: ReadonlyArray<GrowthAchievement>;
  checkIns: ReadonlyArray<CheckInRecord>;
  aiMemoryConsentEnabled: boolean;
  nowIso: string;
} {
  const aiMemoryConsentEnabled = input?.aiMemoryConsentEnabled === true;
  return {
    goals: input?.goals ?? input?.snapshot?.growthGoals ?? [],
    plans: input?.plans ?? input?.snapshot?.plans ?? [],
    missions: input?.missions ?? input?.snapshot?.missions ?? [],
    achievements: input?.achievements ?? [],
    // Privacy C1/C2/C3: con memoria AI disattivata (default) i check-in non vengono mai inclusi
    checkIns: aiMemoryConsentEnabled ? (input?.checkIns ?? []) : [],
    aiMemoryConsentEnabled,
    nowIso: input?.nowIso ?? input?.snapshot?.updatedAt ?? new Date().toISOString(),
  };
}

function extractSafeQuotedTitle(text: string | undefined): string | null {
  if (!text) return null;
  const match = text.match(/"([^"]+)"/);
  if (!match || !match[1]) return null;
  const candidate = match[1].trim();
  if (!candidate || /^(?:goal|plan|step|task|prop|auth)-[a-z0-9-]+$/i.test(candidate)) {
    return null;
  }
  return candidate;
}

function resolveEntityDisplayName(params: {
  proposal?: ConversationalExecutionProposal;
  resolution?: EntityResolutionOutcome;
  result?: ConversationalExecutionResult;
  fallbackDomain?: "goal" | "plan" | "progress";
}): string | null {
  const { proposal, resolution, result } = params;

  if (result?.entity) {
    if (result.entity.kind === "goal") return result.entity.goal.title;
    if (result.entity.kind === "goal_step") return result.entity.goal.title;
    if (result.entity.kind === "plan") return result.entity.plan.title;
    if (result.entity.kind === "plan_task") return result.entity.plan.title;
  }

  if (resolution?.target) {
    if (resolution.target.kind === "goal" || resolution.target.kind === "goal_step") {
      return resolution.target.goal.title;
    }
    if (resolution.target.kind === "plan" || resolution.target.kind === "plan_task") {
      return resolution.target.plan.title;
    }
  }

  if (proposal?.expectedState?.targetTitle?.trim()) {
    return proposal.expectedState.targetTitle.trim();
  }

  if (proposal?.slots.newTitle?.trim()) return proposal.slots.newTitle.trim();
  if (proposal?.slots.title?.trim()) return proposal.slots.title.trim();
  if (proposal?.slots.targetGoalHint?.trim()) return proposal.slots.targetGoalHint.trim();
  if (proposal?.slots.targetPlanHint?.trim()) return proposal.slots.targetPlanHint.trim();

  if (resolution?.slots.title?.trim()) return resolution.slots.title.trim();
  if (resolution?.slots.targetGoalHint?.trim()) return resolution.slots.targetGoalHint.trim();
  if (resolution?.slots.targetPlanHint?.trim()) return resolution.slots.targetPlanHint.trim();

  const quoted = extractSafeQuotedTitle(result?.message);
  if (quoted) return quoted;

  return null;
}

function formatClarificationOptionsList(
  options: ReadonlyArray<PendingClarificationOption> | undefined
): string {
  if (!options || options.length === 0) return "";
  return options.map((opt) => `• ${opt.index}. ${opt.label}`).join("\n");
}

function isVerifiableSuccessResult(result: ConversationalExecutionResult): boolean {
  return (
    result.ok === true &&
    result.status === "success" &&
    result.persistedLocally === true &&
    result.verifiedPostWrite === true
  );
}

// ==================== RIEPILOGHI CONTESTUALI & LETTURE ====================

function formatSingleGoalDetail(goal: GrowthGoal): string {
  const lines: string[] = [
    `Obiettivo "${goal.title}" (${formatGoalStatusIt(goal.status)}).`,
  ];

  if (goal.description?.trim()) {
    lines.push(`Descrizione: ${goal.description.trim()}`);
  }

  const completedSteps = goal.steps.filter((s) => s.done);
  const remainingSteps = goal.steps.filter((s) => !s.done);

  if (goal.steps.length === 0) {
    lines.push("Al momento non ci sono passaggi salvati per questo obiettivo.");
  } else {
    lines.push(
      `Passaggi completati: ${completedSteps.length} su ${goal.steps.length} (${remainingSteps.length} rimanenti).`
    );
    if (completedSteps.length > 0) {
      lines.push(
        `Completati: ${completedSteps.slice(0, 5).map((s) => s.title).join(", ")}${
          completedSteps.length > 5 ? ` (e altri ${completedSteps.length - 5})` : ""
        }.`
      );
    }
    if (remainingSteps.length > 0) {
      lines.push(
        `Rimanenti: ${remainingSteps.slice(0, 5).map((s) => s.title).join(", ")}${
          remainingSteps.length > 5 ? ` (e altri ${remainingSteps.length - 5})` : ""
        }.`
      );
    }
  }

  const completedDate = formatIsoDateIt(goal.completedAt);
  if (goal.status === "completato" && completedDate) {
    lines.push(`Completato il ${completedDate}.`);
  }

  return lines.join("\n");
}

function formatSinglePlanDetail(plan: PersonalPlan): string {
  const lines: string[] = [
    `Piano "${plan.title}" (${formatPlanStatusIt(plan.status)}, orizzonte ${formatPlanHorizonIt(
      plan.horizon
    )}).`,
  ];

  if (plan.desiredOutcome?.trim()) {
    lines.push(`Risultato desiderato: ${plan.desiredOutcome.trim()}`);
  }

  const detailsParts: string[] = [];
  if (plan.dailyMinutesLimit > 0) {
    detailsParts.push(`${plan.dailyMinutesLimit} minuti al giorno`);
  }
  const targetDateIt = formatIsoDateIt(plan.targetDate);
  if (targetDateIt) {
    detailsParts.push(`scadenza indicata ${targetDateIt}`);
  }
  if (detailsParts.length > 0) {
    lines.push(`Impostazione attuale: ${detailsParts.join(", ")}.`);
  }

  const completedTasks = plan.tasks.filter((t) => t.status === "completed");
  const activeOrPendingTasks = plan.tasks.filter(
    (t) => t.status === "pending" || t.status === "in_progress" || t.status === "overdue"
  );
  const pausedTasks = plan.tasks.filter((t) => t.status === "paused");

  if (plan.tasks.length === 0) {
    lines.push(`Avanzamento registrato: ${plan.progressPercent}%. Al momento non ci sono attività salvate.`);
  } else {
    lines.push(
      `Avanzamento registrato: ${plan.progressPercent}% (${completedTasks.length} attività completate su ${plan.tasks.length}, ${activeOrPendingTasks.length} in sospeso/da completare${
        pausedTasks.length > 0 ? `, ${pausedTasks.length} in pausa` : ""
      }).`
    );
    if (activeOrPendingTasks.length > 0) {
      lines.push(
        "Attività aperte:\n" +
          activeOrPendingTasks
            .slice(0, 6)
            .map((t) => `• ${t.title} (${formatTaskStatusIt(t.status)})`)
            .join("\n")
      );
      if (activeOrPendingTasks.length > 6) {
        lines.push(`• ...e altre ${activeOrPendingTasks.length - 6} attività aperte`);
      }
    }
    if (completedTasks.length > 0) {
      lines.push(
        `Attività completate: ${completedTasks
          .slice(0, 4)
          .map((t) => t.title)
          .join(", ")}${completedTasks.length > 4 ? ` (e altre ${completedTasks.length - 4})` : ""}.`
      );
    }
  }

  return lines.join("\n");
}

export function buildGoalsSummaryText(
  goals: ReadonlyArray<GrowthGoal>,
  options?: { contextualRef?: ConversationalExtractedSlots["contextualRef"] }
): string {
  const ref = options?.contextualRef;
  const filteredGoals =
    ref === "active"
      ? goals.filter((g) => g.status === "attivo")
      : ref === "paused"
        ? goals.filter((g) => g.status === "in_pausa")
        : goals;

  if (goals.length === 0) {
    return "Al momento non risultano obiettivi salvati. Se vuoi, possiamo definirne uno insieme.";
  }

  if (filteredGoals.length === 0) {
    return ref === "paused"
      ? "Al momento non hai obiettivi in pausa."
      : "Al momento non hai obiettivi attivi.";
  }

  const active = filteredGoals.filter((g) => g.status === "attivo");
  const paused = filteredGoals.filter((g) => g.status === "in_pausa");
  const completed = filteredGoals.filter((g) => g.status === "completato");

  const breakdownParts: string[] = [];
  if (active.length > 0) breakdownParts.push(`${active.length} ${active.length === 1 ? "attivo" : "attivi"}`);
  if (paused.length > 0) breakdownParts.push(`${paused.length} in pausa`);
  if (completed.length > 0) {
    breakdownParts.push(`${completed.length} ${completed.length === 1 ? "completato" : "completati"}`);
  }

  const header =
    filteredGoals.length === 1
      ? "Ecco il tuo obiettivo salvato:"
      : `Ecco i tuoi ${filteredGoals.length} obiettivi salvati (${breakdownParts.join(", ")}):`;

  const formatLine = (goal: GrowthGoal): string => {
    const statusLabel = formatGoalStatusIt(goal.status);
    if (goal.steps.length === 0) {
      return `• ${goal.title} (${statusLabel})`;
    }
    const doneCount = goal.steps.filter((s) => s.done).length;
    const remainingCount = goal.steps.length - doneCount;
    return `• ${goal.title} (${statusLabel}: ${doneCount}/${goal.steps.length} passaggi completati, ${remainingCount} rimanenti)`;
  };

  const ordered = [...active, ...paused, ...completed];
  const visible = ordered.slice(0, 6).map(formatLine);
  if (ordered.length > 6) {
    visible.push(`• ...e altri ${ordered.length - 6} obiettivi salvati`);
  }

  const totalSteps = filteredGoals.reduce((acc, g) => acc + g.steps.length, 0);
  const totalDoneSteps = filteredGoals.reduce(
    (acc, g) => acc + g.steps.filter((s) => s.done).length,
    0
  );

  const footer =
    totalSteps > 0
      ? `In totale hai completato ${totalDoneSteps} passaggi su ${totalSteps} (${totalSteps - totalDoneSteps} rimanenti).`
      : "Se vuoi, puoi aggiungere dei passaggi concreti per suddividere un obiettivo.";

  return `${header}\n${visible.join("\n")}\n\n${footer}`;
}

export function buildPlansSummaryText(
  plans: ReadonlyArray<PersonalPlan>,
  options?: { contextualRef?: ConversationalExtractedSlots["contextualRef"] }
): string {
  const ref = options?.contextualRef;
  const filteredPlans =
    ref === "active"
      ? plans.filter((p) => p.status === "active")
      : ref === "paused"
        ? plans.filter((p) => p.status === "paused")
        : plans;

  if (plans.length === 0) {
    return "Al momento non hai piani salvati. Se vuoi, possiamo crearne uno insieme in base alle tue esigenze.";
  }

  if (filteredPlans.length === 0) {
    return ref === "paused"
      ? "Al momento non risultano piani sospesi o in pausa."
      : "Al momento non risultano piani attivi.";
  }

  const active = filteredPlans.filter((p) => p.status === "active");
  const paused = filteredPlans.filter((p) => p.status === "paused");
  const completed = filteredPlans.filter((p) => p.status === "completed");
  const archived = filteredPlans.filter((p) => p.status === "archived");

  const countsParts: string[] = [];
  if (active.length > 0) countsParts.push(`${active.length} ${active.length === 1 ? "attivo" : "attivi"}`);
  if (paused.length > 0) countsParts.push(`${paused.length} ${paused.length === 1 ? "sospeso" : "sospesi"}`);
  if (completed.length > 0) {
    countsParts.push(`${completed.length} ${completed.length === 1 ? "completato" : "completati"}`);
  }
  if (archived.length > 0) {
    countsParts.push(`${archived.length} ${archived.length === 1 ? "archiviato" : "archiviati"}`);
  }

  const header =
    filteredPlans.length === 1
      ? "Ecco il tuo piano salvato:"
      : `Ecco i tuoi ${filteredPlans.length} piani salvati (${countsParts.join(", ")}):`;

  const formatLine = (plan: PersonalPlan): string => {
    const statusLabel = formatPlanStatusIt(plan.status);
    if (plan.tasks.length === 0) {
      return `• ${plan.title} (${statusLabel}, ${plan.progressPercent}% registrato)`;
    }
    const doneTasks = plan.tasks.filter((t) => t.status === "completed").length;
    const pendingTasks = plan.tasks.filter(
      (t) =>
        t.status === "pending" ||
        t.status === "in_progress" ||
        t.status === "overdue"
    ).length;
    const pausedTasks = plan.tasks.filter((t) => t.status === "paused").length;
    const pausedNote = pausedTasks > 0 ? `, ${pausedTasks} in pausa` : "";
    return `• ${plan.title} (${statusLabel}, ${doneTasks}/${plan.tasks.length} attività completate, ${pendingTasks} in sospeso${pausedNote}, avanzamento ${plan.progressPercent}%)`;
  };

  const ordered = [...active, ...paused, ...completed, ...archived];
  const visible = ordered.slice(0, 6).map(formatLine);
  if (ordered.length > 6) {
    visible.push(`• ...e altri ${ordered.length - 6} piani salvati`);
  }

  const totalTasks = filteredPlans.reduce((acc, p) => acc + p.tasks.length, 0);
  const completedTasks = filteredPlans.reduce(
    (acc, p) => acc + p.tasks.filter((t) => t.status === "completed").length,
    0
  );
  const openTasks = filteredPlans.reduce(
    (acc, p) =>
      acc +
      p.tasks.filter(
        (t) => t.status === "pending" || t.status === "in_progress" || t.status === "overdue"
      ).length,
    0
  );
  const totalPausedTasks = filteredPlans.reduce(
    (acc, p) => acc + p.tasks.filter((t) => t.status === "paused").length,
    0
  );

  const footer =
    totalTasks > 0
      ? `Tra i piani elencati risultano ${completedTasks} attività completate e ${openTasks} attività ancora in sospeso${
          totalPausedTasks > 0 ? ` (${totalPausedTasks} in pausa)` : ""
        }.`
      : "Puoi aggiornare o rivedere uno di questi piani quando preferisci.";

  return `${header}\n${visible.join("\n")}\n\n${footer}`;
}

export function buildProgressSummaryText(contextInput?: ContextualSnapshotInput): string {
  const { goals, plans, missions, achievements } = resolveSnapshotCollections(contextInput);
  const completedMissions = missions.filter((m) => m.status === "completata");
  const unlockedAchievements = achievements.filter((a) => a.unlocked);

  if (
    goals.length === 0 &&
    plans.length === 0 &&
    completedMissions.length === 0 &&
    unlockedAchievements.length === 0
  ) {
    return "Al momento non risultano ancora obiettivi, piani o progressi registrati. Quando vorrai, possiamo iniziare salvando un primo obiettivo o un piano semplice.";
  }

  const sections: string[] = [];

  if (goals.length > 0) {
    const activeGoals = goals.filter((g) => g.status === "attivo");
    const pausedGoals = goals.filter((g) => g.status === "in_pausa");
    const completedGoals = goals.filter((g) => g.status === "completato");
    const totalSteps = goals.reduce((sum, g) => sum + g.steps.length, 0);
    const doneSteps = goals.reduce((sum, g) => sum + g.steps.filter((s) => s.done).length, 0);
    const remainingSteps = totalSteps - doneSteps;

    const goalParts = [
      `${goals.length} ${goals.length === 1 ? "obiettivo salvato" : "obiettivi salvati"} (${activeGoals.length} attivi, ${pausedGoals.length} in pausa, ${completedGoals.length} completati)`,
    ];
    if (totalSteps > 0) {
      goalParts.push(
        `passaggi: ${doneSteps} completati e ${remainingSteps} rimanenti`
      );
    }
    const goalHighlights: string[] = [];
    if (completedGoals.length > 0) {
      goalHighlights.push(
        `Completati: ${completedGoals
          .slice(0, 3)
          .map((g) => g.title)
          .join(", ")}`
      );
    }
    if (activeGoals.length > 0) {
      goalHighlights.push(
        `Attivi: ${activeGoals
          .slice(0, 3)
          .map((g) => g.title)
          .join(", ")}`
      );
    }
    sections.push(
      `Obiettivi: ${goalParts.join("; ")}.${
        goalHighlights.length > 0 ? `\n${goalHighlights.join(" · ")}.` : ""
      }`
    );
  } else {
    sections.push("Obiettivi: al momento non ci sono obiettivi salvati.");
  }

  if (plans.length > 0) {
    const activePlans = plans.filter((p) => p.status === "active");
    const pausedPlans = plans.filter((p) => p.status === "paused");
    const completedPlans = plans.filter((p) => p.status === "completed");

    const allTasks = plans.flatMap((p) => p.tasks);
    const doneTasks = allTasks.filter((t) => t.status === "completed").length;
    const inProgressTasks = allTasks.filter((t) => t.status === "in_progress").length;
    const pendingTasks = allTasks.filter(
      (t) => t.status === "pending" || t.status === "overdue"
    ).length;
    const pausedTasks = allTasks.filter((t) => t.status === "paused").length;

    const planSummaryLines: string[] = [
      `Piani: ${plans.length} ${plans.length === 1 ? "piano" : "piani"} (${activePlans.length} attivi, ${pausedPlans.length} sospesi, ${completedPlans.length} completati).`,
    ];
    if (allTasks.length > 0) {
      planSummaryLines.push(
        `Attività nei piani: ${doneTasks} completate su ${allTasks.length}, ${
          inProgressTasks + pendingTasks
        } in sospeso${pausedTasks > 0 ? `, ${pausedTasks} in pausa` : ""}.`
      );
    }
    const perPlanProgress = plans
      .slice(0, 4)
      .map((p) => `• ${p.title}: ${p.progressPercent}% (${formatPlanStatusIt(p.status)})`);
    sections.push(`${planSummaryLines.join(" ")}\n${perPlanProgress.join("\n")}`);
  } else {
    sections.push("Piani: al momento non ci sono piani salvati.");
  }

  if (completedMissions.length > 0) {
    sections.push(
      `Micro-missioni completate registrate: ${completedMissions.length} (${completedMissions
        .slice(-3)
        .map((m) => m.title)
        .join(", ")}).`
    );
  }

  if (unlockedAchievements.length > 0) {
    sections.push(
      `Traguardi raggiunti: ${unlockedAchievements.map((a) => a.title).join(", ")}.`
    );
  }

  return `Ecco il riepilogo basato esclusivamente sui tuoi dati registrati:\n\n${sections.join("\n\n")}`;
}

function buildTimelineSummaryText(contextInput?: ContextualSnapshotInput): string {
  const { goals, missions, checkIns, nowIso } = resolveSnapshotCollections(contextInput);
  const entries =
    contextInput?.timelineEntries ??
    buildProgressTimeline(
      { goals: [...goals], missions: [...missions], checkIns: [...checkIns] },
      "all",
      nowIso
    );

  if (entries.length === 0) {
    return "Al momento non ci sono eventi registrati nella cronologia dei tuoi progressi. Appena creerai un obiettivo o completerai un passaggio, comparirà qui.";
  }

  const lines = entries.slice(0, 6).map((entry) => {
    const dateIt = formatIsoDateIt(entry.date);
    const datePrefix = dateIt ? `[${dateIt}] ` : "";
    return `• ${datePrefix}${entry.badge}: ${entry.title}${
      entry.detail ? ` — ${stripTechnicalEngineJargon(entry.detail)}` : ""
    }`;
  });

  const extra =
    entries.length > 6 ? `\n...e altri ${entries.length - 6} eventi registrati in archivio.` : "";

  return `Ecco gli aggiornamenti più recenti registrati nella tua cronologia:\n${lines.join("\n")}${extra}`;
}

function buildWeeklyReflectionSummaryText(contextInput?: ContextualSnapshotInput): string {
  const { goals, missions, checkIns, nowIso } = resolveSnapshotCollections(contextInput);
  const reflection =
    contextInput?.weeklyReflection ??
    buildWeeklyReflection(
      { goals: [...goals], missions: [...missions], checkIns: [...checkIns] },
      nowIso
    );

  if (reflection.activitiesCount === 0) {
    return "Negli ultimi 7 giorni non risultano attività, modifiche agli obiettivi o progressi registrati su cui basare un riepilogo settimanale.";
  }

  const parts: string[] = [];
  if (!reflection.hasSufficientData) {
    parts.push(
      `Negli ultimi 7 giorni risulta finora ${reflection.activitiesCount === 1 ? "un solo evento registrato" : `${reflection.activitiesCount} eventi registrati`}, quindi i dati settimanali sono ancora limitati.`
    );
  } else {
    parts.push(
      `Negli ultimi 7 giorni risultano ${reflection.activitiesCount} eventi registrati nei tuoi dati.`
    );
  }

  if (reflection.goalsWorkedOn.length > 0) {
    parts.push(`Obiettivi aggiornati o attivi: ${reflection.goalsWorkedOn.join(", ")}.`);
  }
  if (reflection.completedMissions.length > 0) {
    parts.push(`Missioni completate: ${reflection.completedMissions.join(", ")}.`);
  }
  if (reflection.observableSmallProgress.length > 0) {
    parts.push(
      `Progressi osservati:\n${reflection.observableSmallProgress.map((p) => `• ${p}`).join("\n")}`
    );
  }
  if (reflection.declaredDifficulties.length > 0) {
    parts.push(
      `Elementi di fatica segnalati:\n${reflection.declaredDifficulties.map((d) => `• ${d}`).join("\n")}`
    );
  }

  return parts.join("\n\n");
}

export function buildContextualSummaryResponse(
  request: ConversationalV2SummaryRequest
): ConversationalV2Response {
  const { goals, plans, aiMemoryConsentEnabled } = resolveSnapshotCollections(request);
  const slots = request.slots ?? request.resolution?.slots;

  let text: string;

  if (request.intent === "READ_GOALS") {
    if (request.resolution?.target?.kind === "goal") {
      text = formatSingleGoalDetail(request.resolution.target.goal);
    } else {
      text = buildGoalsSummaryText(goals, { contextualRef: slots?.contextualRef });
    }
  } else if (request.intent === "READ_PLANS") {
    if (request.resolution?.target?.kind === "plan") {
      text = formatSinglePlanDetail(request.resolution.target.plan);
    } else {
      text = buildPlansSummaryText(plans, { contextualRef: slots?.contextualRef });
    }
  } else if (request.intent === "READ_PROGRESS_SUMMARY") {
    text = buildProgressSummaryText(request);
  } else if (request.intent === "READ_TIMELINE") {
    text = buildTimelineSummaryText(request);
  } else {
    text = buildWeeklyReflectionSummaryText(request);
  }

  return {
    text: sanitizeConversationalText(text),
    kind: "summary",
    intent: request.intent,
    resolutionStatus: request.resolution?.status,
    isCompletedOperation: false,
    isProposalOnly: false,
    requiresClarification: false,
    verifiable: true,
    aiMemoryEnabled: aiMemoryConsentEnabled,
    aiMemorySynced: false,
  };
}

// ==================== RISPOSTE DI CHIARIMENTO / RISOLUZIONE ====================

export function buildResolutionOutcomeResponse(
  resolution: EntityResolutionOutcome,
  aiMemoryConsentEnabled = false
): ConversationalV2Response {
  const isNotFound = resolution.status === "not_found";
  const optionsText = formatClarificationOptionsList(resolution.candidates);

  let rawText: string;
  if (resolution.status === "ambiguous") {
    const baseMsg = resolution.clarificationQuestion?.trim() || resolution.message;
    rawText =
      optionsText && !baseMsg.includes(optionsText)
        ? `${baseMsg}\n${optionsText}\n\nNessuna modifica è stata ancora applicata: indicami quale elemento vuoi selezionare.`
        : `${baseMsg}\n\nNessuna modifica è stata applicata finché non scegli esattamente l'elemento.`;
  } else if (resolution.status === "insufficient_parameters") {
    rawText =
      resolution.clarificationQuestion?.trim() ||
      resolution.message ||
      "Mi serve qualche dettaglio in più prima di preparare la proposta.";
  } else if (resolution.status === "invalid_contextual_reference") {
    rawText = `${resolution.message} Nessuna modifica è stata effettuata.`;
  } else if (isNotFound) {
    rawText = `${resolution.message} Non è stata applicata alcuna modifica.`;
  } else {
    rawText = resolution.message;
  }

  return {
    text: sanitizeConversationalText(rawText),
    kind: isNotFound ? "not_found" : "clarification",
    intent: resolution.intent,
    resolutionStatus: resolution.status,
    isCompletedOperation: false,
    isProposalOnly: false,
    requiresClarification: !isNotFound && resolution.status !== "resolved_read" && resolution.status !== "resolved_unique",
    verifiable: true,
    aiMemoryEnabled: Boolean(aiMemoryConsentEnabled),
    aiMemorySynced: false,
  };
}

// ==================== PROPOSTA IN ATTESA DI CONFERMA ====================

export function buildProposalConfirmationResponse(
  input: ConversationalV2ProposalResponseInput
): ConversationalV2Response {
  const { intent, proposal, resolution, cancelled, aiMemoryConsentEnabled } = input;

  if (cancelled) {
    return {
      text: "Ho annullato la proposta come richiesto. Nessun dato è stato creato, modificato o eliminato.",
      kind: "cancelled",
      intent,
      isCompletedOperation: false,
      isProposalOnly: false,
      requiresClarification: false,
      verifiable: true,
      aiMemoryEnabled: Boolean(aiMemoryConsentEnabled),
      aiMemorySynced: false,
    };
  }

  const slots = proposal?.slots ?? resolution?.slots ?? {};
  const targetName = resolveEntityDisplayName({ proposal, resolution });
  const targetStepTitle =
    resolution?.target?.kind === "goal_step"
      ? resolution.target.step.title
      : slots.stepTitle;
  const targetTaskTitle =
    resolution?.target?.kind === "plan_task"
      ? resolution.target.task.title
      : slots.taskTitle;

  let text: string;

  switch (intent) {
    case "CREATE_GOAL": {
      const title = slots.title?.trim() || targetName || "il nuovo obiettivo";
      const desc = slots.description?.trim()
        ? ` con descrizione "${slots.description.trim()}"`
        : "";
      text = `Ho preparato la proposta per creare il nuovo obiettivo "${title}"${desc}. Al momento non è ancora stato salvato nulla: confermami esplicitamente se vuoi crearlo.`;
      break;
    }
    case "EDIT_GOAL": {
      const label = targetName ? `l'obiettivo "${targetName}"` : "l'obiettivo selezionato";
      const changes: string[] = [];
      if (slots.newTitle?.trim()) changes.push(`nuovo titolo "${slots.newTitle.trim()}"`);
      if (slots.newDescription?.trim()) {
        changes.push(`nuova descrizione "${slots.newDescription.trim()}"`);
      }
      const changesDesc = changes.length > 0 ? ` (${changes.join(", ")})` : "";
      text = `Ho preparato la proposta per modificare ${label}${changesDesc}. Nessuna modifica è ancora stata applicata: confermami se vuoi procedere.`;
      break;
    }
    case "SET_GOAL_STATUS": {
      const label = targetName ? `"${targetName}"` : "l'obiettivo selezionato";
      const statusLabel = slots.goalStatus ? formatGoalStatusIt(slots.goalStatus) : "aggiornato";
      text = `Ho preparato la proposta per impostare l'obiettivo ${label} come ${statusLabel}. Al momento lo stato non è cambiato: confermi di voler procedere?`;
      break;
    }
    case "ADD_GOAL_STEP": {
      const goalLabel = targetName ? `"${targetName}"` : "l'obiettivo selezionato";
      const stepLabel = slots.stepTitle?.trim() ? `"${slots.stepTitle.trim()}"` : "il nuovo passaggio";
      text = `Ho preparato la proposta per aggiungere il passaggio ${stepLabel} all'obiettivo ${goalLabel}. Non ho ancora salvato nulla: vuoi confermare?`;
      break;
    }
    case "TOGGLE_GOAL_STEP": {
      const goalLabel = targetName ? ` nell'obiettivo "${targetName}"` : "";
      const stepLabel = targetStepTitle ? `"${targetStepTitle}"` : "il passaggio selezionato";
      const nextDone =
        resolution?.target?.kind === "goal_step"
          ? resolution.target.step.done
            ? "da completare"
            : "completato"
          : "aggiornato";
      text = `Ho preparato la proposta per segnare il passaggio ${stepLabel}${goalLabel} come ${nextDone}. Nessuna modifica è ancora stata salvata: confermi?`;
      break;
    }
    case "DELETE_GOAL": {
      const label = targetName ? `"${targetName}"` : "l'obiettivo selezionato";
      text = `Ho preparato la proposta per eliminare l'obiettivo ${label}. Al momento nessun obiettivo è stato eliminato: ti chiedo conferma esplicita prima di procedere.`;
      break;
    }
    case "CREATE_PLAN": {
      const title = slots.title?.trim() || targetName || "il nuovo piano";
      const horizonLabel = slots.horizon ? ` (${formatPlanHorizonIt(slots.horizon)})` : "";
      const mins = slots.dailyMinutesLimit ? `, con limite di ${slots.dailyMinutesLimit} minuti al giorno` : "";
      text = `Ho preparato la proposta per creare il piano "${title}"${horizonLabel}${mins}. Non è ancora stato salvato nulla: confermami se vuoi crearlo.`;
      break;
    }
    case "EDIT_PLAN": {
      const label = targetName ? `"${targetName}"` : "il piano selezionato";
      const changes: string[] = [];
      if (slots.newTitle?.trim()) changes.push(`nuovo titolo "${slots.newTitle.trim()}"`);
      if (slots.newDescription?.trim()) {
        changes.push(`nuovo risultato desiderato "${slots.newDescription.trim()}"`);
      }
      if (slots.dailyMinutesLimit !== undefined) {
        changes.push(`limite giornaliero di ${slots.dailyMinutesLimit} minuti`);
      }
      const details = changes.length > 0 ? ` (${changes.join(", ")})` : "";
      text = `Ho preparato la proposta per aggiornare il piano ${label}${details}. Al momento non è stato cambiato nulla: vuoi confermare?`;
      break;
    }
    case "TOGGLE_PLAN_PAUSE": {
      const label = targetName ? `"${targetName}"` : "il piano selezionato";
      const actionLabel =
        slots.planPauseAction === "pause"
          ? "mettere in pausa"
          : slots.planPauseAction === "resume"
            ? "riprendere"
            : "aggiornare lo stato di pausa/ripresa di";
      text = `Ho preparato la proposta per ${actionLabel} il piano ${label}. Nessuna modifica è ancora stata applicata: confermi?`;
      break;
    }
    case "TRANSITION_PLAN_TASK": {
      const taskLabel = targetTaskTitle ? `"${targetTaskTitle}"` : "l'attività selezionata";
      const planLabel = targetName ? ` nel piano "${targetName}"` : "";
      const statusLabel = slots.taskStatus ? formatTaskStatusIt(slots.taskStatus) : "aggiornato";
      text = `Ho preparato la proposta per segnare l'attività ${taskLabel}${planLabel} come ${statusLabel}. Al momento non è stato salvato nulla: confermi?`;
      break;
    }
    case "RECALCULATE_PLAN": {
      const label = targetName ? `"${targetName}"` : "il piano selezionato";
      const limitNote = slots.dailyMinutesLimit
        ? ` adattandolo a ${slots.dailyMinutesLimit} minuti al giorno`
        : "";
      text = `Ho preparato la proposta per ricalcolare il piano ${label}${limitNote}. Nessuna modifica è ancora stata applicata: confermami se vuoi procedere.`;
      break;
    }
    case "DELETE_PLAN": {
      const label = targetName ? `"${targetName}"` : "il piano selezionato";
      text = `Ho preparato la proposta per eliminare il piano ${label}. Al momento nessun piano è stato eliminato: ti chiedo una conferma esplicita prima di procedere.`;
      break;
    }
    default: {
      text =
        "Questa richiesta è di sola consultazione e non prevede una modifica da confermare.";
    }
  }

  return {
    text: sanitizeConversationalText(text),
    kind: "proposal_awaiting_confirmation",
    intent,
    resolutionStatus: resolution?.status,
    isCompletedOperation: false,
    isProposalOnly: true,
    requiresClarification: false,
    verifiable: true,
    aiMemoryEnabled: Boolean(aiMemoryConsentEnabled),
    aiMemorySynced: false,
  };
}

// ==================== ESITI VERIFICATI DA V2.2 ====================

function formatSuccessResultText(params: {
  result: ConversationalExecutionResult;
  proposal?: ConversationalExecutionProposal;
  resolution?: EntityResolutionOutcome;
}): string {
  const { result, proposal, resolution } = params;
  const entity = result.entity;
  const previousTitle = proposal?.expectedState?.targetTitle;

  switch (result.intent) {
    case "CREATE_GOAL": {
      if (entity?.kind === "goal") {
        const descNote = entity.goal.description ? ` (${entity.goal.description})` : "";
        return `Ho creato e salvato il nuovo obiettivo "${entity.goal.title}"${descNote}.`;
      }
      const name = resolveEntityDisplayName({ proposal, resolution, result });
      return name
        ? `Ho creato e salvato il nuovo obiettivo "${name}".`
        : "Ho creato e salvato il nuovo obiettivo.";
    }

    case "EDIT_GOAL": {
      if (entity?.kind === "goal") {
        const renamedNote =
          previousTitle && previousTitle !== entity.goal.title
            ? ` (precedentemente "${previousTitle}")`
            : "";
        return `Ho aggiornato e salvato l'obiettivo "${entity.goal.title}"${renamedNote}.`;
      }
      const name = resolveEntityDisplayName({ proposal, resolution, result });
      return name
        ? `Ho aggiornato e salvato l'obiettivo "${name}".`
        : "Ho aggiornato e salvato l'obiettivo.";
    }

    case "SET_GOAL_STATUS": {
      if (entity?.kind === "goal") {
        const g = entity.goal;
        if (g.status === "completato") {
          return `Ho segnato l'obiettivo "${g.title}" come completato e salvato l'aggiornamento.`;
        }
        if (g.status === "in_pausa") {
          return `Ho messo in pausa l'obiettivo "${g.title}", senza alcuna pressione. Potrai riprenderlo quando vorrai.`;
        }
        return `Ho riattivato l'obiettivo "${g.title}": ora risulta nuovamente attivo.`;
      }
      return "Ho aggiornato e salvato lo stato dell'obiettivo.";
    }

    case "ADD_GOAL_STEP": {
      if (entity?.kind === "goal_step") {
        const doneCount = entity.goal.steps.filter((s) => s.done).length;
        return `Ho aggiunto il passaggio "${entity.step.title}" all'obiettivo "${entity.goal.title}" (ora ${doneCount}/${entity.goal.steps.length} passaggi completati).`;
      }
      return "Ho aggiunto e salvato il nuovo passaggio nell'obiettivo.";
    }

    case "TOGGLE_GOAL_STEP": {
      if (entity?.kind === "goal_step") {
        const doneCount = entity.goal.steps.filter((s) => s.done).length;
        const remaining = entity.goal.steps.length - doneCount;
        if (entity.step.done) {
          return `Ho segnato come completato il passaggio "${entity.step.title}" nell'obiettivo "${entity.goal.title}" (${doneCount} su ${entity.goal.steps.length} completati, ${remaining} rimanenti).`;
        }
        return `Ho riportato il passaggio "${entity.step.title}" nell'obiettivo "${entity.goal.title}" tra quelli ancora da completare (${doneCount} su ${entity.goal.steps.length} completati).`;
      }
      return "Ho aggiornato e salvato lo stato del passaggio.";
    }

    case "DELETE_GOAL": {
      const deletedTitle = resolveEntityDisplayName({ proposal, resolution, result });
      const remaining =
        entity?.kind === "deleted_goal" ? entity.remainingGoalsCount : undefined;
      const countNote =
        remaining !== undefined
          ? remaining === 0
            ? " Non restano altri obiettivi salvati."
            : remaining === 1
              ? " Ora resta 1 obiettivo salvato."
              : ` Ora restano ${remaining} obiettivi salvati.`
          : "";
      return deletedTitle
        ? `Ho eliminato l'obiettivo "${deletedTitle}" come hai confermato.${countNote}`
        : `Ho eliminato l'obiettivo selezionato come hai confermato.${countNote}`;
    }

    case "CREATE_PLAN": {
      if (entity?.kind === "plan") {
        const p = entity.plan;
        const tasksCount = p.tasks.length;
        return `Ho creato e salvato il piano "${p.title}" (${formatPlanHorizonIt(
          p.horizon
        )}, ${p.dailyMinutesLimit} minuti al giorno${
          tasksCount > 0 ? `, con ${tasksCount} attività iniziali` : ""
        }).`;
      }
      const name = resolveEntityDisplayName({ proposal, resolution, result });
      return name
        ? `Ho creato e salvato il piano "${name}".`
        : "Ho creato e salvato il nuovo piano.";
    }

    case "EDIT_PLAN": {
      if (entity?.kind === "plan") {
        const p = entity.plan;
        const renamedNote =
          previousTitle && previousTitle !== p.title
            ? ` (precedentemente "${previousTitle}")`
            : "";
        return `Ho aggiornato e salvato il piano "${p.title}"${renamedNote} (impegno giornaliero: ${p.dailyMinutesLimit} minuti).`;
      }
      const name = resolveEntityDisplayName({ proposal, resolution, result });
      return name
        ? `Ho aggiornato e salvato il piano "${name}".`
        : "Ho aggiornato e salvato il piano.";
    }

    case "TOGGLE_PLAN_PAUSE": {
      if (entity?.kind === "plan") {
        const p = entity.plan;
        if (p.status === "paused") {
          return `Ho messo in pausa il piano "${p.title}". Quando vorrai riprenderlo, ti basterà chiedermelo.`;
        }
        return `Ho ripreso il piano "${p.title}": ora è nuovamente attivo.`;
      }
      return "Ho aggiornato e salvato lo stato del piano.";
    }

    case "TRANSITION_PLAN_TASK": {
      if (entity?.kind === "plan_task") {
        const { plan, task } = entity;
        const doneTasks = plan.tasks.filter((t) => t.status === "completed").length;
        return `Ho aggiornato l'attività "${task.title}" del piano "${plan.title}" come ${formatTaskStatusIt(
          task.status
        )} (${doneTasks}/${plan.tasks.length} attività completate, avanzamento ${
          plan.progressPercent
        }%).`;
      }
      return "Ho aggiornato e salvato lo stato dell'attività.";
    }

    case "RECALCULATE_PLAN": {
      if (entity?.kind === "plan") {
        const p = entity.plan;
        const reasonText = p.revisions[0]?.reason?.trim();
        const reasonNote =
          reasonText && !/ricalcolo piano confermato dall'utente/i.test(reasonText)
            ? ` in base a "${reasonText}"`
            : "";
        return `Ho ricalcolato e salvato il piano "${p.title}"${reasonNote} (limite attuale: ${p.dailyMinutesLimit} minuti al giorno, ${p.tasks.length} attività).`;
      }
      return "Ho ricalcolato e salvato il piano.";
    }

    case "DELETE_PLAN": {
      const deletedTitle = resolveEntityDisplayName({ proposal, resolution, result });
      const remaining =
        entity?.kind === "deleted_plan" ? entity.remainingPlansCount : undefined;
      const countNote =
        remaining !== undefined
          ? remaining === 0
            ? " Non restano altri piani salvati."
            : remaining === 1
              ? " Ora resta 1 piano salvato."
              : ` Ora restano ${remaining} piani salvati.`
          : "";
      return deletedTitle
        ? `Ho eliminato il piano "${deletedTitle}" come hai confermato.${countNote}`
        : `Ho eliminato il piano selezionato come hai confermato.${countNote}`;
    }

    default:
      return "L'operazione richiesta non comporta modifiche ai dati.";
  }
}

function formatFailureOrBlockedText(params: {
  result: ConversationalExecutionResult;
  proposal?: ConversationalExecutionProposal;
  resolution?: EntityResolutionOutcome;
}): { text: string; kind: ConversationalV2ResponseKind; verifiable: boolean } {
  const { result, proposal, resolution } = params;
  const targetName = resolveEntityDisplayName({ proposal, resolution, result });
  const labelWithQuotes = targetName ? `"${targetName}"` : "indicato";
  const msg = result.message ?? "";

  switch (result.status) {
    case "rejected": {
      const cleanedReason = sanitizeConversationalText(msg);
      const reasonSuffix = cleanedReason ? ` Motivo: ${cleanedReason}` : "";
      return {
        kind: "execution_error",
        verifiable: true,
        text: `Non ho potuto completare questa modifica, quindi nessun dato è stato cambiato.${reasonSuffix}`,
      };
    }

    case "not_found": {
      const isGoal = result.intent.includes("GOAL");
      const noun = isGoal ? "l'obiettivo" : "il piano o l'attività";
      return {
        kind: "not_found",
        verifiable: true,
        text: targetName
          ? `Non ho trovato ${noun} "${targetName}" nei tuoi dati attuali, quindi non è stata applicata alcuna modifica.`
          : `Non ho trovato l'elemento richiesto nei tuoi dati attuali, quindi non è stata applicata alcuna modifica.`,
      };
    }

    case "ambiguous": {
      const optionsText = formatClarificationOptionsList(resolution?.candidates);
      return {
        kind: "clarification",
        verifiable: true,
        text: optionsText
          ? `Ci sono più elementi compatibili con la richiesta (${labelWithQuotes}), quindi non ho modificato nulla. Quale vuoi scegliere?\n${optionsText}`
          : "La selezione non è ancora univoca, quindi non ho applicato alcuna modifica. Specifica meglio quale elemento vuoi modificare.",
      };
    }

    case "stale_proposal": {
      return {
        kind: "execution_error",
        verifiable: true,
        text: "I tuoi dati salvati sono cambiati nel frattempo oppure questa proposta è scaduta. Non ho applicato modifiche: possiamo preparare una proposta aggiornata sui dati attuali.",
      };
    }

    case "persistence_failed": {
      const quotaExceeded = result.writeResult?.errorCode === "QUOTA_EXCEEDED";
      return {
        kind: "execution_error",
        verifiable: true,
        text: quotaExceeded
          ? "Non è stato possibile completare il salvataggio perché lo spazio di archiviazione locale disponibile è esaurito. Nessun cambiamento è stato confermato."
          : "Si è verificato un problema durante il salvataggio locale: l'operazione non è stata completata e non posso confermare alcuna modifica.",
      };
    }

    case "verification_failed": {
      const isDelete = result.intent === "DELETE_GOAL" || result.intent === "DELETE_PLAN";
      return {
        kind: "execution_unverifiable",
        verifiable: false,
        text: isDelete
          ? `Non è stato possibile verificare in modo certo se ${
              result.intent === "DELETE_GOAL" ? "l'obiettivo" : "il piano"
            } ${labelWithQuotes} sia stato eliminato correttamente. Per trasparenza non posso confermare l'eliminazione: ti consiglio di controllare i dati salvati prima di riprovare.`
          : "Ho tentato l'operazione, ma non è stato possibile verificare con certezza il risultato dopo il salvataggio. Non posso quindi confermare che la modifica sia andata a buon fine: controlla i dati salvati prima di riprovare.",
      };
    }

    case "recovery_not_ready": {
      return {
        kind: "execution_error",
        verifiable: true,
        text: "L'archivio locale non ha ancora completato i controlli di sicurezza iniziali, quindi non ho eseguito alcuna modifica. Attendi qualche istante e riprova.",
      };
    }

    case "unauthorized": {
      const alreadyUsed = /già utilizzata|monouso/i.test(msg);
      const expired = /scaduta/i.test(msg);
      if (alreadyUsed) {
        return {
          kind: "execution_error",
          verifiable: true,
          text: "Questa conferma era già stata utilizzata in precedenza e non può essere riusata. Nessun dato è stato modificato: serve una nuova conferma esplicita.",
        };
      }
      if (expired) {
        return {
          kind: "execution_error",
          verifiable: true,
          text: "La conferma è scaduta prima dell'esecuzione, quindi non ho modificato nulla. Se vuoi procedere, conferma nuovamente la proposta.",
        };
      }
      return {
        kind: "execution_error",
        verifiable: true,
        text: "Manca una conferma esplicita valida associata a questa proposta, quindi nessuna modifica è stata eseguita.",
      };
    }

    case "invalid_proposal": {
      if (isReadIntent(result.intent)) {
        return {
          kind: "execution_error",
          verifiable: true,
          text: "Questa richiesta riguarda la sola consultazione dei dati e non può essere eseguita come modifica.",
        };
      }
      return {
        kind: "execution_error",
        verifiable: true,
        text: "La proposta non contiene tutti i riferimenti necessari e coerenti per essere eseguita in sicurezza, quindi non è stata effettuata alcuna modifica.",
      };
    }

    case "success": {
      // Guardia di sicurezza: non dovrebbe mai arrivare qui se ok && persistedLocally && verifiedPostWrite
      return {
        kind: "execution_unverifiable",
        verifiable: false,
        text: "L'esito dell'operazione non risulta completamente verificato dopo il salvataggio, quindi non posso confermare il completamento. Controlla i dati salvati prima di riprovare.",
      };
    }
  }
}

export function buildExecutionOutcomeResponse(
  input: ConversationalV2ExecutionResponseInput
): ConversationalV2Response {
  const { result, proposal, resolution } = input;
  const aiMemoryEnabled = Boolean(
    input.aiMemoryConsentEnabled ?? input.snapshot?.aiMemoryConsentEnabled
  );

  // Regola di veridicità assoluta:
  // Mai dichiarare completata un'operazione se status !== "success", ok !== true, !persistedLocally o !verifiedPostWrite.
  if (isVerifiableSuccessResult(result)) {
    const rawSuccessText = formatSuccessResultText({ result, proposal, resolution });
    return {
      text: sanitizeConversationalText(rawSuccessText),
      kind: "execution_success",
      intent: result.intent,
      executionStatus: result.status,
      resolutionStatus: resolution?.status,
      isCompletedOperation: true,
      isProposalOnly: false,
      requiresClarification: false,
      verifiable: true,
      aiMemoryEnabled,
      aiMemorySynced: false,
    };
  }

  const failure = formatFailureOrBlockedText({ result, proposal, resolution });
  return {
    text: sanitizeConversationalText(failure.text),
    kind: failure.kind,
    intent: result.intent,
    executionStatus: result.status,
    resolutionStatus: resolution?.status,
    isCompletedOperation: false,
    isProposalOnly: false,
    requiresClarification: result.status === "ambiguous",
    verifiable: failure.verifiable,
    aiMemoryEnabled,
    aiMemorySynced: false,
  };
}

// ==================== ENTRY POINT UNIFICATO V2.3 ====================

export function buildConversationalV2Response(
  input: ConversationalV2ResponseInput
): ConversationalV2Response {
  const aiMemoryConsentEnabled = Boolean(input.aiMemoryConsentEnabled);

  if (input.cancelled === true) {
    return buildProposalConfirmationResponse({
      intent: input.intent,
      proposal: input.proposal,
      resolution: input.resolution,
      cancelled: true,
      aiMemoryConsentEnabled,
    });
  }

  if (input.executionResult) {
    return buildExecutionOutcomeResponse({
      result: input.executionResult,
      proposal: input.proposal,
      resolution: input.resolution,
      snapshot: input,
      aiMemoryConsentEnabled,
    });
  }

  if (isReadIntent(input.intent)) {
    if (
      input.resolution &&
      input.resolution.status !== "resolved_read" &&
      input.resolution.status !== "resolved_unique"
    ) {
      return buildResolutionOutcomeResponse(input.resolution, aiMemoryConsentEnabled);
    }
    return buildContextualSummaryResponse({
      ...input,
      intent: input.intent,
      resolution: input.resolution,
      slots: input.resolution?.slots,
      aiMemoryConsentEnabled,
    });
  }

  if (input.resolution && input.resolution.status !== "resolved_unique") {
    return buildResolutionOutcomeResponse(input.resolution, aiMemoryConsentEnabled);
  }

  return buildProposalConfirmationResponse({
    intent: input.intent,
    proposal: input.proposal,
    resolution: input.resolution,
    aiMemoryConsentEnabled,
  });
}
