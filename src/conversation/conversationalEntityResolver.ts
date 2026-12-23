import { normalizeText } from "../memory/privacyFilter";
import type { GrowthGoal, GrowthGoalStep } from "../growth/types";
import type { PersonalPlan, PlanTask } from "../planning/types";
import type {
  ConversationalExtractedSlots,
  ConversationalMissingField,
  ConversationalParseMatch,
  ConversationalRecentContext,
  ConversationalV2Intent,
  EntityResolutionOutcome,
  PendingClarificationOption,
  PendingClarificationState,
} from "./conversationalV2Types";

export interface ResolveConversationalEntitiesInput {
  parsed: ConversationalParseMatch;
  goals: ReadonlyArray<GrowthGoal>;
  plans: ReadonlyArray<PersonalPlan>;
  pendingClarification?: PendingClarificationState | null;
  recentContext?: ConversationalRecentContext | null;
  nowIso?: string;
}

type MatchOutcome<T> =
  | { status: "unique"; item: T }
  | { status: "not_found"; message: string }
  | { status: "ambiguous"; items: T[]; message: string }
  | { status: "invalid_contextual_reference"; message: string };

function buildClarificationId(
  intent: ConversationalV2Intent,
  missingField: ConversationalMissingField
): string {
  return `clar-${intent.toLowerCase()}-${missingField}`;
}

function buildClarificationState(params: {
  parsed: ConversationalParseMatch;
  missingField: ConversationalMissingField;
  slots: ConversationalExtractedSlots;
  options?: PendingClarificationOption[];
  previousClarification?: PendingClarificationState | null;
  nowIso: string;
}): PendingClarificationState {
  return {
    id: buildClarificationId(params.parsed.intent, params.missingField),
    intent: params.parsed.intent,
    domain: params.parsed.domain,
    originalInput: params.previousClarification?.originalInput ?? params.parsed.rawInput,
    missingField: params.missingField,
    partialSlots: { ...params.slots },
    options: params.options,
    createdAt: params.nowIso,
    turnCount: (params.previousClarification?.turnCount ?? 0) + 1,
  };
}

function formatOptionsList(options: ReadonlyArray<PendingClarificationOption>): string {
  return options.map((opt) => `${opt.index}. ${opt.label}`).join("\n");
}

const METRIC_UNIT_PATTERN =
  "(?:minuti|minuto|min\\.?|ore|ora|km|chilometri|chilometro|metri|metro|passi|passo|pagine|pagina|volte|volta|giorni|giorno|bicchieri|bicchiere|litri|litro)";
const METRIC_CADENCE_PATTERN =
  "(?:(?:al|ogni)\\s+(?:giorno|mattin[oa]|sera|notte|settimana|mese)|(?:la|di)\\s+(?:mattina|sera|notte)|(?:alla|a)\\s+settimana|al\\s+d[ìi](?![a-zA-ZÀ-ÿ])|/giorno|/settimana)";
const PURE_METRIC_EDIT_REGEX = new RegExp(
  `^(\\d+(?:[.,]\\d+)?)\\s*(${METRIC_UNIT_PATTERN})(?:\\s+(${METRIC_CADENCE_PATTERN}))?$`,
  "i"
);
const METRIC_CORE_IN_TITLE_REGEX = new RegExp(
  `\\b\\d+(?:[.,]\\d+)?\\s*${METRIC_UNIT_PATTERN}(?=[^a-zA-ZÀ-ÿ]|$)`,
  "i"
);
const METRIC_WITH_CADENCE_IN_TITLE_REGEX = new RegExp(
  `\\b\\d+(?:[.,]\\d+)?\\s*${METRIC_UNIT_PATTERN}(?:\\s+${METRIC_CADENCE_PATTERN})?(?=[^a-zA-ZÀ-ÿ]|$)`,
  "i"
);

const PURE_NUMBER_EDIT_REGEX = /^(\d+(?:[.,]\d+)?)$/;
const METRIC_FULL_EXTRACT_REGEX = new RegExp(
  `(\\d+(?:[.,]\\d+)?)\\s*(${METRIC_UNIT_PATTERN})(?:\\s+(${METRIC_CADENCE_PATTERN}))?(?=[^a-zA-ZÀ-ÿ]|$)`,
  "i"
);
const QUANT_FROM_TO_RANGE_REGEX = new RegExp(
  `\\bda\\s+(\\d+(?:[.,]\\d+)?)(?:\\s+${METRIC_UNIT_PATTERN}(?:\\s+${METRIC_CADENCE_PATTERN})?)?\\s+a\\s+\\d+(?:[.,]\\d+)?`,
  "i"
);

interface GoalMetricSignature {
  rawValue: string;
  numericValue: number;
  unit: string;
  unitFamily: string;
  cadence: string;
  rawWithCadence: string;
  activityKey: string;
  fullBaseKey: string;
  activityUnitKey: string;
}

function canonicalizeMetricUnit(unit: string): string {
  const norm = normalizeText(unit).replace(/\./g, "");
  if (norm === "min" || norm === "minuto" || norm === "minuti") return "minuto";
  if (norm === "ora" || norm === "ore") return "ora";
  if (norm === "km" || norm === "chilometro" || norm === "chilometri") return "chilometro";
  if (norm === "metro" || norm === "metri") return "metro";
  if (norm === "passo" || norm === "passi") return "passo";
  if (norm === "pagina" || norm === "pagine") return "pagina";
  if (norm === "volta" || norm === "volte") return "volta";
  if (norm === "giorno" || norm === "giorni") return "giorno";
  if (norm === "bicchiere" || norm === "bicchieri") return "bicchiere";
  if (norm === "litro" || norm === "litri") return "litro";
  return norm;
}

function canonicalizeMetricCadence(cadence: string | undefined): string {
  if (!cadence) return "";
  const norm = normalizeText(cadence);
  if (/^(?:al|ogni) giorno$|^al di$|^\/giorno$/.test(norm)) return "al giorno";
  if (/^(?:alla|a|ogni) settimana$|^\/settimana$/.test(norm)) return "alla settimana";
  if (/^(?:al|ogni) mese$/.test(norm)) return "al mese";
  if (/^(?:la|di|ogni) mattina$|^al mattino$/.test(norm)) return "la mattina";
  if (/^(?:la|di|ogni) sera$/.test(norm)) return "la sera";
  if (/^(?:la|di|ogni) notte$/.test(norm)) return "la notte";
  return norm;
}

function extractGoalMetricSignature(title: string): GoalMetricSignature | null {
  const match = title.match(METRIC_FULL_EXTRACT_REGEX);
  if (!match || match.index === undefined) return null;

  const rawValue = match[1];
  const numericValue = Number.parseFloat(rawValue.replace(",", "."));
  if (!Number.isFinite(numericValue)) return null;

  const unit = match[2];
  const unitFamily = canonicalizeMetricUnit(unit);
  const cadence = canonicalizeMetricCadence(match[3]);
  const rawWithCadence = match[0].trim();

  const before = title.slice(0, match.index);
  const after = title.slice(match.index + match[0].length);
  const activityKey = normalizeText(`${before} ${after}`);

  return {
    rawValue,
    numericValue,
    unit,
    unitFamily,
    cadence,
    rawWithCadence,
    activityKey,
    fullBaseKey: `${activityKey}|${unitFamily}|${cadence}`,
    activityUnitKey: `${activityKey}|${unitFamily}`,
  };
}

function extractDeclaredFromValue(text: string): { rawValue: string; numericValue: number } | null {
  const match = text.match(QUANT_FROM_TO_RANGE_REGEX);
  if (!match || !match[1]) return null;
  const numericValue = Number.parseFloat(match[1].replace(",", "."));
  if (!Number.isFinite(numericValue)) return null;
  return { rawValue: match[1], numericValue };
}

function composeGoalTitleFromEditCandidate(
  currentTitle: string,
  candidateNewTitle: string
): string {
  const cleanCandidate = candidateNewTitle.trim();
  if (!cleanCandidate) return cleanCandidate;

  const pureNumMatch = cleanCandidate.match(PURE_NUMBER_EDIT_REGEX);
  if (pureNumMatch) {
    const existingMetric = currentTitle.match(METRIC_FULL_EXTRACT_REGEX);
    if (existingMetric && existingMetric.index !== undefined) {
      const replacement = `${pureNumMatch[1]} ${existingMetric[2]}${
        existingMetric[3] ? ` ${existingMetric[3]}` : ""
      }`;
      return (
        currentTitle.slice(0, existingMetric.index) +
        replacement +
        currentTitle.slice(existingMetric.index + existingMetric[0].length)
      )
        .replace(/\s+/g, " ")
        .trim();
    }
    return cleanCandidate;
  }

  const metricMatch = cleanCandidate.match(PURE_METRIC_EDIT_REGEX);
  if (!metricMatch) return cleanCandidate;

  const hasCadence = Boolean(metricMatch[3]);
  if (hasCadence && METRIC_WITH_CADENCE_IN_TITLE_REGEX.test(currentTitle)) {
    return currentTitle
      .replace(METRIC_WITH_CADENCE_IN_TITLE_REGEX, cleanCandidate)
      .replace(/\s+/g, " ")
      .trim();
  }
  if (!hasCadence && METRIC_CORE_IN_TITLE_REGEX.test(currentTitle)) {
    return currentTitle
      .replace(METRIC_CORE_IN_TITLE_REGEX, cleanCandidate)
      .replace(/\s+/g, " ")
      .trim();
  }
  return cleanCandidate;
}

const BULK_DELETE_GOALS_RESOLVER_REGEX =
  /\b(?:tutt[oi]\s+(?:(?:i\s+(?:miei\s+)?)|(?:gli\s+)|(?:quanti\s+(?:gli\s+|i\s+)?))?obiettivi|(?:i\s+miei|gli)\s+obiettivi|ogni\s+(?:singol[oa]\s+|mio\s+)?obiettivo|ciascun\s+(?:mio\s+)?obiettivo)\b/i;
const RECENT_DELETE_CONTEXT_TTL_MS = 5 * 60 * 1000;

function stripQuotedSegmentsForCueCheck(text: string): string {
  return text.replace(/(?:"[^"]+"|(?<![a-zA-ZÀ-ÿ])'[^']+'|«[^»]+»|“[^”]+”)/gu, " ");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function isRecentDeleteContextExpired(
  recentContext: ConversationalRecentContext | null | undefined,
  nowIso: string
): boolean {
  if (!recentContext || recentContext.domain !== "goal") return false;
  if (!recentContext.entityId?.trim()) return true;
  const recordedMs = Date.parse(recentContext.recordedAt);
  const nowMs = Date.parse(nowIso);
  if (!Number.isFinite(recordedMs) || !Number.isFinite(nowMs)) return true;
  return recordedMs > nowMs || nowMs - recordedMs > RECENT_DELETE_CONTEXT_TTL_MS;
}

function matchByHint<T>(
  items: ReadonlyArray<T>,
  hint: string,
  getLabel: (item: T) => string,
  options?: { strictDelete?: boolean }
): T[] {
  const normHint = normalizeText(hint);
  if (!normHint) return [];

  const exact = items.filter((item) => normalizeText(getLabel(item)) === normHint);
  if (exact.length > 0) return exact;

  if (options?.strictDelete) {
    if (normHint.length >= 3) {
      const safePrefix = items.filter((item) =>
        normalizeText(getLabel(item)).startsWith(`${normHint} `)
      );
      if (safePrefix.length > 0) return safePrefix;

      const wordBoundedRegex = new RegExp(`(?:^| )${escapeRegExp(normHint)}(?:$| )`);
      const oneWayIncludes = items.filter((item) =>
        wordBoundedRegex.test(normalizeText(getLabel(item)))
      );
      if (oneWayIncludes.length > 0) return oneWayIncludes;
    }

    const hintTokens = normHint.split(" ").filter((t) => t.length >= 3);
    if (hintTokens.length === 0) return [];

    return items.filter((item) => {
      const labelTokens = new Set(
        normalizeText(getLabel(item))
          .split(" ")
          .filter(Boolean)
      );
      return hintTokens.every((token) => labelTokens.has(token));
    });
  }

  const prefix = items.filter((item) => normalizeText(getLabel(item)).startsWith(normHint));
  if (prefix.length > 0) return prefix;

  const includes = items.filter((item) => {
    const label = normalizeText(getLabel(item));
    return label.includes(normHint) || normHint.includes(label);
  });
  if (includes.length > 0) return includes;

  const hintTokens = normHint.split(" ").filter((t) => t.length >= 3);
  if (hintTokens.length === 0) return [];

  return items.filter((item) => {
    const label = normalizeText(getLabel(item));
    return hintTokens.every((token) => label.includes(token));
  });
}

function parseTimestampMs(iso: string | undefined): number {
  if (!iso) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function pickMostRecentItem<T extends { createdAt?: string; updatedAt?: string }>(
  items: ReadonlyArray<T>
): T {
  let best = items[0];
  let bestUpdated = parseTimestampMs(best.updatedAt ?? best.createdAt);
  let bestCreated = parseTimestampMs(best.createdAt);

  for (let i = 1; i < items.length; i += 1) {
    const candidate = items[i];
    const candUpdated = parseTimestampMs(candidate.updatedAt ?? candidate.createdAt);
    const candCreated = parseTimestampMs(candidate.createdAt);
    // Confronto cronologico reale; in caso di parità prevale l'indice inferiore (inserimento in testa di V2.2)
    if (
      candUpdated > bestUpdated ||
      (candUpdated === bestUpdated && candCreated > bestCreated)
    ) {
      best = candidate;
      bestUpdated = candUpdated;
      bestCreated = candCreated;
    }
  }
  return best;
}

function resolveCollectionTarget<
  T extends { id: string; createdAt?: string; updatedAt?: string },
>(params: {
  items: ReadonlyArray<T>;
  resolvedId?: string;
  recentEntityId?: string;
  hint?: string;
  selectionIndex?: number;
  contextualRef?: ConversationalExtractedSlots["contextualRef"];
  requireExplicitRecentContext?: boolean;
  recentContextExpired?: boolean;
  strictDeleteMatch?: boolean;
  getLabel: (item: T) => string;
  getStatus: (item: T) => string;
  activeStatusValue: string;
  pausedStatusValue: string;
  nounSingular: string;
  nounPlural: string;
}): MatchOutcome<T> {
  const { items } = params;

  if (params.resolvedId) {
    const byId = items.find((item) => item.id === params.resolvedId);
    if (byId) return { status: "unique", item: byId };
    return {
      status: "not_found",
      message: `L'elemento selezionato non è più presente tra i tuoi ${params.nounPlural}.`,
    };
  }

  if (items.length === 0) {
    return {
      status: "not_found",
      message: `Non risultano ${params.nounPlural} salvati al momento.`,
    };
  }

  if (params.contextualRef === "single_or_latest") {
    if (items.length !== 1) {
      return {
        status: "invalid_contextual_reference",
        message: `Hai indicato un solo ${params.nounSingular}, ma risultano ${items.length} ${params.nounPlural} salvati. Quale intendi esattamente?`,
      };
    }
    return { status: "unique", item: items[0] };
  }

  if (params.selectionIndex !== undefined && !params.hint) {
    const idx = params.selectionIndex - 1;
    if (idx < 0 || idx >= items.length) {
      return {
        status: "invalid_contextual_reference",
        message: `Hai indicato la posizione ${params.selectionIndex}, ma risultano solo ${items.length} ${params.nounPlural} salvati.`,
      };
    }
    return { status: "unique", item: items[idx] };
  }

  if (params.hint) {
    const matched = matchByHint(items, params.hint, params.getLabel, {
      strictDelete: params.strictDeleteMatch,
    });
    if (matched.length === 0) {
      return {
        status: "not_found",
        message: `Non ho trovato nessun ${params.nounSingular} corrispondente a "${params.hint}".`,
      };
    }
    if (matched.length === 1) {
      return { status: "unique", item: matched[0] };
    }
    return {
      status: "ambiguous",
      items: matched,
      message: `Ho trovato più ${params.nounPlural} compatibili con "${params.hint}". Quale desideri selezionare?`,
    };
  }

  if (params.contextualRef === "recent") {
    if (params.recentEntityId) {
      const recentMatch = items.find((item) => item.id === params.recentEntityId);
      if (recentMatch) return { status: "unique", item: recentMatch };
    }
    if (params.requireExplicitRecentContext) {
      if (items.length >= 2) {
        return {
          status: "ambiguous",
          items: [...items],
          message: `Non ho un riferimento recente univoco valido per l'eliminazione e risultano ${items.length} ${params.nounPlural} salvati. Quale vuoi eliminare esattamente?`,
        };
      }
      if (params.recentContextExpired) {
        return {
          status: "invalid_contextual_reference",
          message:
            "Il riferimento recente non è più valido o è scaduto. Specifica esplicitamente quale obiettivo desideri eliminare.",
        };
      }
    }
    return { status: "unique", item: pickMostRecentItem(items) };
  }

  if (params.contextualRef === "first") {
    return { status: "unique", item: items[0] };
  }

  if (params.contextualRef === "last") {
    return { status: "unique", item: pickMostRecentItem(items) };
  }

  if (params.contextualRef === "active") {
    const active = items.filter((item) => params.getStatus(item) === params.activeStatusValue);
    if (active.length === 0) {
      return {
        status: "invalid_contextual_reference",
        message: `Non ci sono ${params.nounPlural} attivi in questo momento.`,
      };
    }
    if (active.length === 1) return { status: "unique", item: active[0] };
    return {
      status: "ambiguous",
      items: active,
      message: `Ci sono ${active.length} ${params.nounPlural} attivi. Quale intendi esattamente?`,
    };
  }

  if (params.contextualRef === "paused") {
    const paused = items.filter((item) => params.getStatus(item) === params.pausedStatusValue);
    if (paused.length === 0) {
      return {
        status: "invalid_contextual_reference",
        message: `Non ci sono ${params.nounPlural} in pausa in questo momento.`,
      };
    }
    if (paused.length === 1) return { status: "unique", item: paused[0] };
    return {
      status: "ambiguous",
      items: paused,
      message: `Ci sono ${paused.length} ${params.nounPlural} in pausa. Quale intendi esattamente?`,
    };
  }

  if (items.length === 1) {
    return { status: "unique", item: items[0] };
  }

  return {
    status: "ambiguous",
    items: [...items],
    message: `Risultano ${items.length} ${params.nounPlural} salvati. Quale vuoi selezionare?`,
  };
}

function goalToOptions(goals: ReadonlyArray<GrowthGoal>): PendingClarificationOption[] {
  return goals.map((g, idx) => ({
    index: idx + 1,
    id: g.id,
    label: g.title,
    kind: "goal",
    status: g.status,
  }));
}

function planToOptions(plans: ReadonlyArray<PersonalPlan>): PendingClarificationOption[] {
  return plans.map((p, idx) => ({
    index: idx + 1,
    id: p.id,
    label: p.title,
    kind: "plan",
    status: p.status,
  }));
}

function resolveGoalStep(params: {
  goals: ReadonlyArray<GrowthGoal>;
  slots: ConversationalExtractedSlots;
}):
  | { status: "unique"; goal: GrowthGoal; step: GrowthGoalStep }
  | { status: "not_found"; message: string }
  | { status: "invalid_contextual_reference"; message: string }
  | {
      status: "ambiguous";
      missingField: "target_goal" | "target_step";
      options: PendingClarificationOption[];
      message: string;
    } {
  const { goals, slots } = params;
  if (goals.length === 0) {
    return { status: "not_found", message: "Non risultano obiettivi salvati." };
  }

  // Caso: già identificato un passaggio specifico via chiarimento
  if (slots.resolvedSubItemId) {
    const parentGoals = slots.resolvedTargetId
      ? goals.filter((g) => g.id === slots.resolvedTargetId)
      : goals;
    for (const g of parentGoals) {
      const found = g.steps.find((s) => s.id === slots.resolvedSubItemId);
      if (found) return { status: "unique", goal: g, step: found };
    }
    return {
      status: "not_found",
      message: "Il passaggio selezionato non è più presente nell'obiettivo.",
    };
  }

  // Se non è indicato un obiettivo specifico ma c'è un titolo passaggio, cerca su tutti gli obiettivi
  if (!slots.resolvedTargetId && !slots.targetGoalHint && slots.stepTitle) {
    const pairs: Array<{ goal: GrowthGoal; step: GrowthGoalStep }> = [];
    for (const g of goals) {
      const matchedSteps = matchByHint(g.steps, slots.stepTitle, (s) => s.title);
      for (const s of matchedSteps) {
        pairs.push({ goal: g, step: s });
      }
    }
    if (pairs.length === 1) {
      return { status: "unique", goal: pairs[0].goal, step: pairs[0].step };
    }
    if (pairs.length > 1) {
      return {
        status: "ambiguous",
        missingField: "target_step",
        options: pairs.map((p, idx) => ({
          index: idx + 1,
          id: p.step.id,
          label: `${p.step.title} (${p.goal.title})`,
          kind: "step",
          parentId: p.goal.id,
        })),
        message: `Ho trovato più passaggi compatibili con "${slots.stepTitle}". Quale vuoi aggiornare?`,
      };
    }
    return {
      status: "not_found",
      message: `Non ho trovato nessun passaggio corrispondente a "${slots.stepTitle}" nei tuoi obiettivi.`,
    };
  }

  const goalMatch = resolveCollectionTarget({
    items: goals,
    resolvedId: slots.resolvedTargetId,
    hint: slots.targetGoalHint,
    selectionIndex: slots.targetGoalHint ? slots.selectionIndex : undefined,
    contextualRef: slots.targetGoalHint ? slots.contextualRef : undefined,
    getLabel: (g) => g.title,
    getStatus: (g) => g.status,
    activeStatusValue: "attivo",
    pausedStatusValue: "in_pausa",
    nounSingular: "obiettivo",
    nounPlural: "obiettivi",
  });

  if (goalMatch.status === "not_found" || goalMatch.status === "invalid_contextual_reference") {
    return goalMatch;
  }
  if (goalMatch.status === "ambiguous") {
    return {
      status: "ambiguous",
      missingField: "target_goal",
      options: goalToOptions(goalMatch.items),
      message: goalMatch.message,
    };
  }

  const targetGoal = goalMatch.item;
  if (targetGoal.steps.length === 0) {
    return {
      status: "not_found",
      message: `L'obiettivo "${targetGoal.title}" non ha ancora passaggi salvati.`,
    };
  }

  if (slots.selectionIndex !== undefined && !slots.stepTitle) {
    const idx = slots.selectionIndex - 1;
    if (idx < 0 || idx >= targetGoal.steps.length) {
      return {
        status: "invalid_contextual_reference",
        message: `Hai indicato il passaggio ${slots.selectionIndex}, ma "${targetGoal.title}" ha solo ${targetGoal.steps.length} passaggi.`,
      };
    }
    return { status: "unique", goal: targetGoal, step: targetGoal.steps[idx] };
  }

  if (slots.stepTitle) {
    const matched = matchByHint(targetGoal.steps, slots.stepTitle, (s) => s.title);
    if (matched.length === 0) {
      return {
        status: "not_found",
        message: `Non ho trovato il passaggio "${slots.stepTitle}" nell'obiettivo "${targetGoal.title}".`,
      };
    }
    if (matched.length === 1) {
      return { status: "unique", goal: targetGoal, step: matched[0] };
    }
    return {
      status: "ambiguous",
      missingField: "target_step",
      options: matched.map((s, idx) => ({
        index: idx + 1,
        id: s.id,
        label: s.title,
        kind: "step",
        parentId: targetGoal.id,
      })),
      message: `Più passaggi di "${targetGoal.title}" corrispondono a "${slots.stepTitle}". Quale intendi?`,
    };
  }

  if (slots.contextualRef === "first") {
    return { status: "unique", goal: targetGoal, step: targetGoal.steps[0] };
  }
  if (slots.contextualRef === "last") {
    return {
      status: "unique",
      goal: targetGoal,
      step: targetGoal.steps[targetGoal.steps.length - 1],
    };
  }

  if (targetGoal.steps.length === 1) {
    return { status: "unique", goal: targetGoal, step: targetGoal.steps[0] };
  }

  return {
    status: "ambiguous",
    missingField: "target_step",
    options: targetGoal.steps.map((s, idx) => ({
      index: idx + 1,
      id: s.id,
      label: s.title,
      kind: "step",
      parentId: targetGoal.id,
    })),
    message: `L'obiettivo "${targetGoal.title}" ha ${targetGoal.steps.length} passaggi. Quale vuoi aggiornare?`,
  };
}

function resolvePlanTask(params: {
  plans: ReadonlyArray<PersonalPlan>;
  slots: ConversationalExtractedSlots;
}):
  | { status: "unique"; plan: PersonalPlan; task: PlanTask }
  | { status: "not_found"; message: string }
  | { status: "invalid_contextual_reference"; message: string }
  | {
      status: "ambiguous";
      missingField: "target_plan" | "target_task";
      options: PendingClarificationOption[];
      message: string;
    } {
  const { plans, slots } = params;
  if (plans.length === 0) {
    return { status: "not_found", message: "Non risultano piani salvati." };
  }

  if (slots.resolvedSubItemId) {
    const parentPlans = slots.resolvedTargetId
      ? plans.filter((p) => p.id === slots.resolvedTargetId)
      : plans;
    for (const p of parentPlans) {
      const found = p.tasks.find((t) => t.id === slots.resolvedSubItemId);
      if (found) return { status: "unique", plan: p, task: found };
    }
    return {
      status: "not_found",
      message: "L'attività selezionata non è più presente nel piano.",
    };
  }

  if (!slots.resolvedTargetId && !slots.targetPlanHint && slots.taskTitle) {
    const pairs: Array<{ plan: PersonalPlan; task: PlanTask }> = [];
    for (const p of plans) {
      const matchedTasks = matchByHint(p.tasks, slots.taskTitle, (t) => t.title);
      for (const t of matchedTasks) {
        pairs.push({ plan: p, task: t });
      }
    }
    if (pairs.length === 1) {
      return { status: "unique", plan: pairs[0].plan, task: pairs[0].task };
    }
    if (pairs.length > 1) {
      return {
        status: "ambiguous",
        missingField: "target_task",
        options: pairs.map((pair, idx) => ({
          index: idx + 1,
          id: pair.task.id,
          label: `${pair.task.title} (${pair.plan.title})`,
          kind: "task",
          parentId: pair.plan.id,
          status: pair.task.status,
        })),
        message: `Ho trovato più attività compatibili con "${slots.taskTitle}". Quale vuoi aggiornare?`,
      };
    }
    return {
      status: "not_found",
      message: `Non ho trovato nessuna attività corrispondente a "${slots.taskTitle}" nei tuoi piani.`,
    };
  }

  const planMatch = resolveCollectionTarget({
    items: plans,
    resolvedId: slots.resolvedTargetId,
    hint: slots.targetPlanHint,
    selectionIndex: slots.targetPlanHint ? slots.selectionIndex : undefined,
    contextualRef: slots.targetPlanHint ? slots.contextualRef : undefined,
    getLabel: (p) => p.title,
    getStatus: (p) => p.status,
    activeStatusValue: "active",
    pausedStatusValue: "paused",
    nounSingular: "piano",
    nounPlural: "piani",
  });

  if (planMatch.status === "not_found" || planMatch.status === "invalid_contextual_reference") {
    return planMatch;
  }
  if (planMatch.status === "ambiguous") {
    return {
      status: "ambiguous",
      missingField: "target_plan",
      options: planToOptions(planMatch.items),
      message: planMatch.message,
    };
  }

  const targetPlan = planMatch.item;
  if (targetPlan.tasks.length === 0) {
    return {
      status: "not_found",
      message: `Il piano "${targetPlan.title}" non contiene attività.`,
    };
  }

  if (slots.selectionIndex !== undefined && !slots.taskTitle) {
    const idx = slots.selectionIndex - 1;
    if (idx < 0 || idx >= targetPlan.tasks.length) {
      return {
        status: "invalid_contextual_reference",
        message: `Hai indicato l'attività ${slots.selectionIndex}, ma "${targetPlan.title}" ha solo ${targetPlan.tasks.length} attività.`,
      };
    }
    return { status: "unique", plan: targetPlan, task: targetPlan.tasks[idx] };
  }

  if (slots.taskTitle) {
    const matched = matchByHint(targetPlan.tasks, slots.taskTitle, (t) => t.title);
    if (matched.length === 0) {
      return {
        status: "not_found",
        message: `Non ho trovato l'attività "${slots.taskTitle}" nel piano "${targetPlan.title}".`,
      };
    }
    if (matched.length === 1) {
      return { status: "unique", plan: targetPlan, task: matched[0] };
    }
    return {
      status: "ambiguous",
      missingField: "target_task",
      options: matched.map((t, idx) => ({
        index: idx + 1,
        id: t.id,
        label: t.title,
        kind: "task",
        parentId: targetPlan.id,
        status: t.status,
      })),
      message: `Più attività di "${targetPlan.title}" corrispondono a "${slots.taskTitle}". Quale intendi?`,
    };
  }

  if (slots.contextualRef === "first") {
    return { status: "unique", plan: targetPlan, task: targetPlan.tasks[0] };
  }
  if (slots.contextualRef === "last") {
    return {
      status: "unique",
      plan: targetPlan,
      task: targetPlan.tasks[targetPlan.tasks.length - 1],
    };
  }

  if (targetPlan.tasks.length === 1) {
    return { status: "unique", plan: targetPlan, task: targetPlan.tasks[0] };
  }

  return {
    status: "ambiguous",
    missingField: "target_task",
    options: targetPlan.tasks.map((t, idx) => ({
      index: idx + 1,
      id: t.id,
      label: t.title,
      kind: "task",
      parentId: targetPlan.id,
      status: t.status,
    })),
    message: `Il piano "${targetPlan.title}" ha ${targetPlan.tasks.length} attività. Quale vuoi aggiornare?`,
  };
}

/**
 * Risolutore deterministico delle entità reali V2.1.
 * Opera esclusivamente in sola lettura sugli array GrowthGoal[] e PersonalPlan[] forniti in ingresso,
 * senza alcun effetto collaterale, scrittura o invenzione di ID/titoli.
 */
export function resolveConversationalEntities(
  input: ResolveConversationalEntitiesInput
): EntityResolutionOutcome {
  const { parsed, goals, plans, pendingClarification, recentContext } = input;
  const nowIso = input.nowIso ?? new Date().toISOString();
  const slots: ConversationalExtractedSlots = { ...parsed.slots };
  const intent = parsed.intent;

  // ==================== 1. INTENTI DI LETTURA ====================
  if (
    intent === "READ_GOALS" ||
    intent === "READ_PLANS" ||
    intent === "READ_PROGRESS_SUMMARY" ||
    intent === "READ_TIMELINE" ||
    intent === "READ_WEEKLY_REFLECTION"
  ) {
    const isSingleTargetContextualRef =
      slots.contextualRef === "recent" ||
      slots.contextualRef === "last" ||
      slots.contextualRef === "first" ||
      slots.contextualRef === "single_or_latest";

    if (
      intent === "READ_GOALS" &&
      (slots.targetGoalHint || slots.selectionIndex !== undefined || isSingleTargetContextualRef)
    ) {
      const match = resolveCollectionTarget({
        items: goals,
        recentEntityId: recentContext?.domain === "goal" ? recentContext.entityId : undefined,
        hint: slots.targetGoalHint,
        selectionIndex: slots.selectionIndex,
        contextualRef: slots.contextualRef,
        getLabel: (g) => g.title,
        getStatus: (g) => g.status,
        activeStatusValue: "attivo",
        pausedStatusValue: "in_pausa",
        nounSingular: "obiettivo",
        nounPlural: "obiettivi",
      });
      if (match.status === "not_found" || match.status === "invalid_contextual_reference") {
        return {
          status: match.status,
          intent,
          domain: parsed.domain,
          slots,
          message: match.message,
        };
      }
      if (match.status === "unique") {
        return {
          status: "resolved_read",
          intent,
          domain: parsed.domain,
          slots: {
            ...slots,
            resolvedTargetId: match.item.id,
          },
          target: { kind: "goal", goal: match.item },
          message: `Obiettivo "${match.item.title}" individuato per la consultazione.`,
        };
      }
    }

    if (
      intent === "READ_PLANS" &&
      (slots.targetPlanHint || slots.selectionIndex !== undefined || isSingleTargetContextualRef)
    ) {
      const match = resolveCollectionTarget({
        items: plans,
        recentEntityId: recentContext?.domain === "plan" ? recentContext.entityId : undefined,
        hint: slots.targetPlanHint,
        selectionIndex: slots.selectionIndex,
        contextualRef: slots.contextualRef,
        getLabel: (p) => p.title,
        getStatus: (p) => p.status,
        activeStatusValue: "active",
        pausedStatusValue: "paused",
        nounSingular: "piano",
        nounPlural: "piani",
      });
      if (match.status === "not_found" || match.status === "invalid_contextual_reference") {
        return {
          status: match.status,
          intent,
          domain: parsed.domain,
          slots,
          message: match.message,
        };
      }
      if (match.status === "unique") {
        return {
          status: "resolved_read",
          intent,
          domain: parsed.domain,
          slots: {
            ...slots,
            resolvedTargetId: match.item.id,
          },
          target: { kind: "plan", plan: match.item },
          message: `Piano "${match.item.title}" individuato per la consultazione.`,
        };
      }
    }

    return {
      status: "resolved_read",
      intent,
      domain: parsed.domain,
      slots,
      message: `Consultazione ${intent} pronta sui dati reali correnti.`,
    };
  }

  // ==================== 2. CREAZIONE OBIETTIVO / PIANO ====================
  if (intent === "CREATE_GOAL") {
    if (!slots.title?.trim()) {
      const clarificationQuestion = "Come vuoi chiamare il nuovo obiettivo?";
      return {
        status: "insufficient_parameters",
        intent,
        domain: "goal",
        slots,
        missingField: "goal_title",
        clarificationState: buildClarificationState({
          parsed,
          missingField: "goal_title",
          slots,
          previousClarification: pendingClarification,
          nowIso,
        }),
        clarificationQuestion,
        message: clarificationQuestion,
      };
    }
    return {
      status: "resolved_unique",
      intent,
      domain: "goal",
      slots,
      message: `Parametri pronti per proporre la creazione dell'obiettivo "${slots.title}".`,
    };
  }

  if (intent === "CREATE_PLAN") {
    if (!slots.title?.trim()) {
      const clarificationQuestion =
        "Qual è l'obiettivo o il tema del nuovo piano che vuoi creare?";
      return {
        status: "insufficient_parameters",
        intent,
        domain: "plan",
        slots,
        missingField: "plan_goal",
        clarificationState: buildClarificationState({
          parsed,
          missingField: "plan_goal",
          slots,
          previousClarification: pendingClarification,
          nowIso,
        }),
        clarificationQuestion,
        message: clarificationQuestion,
      };
    }
    return {
      status: "resolved_unique",
      intent,
      domain: "plan",
      slots,
      message: `Parametri pronti per proporre la creazione del piano "${slots.title}".`,
    };
  }

  // ==================== 3. PASSAGGI OBIETTIVI ====================
  if (intent === "TOGGLE_GOAL_STEP") {
    const stepRes = resolveGoalStep({ goals, slots });
    if (stepRes.status === "not_found" || stepRes.status === "invalid_contextual_reference") {
      return {
        status: stepRes.status,
        intent,
        domain: "goal",
        slots,
        message: stepRes.message,
      };
    }
    if (stepRes.status === "ambiguous") {
      const clarificationQuestion = `${stepRes.message}\n${formatOptionsList(stepRes.options)}`;
      return {
        status: "ambiguous",
        intent,
        domain: "goal",
        slots,
        candidates: stepRes.options,
        missingField: stepRes.missingField,
        clarificationState: buildClarificationState({
          parsed,
          missingField: stepRes.missingField,
          slots,
          options: stepRes.options,
          previousClarification: pendingClarification,
          nowIso,
        }),
        clarificationQuestion,
        message: clarificationQuestion,
      };
    }
    return {
      status: "resolved_unique",
      intent,
      domain: "goal",
      slots: {
        ...slots,
        resolvedTargetId: stepRes.goal.id,
        resolvedSubItemId: stepRes.step.id,
      },
      target: { kind: "goal_step", goal: stepRes.goal, step: stepRes.step },
      message: `Passaggio "${stepRes.step.title}" dell'obiettivo "${stepRes.goal.title}" individuato.`,
    };
  }

  // ==================== 4. OBIETTIVI (EDIT / STATUS / ADD_STEP / DELETE) ====================
  if (
    intent === "EDIT_GOAL" ||
    intent === "SET_GOAL_STATUS" ||
    intent === "ADD_GOAL_STEP" ||
    intent === "DELETE_GOAL"
  ) {
    if (
      intent === "DELETE_GOAL" &&
      !slots.resolvedTargetId &&
      !slots.targetGoalHint &&
      slots.selectionIndex === undefined &&
      BULK_DELETE_GOALS_RESOLVER_REGEX.test(
        stripQuotedSegmentsForCueCheck(parsed.effectiveInput || parsed.rawInput)
      )
    ) {
      return {
        status: "invalid_contextual_reference",
        intent,
        domain: "goal",
        slots,
        message:
          "Non è possibile eliminare più obiettivi in una sola volta. Gli obiettivi possono essere eliminati solo uno alla volta: indica quale obiettivo specifico desideri rimuovere.",
      };
    }

    const isDeleteGoal = intent === "DELETE_GOAL";
    const deleteRecentExpired =
      isDeleteGoal && isRecentDeleteContextExpired(recentContext, nowIso);
    const validRecentGoalId =
      recentContext?.domain === "goal" && !deleteRecentExpired
        ? recentContext.entityId
        : undefined;

    let inlineQuantitativeGoal: GrowthGoal | undefined;
    let inlineQuantitativeNewTitle: string | undefined;

    if (
      intent === "EDIT_GOAL" &&
      !slots.resolvedTargetId &&
      slots.targetGoalHint &&
      !slots.newTitle?.trim() &&
      !slots.newDescription?.trim() &&
      goals.length > 0
    ) {
      const normHint = normalizeText(slots.targetGoalHint);
      const exactExisting = goals.filter((g) => normalizeText(g.title) === normHint);
      // Corrispondenza esatta ha sempre la precedenza assoluta
      if (exactExisting.length === 0) {
        const hintMetric = extractGoalMetricSignature(slots.targetGoalHint);
        if (hintMetric && hintMetric.activityKey) {
          const sameFullBase = goals.filter((g) => {
            const gm = extractGoalMetricSignature(g.title);
            return gm !== null && gm.fullBaseKey === hintMetric.fullBaseKey;
          });
          const candidates =
            sameFullBase.length > 0
              ? sameFullBase
              : !hintMetric.cadence
                ? goals.filter((g) => {
                    const gm = extractGoalMetricSignature(g.title);
                    return gm !== null && gm.activityUnitKey === hintMetric.activityUnitKey;
                  })
                : [];

          if (candidates.length > 1) {
            const options = goalToOptions(candidates);
            const clarificationQuestion = `Ho trovato più obiettivi compatibili con "${slots.targetGoalHint}". Quale desideri modificare?\n${formatOptionsList(options)}`;
            return {
              status: "ambiguous",
              intent,
              domain: "goal",
              slots,
              candidates: options,
              missingField: "target_goal",
              clarificationState: buildClarificationState({
                parsed,
                missingField: "target_goal",
                slots,
                options,
                previousClarification: pendingClarification,
                nowIso,
              }),
              clarificationQuestion,
              message: clarificationQuestion,
            };
          }

          if (candidates.length === 1) {
            const matchedGoal = candidates[0];
            const gm = extractGoalMetricSignature(matchedGoal.title)!;
            if (gm.numericValue !== hintMetric.numericValue) {
              inlineQuantitativeGoal = matchedGoal;
              inlineQuantitativeNewTitle = composeGoalTitleFromEditCandidate(
                matchedGoal.title,
                hintMetric.rawWithCadence
              );
            }
          }
        }
      }
    }

    const goalMatch: MatchOutcome<GrowthGoal> = inlineQuantitativeGoal
      ? { status: "unique", item: inlineQuantitativeGoal }
      : resolveCollectionTarget({
          items: goals,
          resolvedId: slots.resolvedTargetId,
          recentEntityId: validRecentGoalId,
          hint: slots.targetGoalHint,
          selectionIndex: slots.selectionIndex,
          contextualRef: slots.contextualRef,
          requireExplicitRecentContext: isDeleteGoal,
          recentContextExpired: deleteRecentExpired,
          strictDeleteMatch: isDeleteGoal,
          getLabel: (g) => g.title,
          getStatus: (g) => g.status,
          activeStatusValue: "attivo",
          pausedStatusValue: "in_pausa",
          nounSingular: "obiettivo",
          nounPlural: "obiettivi",
        });

    if (
      goalMatch.status === "not_found" ||
      goalMatch.status === "invalid_contextual_reference"
    ) {
      return {
        status: goalMatch.status,
        intent,
        domain: "goal",
        slots,
        message: goalMatch.message,
      };
    }

    if (goalMatch.status === "ambiguous") {
      const options = goalToOptions(goalMatch.items);
      const clarificationQuestion = `${goalMatch.message}\n${formatOptionsList(options)}`;
      return {
        status: "ambiguous",
        intent,
        domain: "goal",
        slots,
        candidates: options,
        missingField: "target_goal",
        clarificationState: buildClarificationState({
          parsed,
          missingField: "target_goal",
          slots,
          options,
          previousClarification: pendingClarification,
          nowIso,
        }),
        clarificationQuestion,
        message: clarificationQuestion,
      };
    }

    const goal = goalMatch.item;
    const nextSlots: ConversationalExtractedSlots = {
      ...slots,
      resolvedTargetId: goal.id,
      targetGoalHint: goal.title,
      ...(inlineQuantitativeNewTitle ? { newTitle: inlineQuantitativeNewTitle } : {}),
    };

    if (intent === "ADD_GOAL_STEP" && !nextSlots.stepTitle?.trim()) {
      const clarificationQuestion = `Quale nuovo passaggio vuoi aggiungere all'obiettivo "${goal.title}"?`;
      return {
        status: "insufficient_parameters",
        intent,
        domain: "goal",
        slots: nextSlots,
        target: { kind: "goal", goal },
        missingField: "step_title",
        clarificationState: buildClarificationState({
          parsed,
          missingField: "step_title",
          slots: nextSlots,
          previousClarification: pendingClarification,
          nowIso,
        }),
        clarificationQuestion,
        message: clarificationQuestion,
      };
    }

    if (intent === "EDIT_GOAL") {
      let hadSameValueNoOp = false;
      const declaredFrom = extractDeclaredFromValue(parsed.rawInput || parsed.effectiveInput);
      if (declaredFrom && nextSlots.newTitle?.trim()) {
        const currentMetric = extractGoalMetricSignature(goal.title);
        if (!currentMetric || currentMetric.numericValue !== declaredFrom.numericValue) {
          const clarificationQuestion = currentMetric
            ? `Il valore attuale dell'obiettivo "${goal.title}" è ${currentMetric.rawValue}, non ${declaredFrom.rawValue}. Quale nuovo valore vuoi impostare esattamente?`
            : `Non ho trovato il valore ${declaredFrom.rawValue} nell'obiettivo "${goal.title}". Come vuoi modificarlo esattamente?`;
          const mismatchSlots: ConversationalExtractedSlots = { ...nextSlots };
          delete mismatchSlots.newTitle;
          return {
            status: "insufficient_parameters",
            intent,
            domain: "goal",
            slots: mismatchSlots,
            target: { kind: "goal", goal },
            missingField: "edit_changes",
            clarificationState: buildClarificationState({
              parsed,
              missingField: "edit_changes",
              slots: mismatchSlots,
              previousClarification: pendingClarification,
              nowIso,
            }),
            clarificationQuestion,
            message: clarificationQuestion,
          };
        }
      }

      if (nextSlots.newTitle?.trim()) {
        const composedTitle = composeGoalTitleFromEditCandidate(
          goal.title,
          nextSlots.newTitle.trim()
        );
        if (composedTitle === goal.title.trim()) {
          delete nextSlots.newTitle;
          hadSameValueNoOp = true;
        } else {
          nextSlots.newTitle = composedTitle;
        }
      }
      if (
        nextSlots.newDescription !== undefined &&
        nextSlots.newDescription.trim() === (goal.description ?? "").trim()
      ) {
        delete nextSlots.newDescription;
        hadSameValueNoOp = true;
      }

      if (!nextSlots.newTitle?.trim() && !nextSlots.newDescription?.trim()) {
        const clarificationQuestion = hadSameValueNoOp
          ? `Il valore indicato coincide già con quello attuale dell'obiettivo "${goal.title}". Quale nuovo titolo o nuova descrizione vuoi impostare?`
          : `Come vuoi modificare l'obiettivo "${goal.title}" (nuovo titolo o nuova descrizione)?`;
        return {
          status: "insufficient_parameters",
          intent,
          domain: "goal",
          slots: nextSlots,
          target: { kind: "goal", goal },
          missingField: "edit_changes",
          clarificationState: buildClarificationState({
            parsed,
            missingField: "edit_changes",
            slots: nextSlots,
            previousClarification: pendingClarification,
            nowIso,
          }),
          clarificationQuestion,
          message: clarificationQuestion,
        };
      }
    }

    if (intent === "SET_GOAL_STATUS" && !nextSlots.goalStatus) {
      const clarificationQuestion = `In quale stato vuoi impostare l'obiettivo "${goal.title}" (attivo, in pausa o completato)?`;
      return {
        status: "insufficient_parameters",
        intent,
        domain: "goal",
        slots: nextSlots,
        target: { kind: "goal", goal },
        missingField: "goal_status",
        clarificationState: buildClarificationState({
          parsed,
          missingField: "goal_status",
          slots: nextSlots,
          previousClarification: pendingClarification,
          nowIso,
        }),
        clarificationQuestion,
        message: clarificationQuestion,
      };
    }

    return {
      status: "resolved_unique",
      intent,
      domain: "goal",
      slots: nextSlots,
      target: { kind: "goal", goal },
      message: `Obiettivo "${goal.title}" individuato in modo univoco.`,
    };
  }

  // ==================== 5. ATTIVITÀ DEI PIANI ====================
  if (intent === "TRANSITION_PLAN_TASK") {
    const taskRes = resolvePlanTask({ plans, slots });
    if (taskRes.status === "not_found" || taskRes.status === "invalid_contextual_reference") {
      return {
        status: taskRes.status,
        intent,
        domain: "plan",
        slots,
        message: taskRes.message,
      };
    }
    if (taskRes.status === "ambiguous") {
      const clarificationQuestion = `${taskRes.message}\n${formatOptionsList(taskRes.options)}`;
      return {
        status: "ambiguous",
        intent,
        domain: "plan",
        slots,
        candidates: taskRes.options,
        missingField: taskRes.missingField,
        clarificationState: buildClarificationState({
          parsed,
          missingField: taskRes.missingField,
          slots,
          options: taskRes.options,
          previousClarification: pendingClarification,
          nowIso,
        }),
        clarificationQuestion,
        message: clarificationQuestion,
      };
    }

    const nextSlots: ConversationalExtractedSlots = {
      ...slots,
      resolvedTargetId: taskRes.plan.id,
      resolvedSubItemId: taskRes.task.id,
    };

    if (!nextSlots.taskStatus) {
      const clarificationQuestion = `In quale stato vuoi impostare l'attività "${taskRes.task.title}" del piano "${taskRes.plan.title}"?`;
      return {
        status: "insufficient_parameters",
        intent,
        domain: "plan",
        slots: nextSlots,
        target: { kind: "plan_task", plan: taskRes.plan, task: taskRes.task },
        missingField: "task_status",
        clarificationState: buildClarificationState({
          parsed,
          missingField: "task_status",
          slots: nextSlots,
          previousClarification: pendingClarification,
          nowIso,
        }),
        clarificationQuestion,
        message: clarificationQuestion,
      };
    }

    return {
      status: "resolved_unique",
      intent,
      domain: "plan",
      slots: nextSlots,
      target: { kind: "plan_task", plan: taskRes.plan, task: taskRes.task },
      message: `Attività "${taskRes.task.title}" del piano "${taskRes.plan.title}" individuata.`,
    };
  }

  // ==================== 6. PIANI (EDIT / PAUSE / RECALCULATE / DELETE) ====================
  // Per TOGGLE_PLAN_PAUSE con più piani e senza hint esplicito, filtriamo per stato compatibile quando richiesto pause/resume
  let planPool: ReadonlyArray<PersonalPlan> = plans;
  if (
    intent === "TOGGLE_PLAN_PAUSE" &&
    !slots.resolvedTargetId &&
    !slots.targetPlanHint &&
    slots.selectionIndex === undefined &&
    plans.length > 0
  ) {
    if (slots.planPauseAction === "pause") {
      const pausable = plans.filter((p) => p.status === "active");
      if (pausable.length === 0) {
        return {
          status: "invalid_contextual_reference",
          intent,
          domain: "plan",
          slots,
          message: "Non risultano piani attivi da mettere in pausa.",
        };
      }
      planPool = pausable;
    } else if (slots.planPauseAction === "resume") {
      const resumable = plans.filter((p) => p.status === "paused");
      if (resumable.length === 0) {
        return {
          status: "invalid_contextual_reference",
          intent,
          domain: "plan",
          slots,
          message: "Non risultano piani in pausa da riprendere.",
        };
      }
      planPool = resumable;
    }
  }

  const planMatch = resolveCollectionTarget({
    items: planPool,
    resolvedId: slots.resolvedTargetId,
    recentEntityId: recentContext?.domain === "plan" ? recentContext.entityId : undefined,
    hint: slots.targetPlanHint,
    selectionIndex: slots.selectionIndex,
    contextualRef: slots.contextualRef,
    getLabel: (p) => p.title,
    getStatus: (p) => p.status,
    activeStatusValue: "active",
    pausedStatusValue: "paused",
    nounSingular: "piano",
    nounPlural: "piani",
  });

  if (
    planMatch.status === "not_found" ||
    planMatch.status === "invalid_contextual_reference"
  ) {
    return {
      status: planMatch.status,
      intent,
      domain: "plan",
      slots,
      message: planMatch.message,
    };
  }

  if (planMatch.status === "ambiguous") {
    const options = planToOptions(planMatch.items);
    const clarificationQuestion = `${planMatch.message}\n${formatOptionsList(options)}`;
    return {
      status: "ambiguous",
      intent,
      domain: "plan",
      slots,
      candidates: options,
      missingField: "target_plan",
      clarificationState: buildClarificationState({
        parsed,
        missingField: "target_plan",
        slots,
        options,
        previousClarification: pendingClarification,
        nowIso,
      }),
      clarificationQuestion,
      message: clarificationQuestion,
    };
  }

  const plan = planMatch.item;
  const nextSlots: ConversationalExtractedSlots = {
    ...slots,
    resolvedTargetId: plan.id,
    targetPlanHint: plan.title,
  };

  if (
    intent === "EDIT_PLAN" &&
    !nextSlots.newTitle?.trim() &&
    !nextSlots.newDescription?.trim() &&
    nextSlots.dailyMinutesLimit === undefined
  ) {
    const clarificationQuestion = `Cosa vuoi modificare nel piano "${plan.title}" (titolo, risultato desiderato o minuti giornalieri)?`;
    return {
      status: "insufficient_parameters",
      intent,
      domain: "plan",
      slots: nextSlots,
      target: { kind: "plan", plan },
      missingField: "edit_changes",
      clarificationState: buildClarificationState({
        parsed,
        missingField: "edit_changes",
        slots: nextSlots,
        previousClarification: pendingClarification,
        nowIso,
      }),
      clarificationQuestion,
      message: clarificationQuestion,
    };
  }

  return {
    status: "resolved_unique",
    intent,
    domain: "plan",
    slots: nextSlots,
    target: { kind: "plan", plan },
    message: `Piano "${plan.title}" individuato in modo univoco.`,
  };
}
