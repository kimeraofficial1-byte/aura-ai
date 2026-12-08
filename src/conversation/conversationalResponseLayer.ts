import type { ChatCognitiveRouteOutcome } from "../cognitive/chatBridge";
import type { CognitiveIntent, CognitiveResult } from "../cognitive/types";
import type { GrowthGoal } from "../growth/types";
import type { AdaptiveMission } from "../missions/types";
import type { OrchestrationRun, OrchestrationStep } from "../orchestration/types";
import type { PersonalPlan } from "../planning/types";
import type { ProactiveSuggestion } from "../proactive/types";

export interface ConversationalResponseInput {
  result: CognitiveResult;
  mode?: ChatCognitiveRouteOutcome["mode"];
  userInput?: string;
  previousAssistantMessages?: ReadonlyArray<string>;
}

const TECHNICAL_JARGON_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  { pattern: /\bPersonal Growth Engine(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bPlanning Engine(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bAdaptive Mission Engine(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bMission Engine(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bMemory Engine(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bEmotional Intelligence Engine(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bContext Integration Engine(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bReasoning Engine(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bProactive Engine(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bSafety Engine(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bCognitive Coordinator(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bOrchestration Engine(?:\s+V\d+(?:\.\d+)?)?\s*:?\s*/gi, replacement: "" },
  { pattern: /\bBoot Protection Gate\b[^.]*\.?/gi, replacement: "controllo di sicurezza dell'archivio" },
  { pattern: /\bprotection_(?:unknown|unavailable|corrupted)\b/gi, replacement: "archivio non verificato" },
  { pattern: /\bDataRepository\b/gi, replacement: "archivio personale" },
  { pattern: /\b(?:planning|growth|mission|memory|emotion|context|reasoning)_engine\b/gi, replacement: "modulo interno" },
  { pattern: /\s*\(nessuna modifica effettuata\)/gi, replacement: "" },
  { pattern: /\s*\(nessuna creazione automatica\)/gi, replacement: "" },
  { pattern: /\s*\(nessuna rigenerazione eseguita\)/gi, replacement: "" },
];

export function stripTechnicalEngineJargon(text: string): string {
  let cleaned = text;
  for (const { pattern, replacement } of TECHNICAL_JARGON_PATTERNS) {
    cleaned = cleaned.replace(pattern, replacement);
  }
  return cleaned
    .replace(/\s+\./g, ".")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function normalizeComparableText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatPlanStatus(status: PersonalPlan["status"]): string {
  switch (status) {
    case "active":
      return "in corso";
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

function formatGoalStatus(status: GrowthGoal["status"]): string {
  switch (status) {
    case "attivo":
      return "in corso";
    case "in_pausa":
      return "in pausa";
    case "completato":
      return "completato";
    default:
      return "salvato";
  }
}

function formatMissionStatus(status: AdaptiveMission["status"]): string {
  switch (status) {
    case "proposta":
      return "proposta";
    case "accettata":
      return "attiva";
    case "completata":
      return "completata";
    case "rifiutata":
      return "rifiutata";
    case "annullata":
      return "annullata";
    default:
      return "salvata";
  }
}

function extractPlansFromStep(step: OrchestrationStep | undefined): PersonalPlan[] | null {
  const data = step?.result?.data;
  if (!data || typeof data !== "object") return null;
  const plans = (data as { plans?: unknown }).plans;
  return Array.isArray(plans) ? (plans as PersonalPlan[]) : null;
}

function extractGoalsFromStep(step: OrchestrationStep | undefined): GrowthGoal[] | null {
  const data = step?.result?.data;
  if (!data || typeof data !== "object") return null;
  const goals = (data as { goals?: unknown }).goals;
  return Array.isArray(goals) ? (goals as GrowthGoal[]) : null;
}

function extractMissionsFromStep(step: OrchestrationStep | undefined): AdaptiveMission[] | null {
  const data = step?.result?.data;
  if (!data || typeof data !== "object") return null;
  const missions = (data as { missions?: unknown }).missions;
  return Array.isArray(missions) ? (missions as AdaptiveMission[]) : null;
}

function extractMemorySummaryFromStep(step: OrchestrationStep | undefined): string | null {
  const data = step?.result?.data;
  if (!data || typeof data !== "object") return null;
  const summary = (data as { summary?: unknown }).summary;
  return typeof summary === "string" ? summary.trim() : null;
}

function isProgressFocusedRequest(text: string): boolean {
  return /\bprogress[oi]\b/i.test(text);
}

function isConsentDeniedStep(step: OrchestrationStep): boolean {
  const err = `${step.error ?? ""} ${step.result?.error ?? ""} ${step.result?.summary ?? ""}`;
  return /consenso.*non attivo|accesso alla memoria negato/i.test(err);
}

function isBootGateOrStorageErrorText(text: string): boolean {
  return /boot protection gate|protection_(?:unknown|unavailable|corrupted)|archivio non verificato|storage/i.test(
    text
  );
}

function isNotFoundText(text: string): boolean {
  return /\bnon trovat[oaie]\b/i.test(text);
}

function formatPlansList(plans: ReadonlyArray<PersonalPlan>): string {
  const lines = plans.slice(0, 5).map((plan) => {
    const statusLabel = formatPlanStatus(plan.status);
    if (Array.isArray(plan.tasks) && plan.tasks.length > 0) {
      const doneCount = plan.tasks.filter((t) => t.status === "completed").length;
      return `• ${plan.title} (${statusLabel}, ${doneCount}/${plan.tasks.length} attività completate)`;
    }
    return `• ${plan.title} (${statusLabel})`;
  });
  if (plans.length > 5) {
    lines.push(`• ...e altri ${plans.length - 5} piani salvati`);
  }
  return lines.join("\n");
}

function formatGoalsList(goals: ReadonlyArray<GrowthGoal>): string {
  const lines = goals.slice(0, 5).map((goal) => {
    const statusLabel = formatGoalStatus(goal.status);
    if (Array.isArray(goal.steps) && goal.steps.length > 0) {
      const doneSteps = goal.steps.filter((s) => s.done).length;
      return `• ${goal.title} (${statusLabel}, ${doneSteps}/${goal.steps.length} passaggi completati)`;
    }
    return `• ${goal.title} (${statusLabel})`;
  });
  if (goals.length > 5) {
    lines.push(`• ...e altri ${goals.length - 5} obiettivi salvati`);
  }
  return lines.join("\n");
}

function formatMissionsList(missions: ReadonlyArray<AdaptiveMission>): string {
  const lines = missions.slice(0, 5).map((mission) => {
    const statusLabel = formatMissionStatus(mission.status);
    return `• ${mission.title} (${statusLabel})`;
  });
  if (missions.length > 5) {
    lines.push(`• ...e altre ${missions.length - 5} missioni salvate`);
  }
  return lines.join("\n");
}

function formatReadDomainResponse(params: {
  result: CognitiveResult;
  orchestration?: OrchestrationRun;
  userInput: string;
}): string {
  const { result, orchestration, userInput } = params;
  const steps = orchestration?.steps ?? [];
  const rawSummary = orchestration?.finalSummary ?? result.summary ?? "";
  const combinedQueryText = `${userInput} ${orchestration?.request ?? ""}`.trim();
  const wantsProgress = isProgressFocusedRequest(combinedQueryText);

  const planStep = steps.find((s) => s.toolId === "planning_engine");
  const growthStep = steps.find((s) => s.toolId === "growth_engine");
  const missionStep = steps.find((s) => s.toolId === "mission_engine");
  const memoryStep = steps.find((s) => s.toolId === "memory_engine");

  const nonMemoryFailedOrBlockedSteps = steps.filter(
    (s) =>
      s.toolId !== "memory_engine" &&
      (s.status === "failed" ||
        s.status === "blocked" ||
        s.status === "cancelled" ||
        s.result?.verified === false)
  );
  const completedSteps = steps.filter(
    (s) => s.status === "completed" && s.result?.verified !== false
  );

  // Se la lettura è fallita completamente o bloccata su tutti gli strumenti interrogati -> Errore chiaro (Caso E)
  if (
    steps.length > 0 &&
    completedSteps.length === 0 &&
    nonMemoryFailedOrBlockedSteps.length > 0
  ) {
    const combinedErrors = [
      ...result.errors.map((e) => e.message),
      ...(orchestration?.errors ?? []),
      ...nonMemoryFailedOrBlockedSteps.map((s) => s.error ?? s.result?.summary ?? ""),
    ].join(" ");
    if (isBootGateOrStorageErrorText(combinedErrors)) {
      return "Al momento non è stato possibile accedere in sicurezza alle informazioni salvate. Riprova tra qualche istante.";
    }
    return "Non è stato possibile recuperare le informazioni richieste in questo momento. Puoi riprovare tra poco.";
  }

  // Se l'unico step era Memory Engine ed è stato bloccato per consenso OFF
  if (steps.length > 0 && completedSteps.length === 0 && memoryStep && isConsentDeniedStep(memoryStep)) {
    return "La memoria personale non è attiva al momento, quindi non posso accedere ai tuoi ricordi. Se vuoi attivarla, puoi gestire il consenso dalle impostazioni quando preferisci.";
  }

  // Rilevamento domini interrogati (da step reali oppure da fallback sul testo tecnico)
  const askedPlans =
    Boolean(planStep) ||
    (!steps.length && /nessun piano esistente|recuperati \d+ piani|planning engine/i.test(rawSummary));
  const askedGoals =
    Boolean(growthStep) ||
    (!steps.length &&
      /nessun obiettivo di crescita|recuperati \d+ obiettivi di crescita|personal growth engine/i.test(
        rawSummary
      ));
  const askedMissions =
    Boolean(missionStep) ||
    (!steps.length &&
      /nessuna missione esistente|recuperate \d+ missioni|adaptive mission engine|mission engine/i.test(
        rawSummary
      ));
  const askedMemory =
    Boolean(memoryStep) ||
    (!steps.length && /riepilogo memoria|memoria vuota|memory engine/i.test(rawSummary));

  const plans =
    extractPlansFromStep(planStep) ??
    (askedPlans ? result.data?.operational?.plans ?? [] : []);
  const goals =
    extractGoalsFromStep(growthStep) ??
    (askedGoals ? result.data?.operational?.growthGoals ?? [] : []);
  const missions =
    extractMissionsFromStep(missionStep) ??
    (askedMissions ? result.data?.operational?.missions ?? [] : []);
  const memorySummary = extractMemorySummaryFromStep(memoryStep);

  const requestedCount =
    Number(askedPlans) + Number(askedGoals) + Number(askedMissions) + Number(askedMemory);

  // Singolo dominio con risposte canoniche chiare per i casi vuoti (Casi A, B, C)
  if (requestedCount <= 1) {
    if (askedGoals) {
      if (goals.length === 0) {
        if (wantsProgress) {
          return "Non risultano ancora progressi registrati. Possiamo iniziare a monitorare i tuoi progressi quando vorrai.";
        }
        return "Al momento non risultano obiettivi salvati. Se vuoi, possiamo definirne uno insieme.";
      }
      const header = wantsProgress
        ? goals.length === 1
          ? "Ecco i progressi registrati sul tuo obiettivo:"
          : "Ecco i progressi registrati sui tuoi obiettivi:"
        : goals.length === 1
        ? "Ecco il tuo obiettivo salvato:"
        : "Ecco i tuoi obiettivi salvati:";
      return `${header}\n${formatGoalsList(goals)}\n\nSe vuoi, possiamo aggiornarne lo stato o aggiungere un nuovo passaggio.`;
    }

    if (askedPlans) {
      if (plans.length === 0) {
        return "Al momento non hai piani salvati. Possiamo crearne uno insieme, partendo dalle tue esigenze.";
      }
      const header =
        plans.length === 1 ? "Ecco il tuo piano salvato:" : "Ecco i tuoi piani salvati:";
      return `${header}\n${formatPlansList(plans)}\n\nSe vuoi, possiamo rivedere insieme i prossimi passaggi.`;
    }

    if (askedMissions) {
      if (missions.length === 0) {
        return "Al momento non risultano missioni salvate. Se vuoi, possiamo pensare insieme a un piccolo passo adatto a oggi.";
      }
      const header =
        missions.length === 1
          ? "Ecco la tua missione attuale:"
          : "Ecco le tue missioni attuali:";
      return `${header}\n${formatMissionsList(missions)}\n\nVuoi concentrarti su una di queste missioni adesso?`;
    }

    if (askedMemory) {
      if (memoryStep && isConsentDeniedStep(memoryStep)) {
        return "La memoria personale non è attiva al momento, quindi non posso accedere ai tuoi ricordi. Se vuoi, puoi gestire il consenso dalle impostazioni quando preferisci.";
      }
      if (!memorySummary) {
        return "Al momento non ci sono ricordi salvati nella tua memoria personale. Puoi decidere liberamente cosa salvare o mantenere privato.";
      }
      return `Ecco ciò che risulta nella tua memoria personale:\n${memorySummary}`;
    }
  }

  // Richiesta multi-dominio (es. piani + missioni + obiettivi)
  const sections: string[] = [];
  if (askedPlans) {
    sections.push(
      plans.length === 0
        ? "Piani: al momento non hai piani salvati."
        : `Piani salvati:\n${formatPlansList(plans)}`
    );
  }
  if (askedGoals) {
    if (goals.length === 0) {
      sections.push(
        wantsProgress
          ? "Progressi: non risultano ancora progressi registrati."
          : "Obiettivi: al momento non risultano obiettivi salvati."
      );
    } else {
      sections.push(
        `${wantsProgress ? "Progressi sugli obiettivi" : "Obiettivi salvati"}:\n${formatGoalsList(
          goals
        )}`
      );
    }
  }
  if (askedMissions) {
    sections.push(
      missions.length === 0
        ? "Missioni: al momento non risultano missioni salvate."
        : `Missioni attuali:\n${formatMissionsList(missions)}`
    );
  }
  if (askedMemory) {
    if (memoryStep && isConsentDeniedStep(memoryStep)) {
      sections.push("Memoria personale: non attiva al momento (consenso disattivato).");
    } else if (!memorySummary) {
      sections.push("Memoria personale: al momento non ci sono elementi salvati.");
    } else {
      sections.push(`Memoria personale:\n${memorySummary}`);
    }
  }

  if (nonMemoryFailedOrBlockedSteps.length > 0) {
    sections.push(
      "Nota: una parte delle informazioni non è stata recuperata per un problema temporaneo."
    );
  }

  if (sections.length > 0) {
    const anyDataPresent =
      plans.length > 0 || goals.length > 0 || missions.length > 0 || Boolean(memorySummary);
    const closing = anyDataPresent
      ? "Da quale di questi elementi vuoi partire?"
      : "Se vuoi, possiamo iniziare creando un primo obiettivo o un piano semplice insieme.";
    return `${sections.join("\n\n")}\n\n${closing}`;
  }

  const sanitizedFallback = stripTechnicalEngineJargon(rawSummary);
  return (
    sanitizedFallback ||
    "Al momento non risultano informazioni salvate per questa richiesta. Se vuoi, possiamo iniziare insieme."
  );
}

function formatAnalyzeResponse(result: CognitiveResult): string {
  if (result.data?.proactive?.safetyBlocked) {
    return (
      result.safetyReply ??
      "In questo momento la priorità è il tuo supporto immediato. Se hai bisogno di aiuto urgente, contatta il 112."
    );
  }

  const suggestions: ProactiveSuggestion[] = result.data?.proactive?.suggestions ?? [];
  if (suggestions.length === 0) {
    return "Ho esaminato la tua situazione attuale e non emergono urgenze o blocchi particolari. Se vuoi, possiamo concentrarci su un obiettivo o un piccolo passo per oggi.";
  }

  const formattedItems = suggestions.slice(0, 3).map((item) => {
    const cleanTitle = stripTechnicalEngineJargon(item.title);
    const cleanAction = stripTechnicalEngineJargon(item.proposedAction);
    return `• ${cleanTitle}: ${cleanAction}`;
  });

  return `Ho dato un'occhiata ai tuoi dati attuali. Ecco ${
    formattedItems.length === 1
      ? "uno spunto utile su cui potresti concentrarti"
      : "alcuni spunti utili su cui potresti concentrarti"
  }:\n${formattedItems.join("\n")}\n\nVuoi approfondire uno di questi punti insieme?`;
}

function extractMutationTitleFromRun(
  intent: CognitiveIntent,
  orchestration?: OrchestrationRun
): string | null {
  const steps = orchestration?.steps ?? [];
  for (const step of steps) {
    const data = step.result?.data;
    if (data && typeof data === "object" && "title" in data) {
      const title = (data as { title?: unknown }).title;
      if (typeof title === "string" && title.trim()) {
        return title.trim();
      }
    }
  }

  const summary = orchestration?.finalSummary ?? "";
  const match = summary.match(/"([^"]+)"/);
  if (match && match[1]) {
    if (intent === "DELETE" && /^plan-|^goal-|^mission-/i.test(match[1])) {
      return null;
    }
    return match[1].trim();
  }
  return null;
}

function formatCompletedMutationResponse(
  result: CognitiveResult,
  orchestration?: OrchestrationRun
): string {
  const steps = orchestration?.steps ?? [];

  // Caso F / Caso E: verifica rigorosa che nessun passaggio richiesto sia fallito, bloccato o non verificato
  const failedOrBlocked = steps.filter(
    (s) =>
      s.status === "failed" ||
      s.status === "blocked" ||
      s.status === "cancelled" ||
      s.result?.verified === false
  );

  const mutatingSteps = steps.filter(
    (s) => s.operation === "CREATE" || s.operation === "UPDATE" || s.operation === "DELETE"
  );

  if (
    !result.verified ||
    (orchestration && orchestration.status !== "completed") ||
    (mutatingSteps.length > 0 && mutatingSteps.every((s) => s.status !== "completed")) ||
    (steps.length > 0 && failedOrBlocked.length === steps.length)
  ) {
    const diagnosticText = [
      result.summary,
      orchestration?.finalSummary ?? "",
      ...result.errors.map((e) => e.message),
      ...failedOrBlocked.map((s) => s.error ?? s.result?.summary ?? ""),
    ].join(" ");

    if (isNotFoundText(diagnosticText)) {
      return "Non ho trovato l'elemento indicato nell'archivio, quindi non è stata effettuata alcuna modifica. Puoi verificare i dati salvati e riprovare.";
    }
    return "Non è stato possibile completare l'operazione richiesta, quindi nessuna modifica è stata applicata. Puoi riprovare tra poco.";
  }

  const title = extractMutationTitleFromRun(result.intent, orchestration);

  if (result.intent === "PLAN" || result.intent === "CREATE") {
    const missionCreated = steps.some(
      (s) => s.toolId === "mission_engine" && s.operation === "CREATE" && s.status === "completed"
    );
    const planCreated = steps.some(
      (s) => s.toolId === "planning_engine" && s.operation === "CREATE" && s.status === "completed"
    );

    if (planCreated && title) {
      return `Ho creato e salvato il piano "${title}". Se vuoi, possiamo rivedere insieme da quale attività iniziare.`;
    }
    if (missionCreated && !planCreated) {
      return "Ho preparato nuove micro-missioni adatte al tuo momento. Vuoi scegliere insieme da quale partire?";
    }
    return title
      ? `Ho creato e salvato "${title}" come richiesto. Vuoi proseguire da qui?`
      : "Ho completato la creazione richiesta e salvato tutto nell'archivio.";
  }

  if (result.intent === "UPDATE") {
    return title
      ? `Ho aggiornato "${title}" come richiesto. I cambiamenti sono già salvati.`
      : "Ho applicato l'aggiornamento richiesto. I tuoi dati sono già stati salvati.";
  }

  if (result.intent === "DELETE") {
    return title
      ? `Ho eliminato "${title}" come hai confermato.`
      : "Ho completato l'eliminazione come hai confermato. I tuoi dati sono stati aggiornati.";
  }

  const sanitized = stripTechnicalEngineJargon(orchestration?.finalSummary ?? result.summary);
  return sanitized || "Operazione completata.";
}

function formatFailureResponse(result: CognitiveResult, orchestration?: OrchestrationRun): string {
  const combinedErrors = [
    result.summary,
    orchestration?.finalSummary ?? "",
    ...result.errors.map((e) => e.message),
    ...(orchestration?.errors ?? []),
    ...(orchestration?.steps ?? []).map((s) => s.error ?? s.result?.summary ?? ""),
  ].join(" ");

  if (isNotFoundText(combinedErrors)) {
    return "Non ho trovato l'elemento indicato nell'archivio, quindi non è stata effettuata alcuna modifica. Puoi controllare i dati salvati e riprovare.";
  }

  if (
    orchestration?.steps.length &&
    orchestration.steps.every((s) => s.toolId === "memory_engine" && isConsentDeniedStep(s))
  ) {
    return "La memoria personale è disattivata al momento, quindi non posso accedere ai tuoi ricordi. Se vuoi, puoi gestire il consenso dalle impostazioni.";
  }

  if (isBootGateOrStorageErrorText(combinedErrors)) {
    return "Al momento non è stato possibile accedere in sicurezza ai tuoi dati salvati. Riprova tra qualche istante.";
  }

  if (result.intent === "READ" || result.intent === "ANALYZE") {
    return "Non è stato possibile recuperare le informazioni richieste in questo momento. Puoi riprovare tra poco.";
  }

  return "Non è stato possibile completare l'operazione richiesta, quindi non sono state applicate modifiche. Puoi riprovare tra poco.";
}

function applyAntiRepetition(
  candidate: string,
  previousAssistantMessages?: ReadonlyArray<string>
): string {
  if (!previousAssistantMessages || previousAssistantMessages.length === 0) {
    return candidate;
  }

  const normalizedCandidate = normalizeComparableText(candidate);
  if (!normalizedCandidate) return candidate;

  const recentAssistant = previousAssistantMessages.slice(-4);
  const lastAssistant = recentAssistant[recentAssistant.length - 1] ?? "";
  const normalizedLast = normalizeComparableText(lastAssistant);
  const seenRecently = recentAssistant.some(
    (msg) => normalizeComparableText(msg) === normalizedCandidate
  );

  if (!seenRecently && normalizedLast !== normalizedCandidate) {
    return candidate;
  }

  if (candidate.includes("non risultano obiettivi salvati")) {
    return "Come poco fa, non risultano ancora obiettivi salvati. Quando vorrai, puoi scrivermi il primo obiettivo su cui lavorare insieme.";
  }
  if (candidate.includes("Non risultano ancora progressi registrati")) {
    return "Non ci sono ancora progressi registrati rispetto a poco fa. Appena inizierai un obiettivo o completerai un passo, lo troverai qui.";
  }
  if (candidate.includes("non hai piani salvati")) {
    return "Anche ora non risultano piani salvati nell'archivio. Se ti va, dimmi pure cosa vorresti organizzare e partiamo da lì.";
  }
  if (candidate.includes("non risultano missioni salvate")) {
    return "Non risultano ancora missioni salvate. Se vuoi, posso aiutarti a scegliere un primo piccolo passo adatto a oggi.";
  }
  if (candidate.includes("Non è stato possibile recuperare le informazioni")) {
    return "Purtroppo continuo a non riuscire a recuperare queste informazioni in questo momento. Riprova tra qualche istante oppure passiamo a un altro argomento.";
  }

  // Per risposte con elenco dati o altri stati ripetuti, evita di riproporre identica la domanda finale
  const lines = candidate.split("\n\n");
  if (lines.length >= 2) {
    const body = lines.slice(0, -1).join("\n\n");
    return `Come richiesto, ti riporto nuovamente il riepilogo aggiornato:\n\n${body}`;
  }

  return `Confermo quanto appena indicato: ${candidate.charAt(0).toLowerCase()}${candidate.slice(1)}`;
}

export function formatCancelledCognitiveActionReply(_intent?: CognitiveIntent): string {
  return "Ho annullato l'operazione come richiesto. Nessun dato è stato modificato.";
}

/**
 * Conversational Response Layer V1.
 * Converte esclusivamente i risultati tecnici degli Engine / Orchestrator in linguaggio naturale italiano,
 * preservando integralmente risultati originali, sicurezza, consensi e separazione READ/CHAT.
 */
export function formatConversationalResponse(
  input: ConversationalResponseInput
): string | null {
  const { result, mode, userInput = "", previousAssistantMessages } = input;
  const orchestration = result.data?.orchestration;

  // Le normali conversazioni CHAT continuano tramite streaming Gemini senza alterazioni
  if (mode === "stream_gemini" || (result.intent === "CHAT" && result.status === "completed")) {
    return null;
  }

  // 1. Priorità assoluta Safety: mantiene intatti i riferimenti di emergenza senza alterazioni
  if (result.status === "safety_blocked" || orchestration?.status === "safety_blocked") {
    return (
      result.safetyReply ??
      orchestration?.safetyReply ??
      "Sento che stai attraversando un momento molto difficile. In questo momento la priorità è la tua sicurezza: se sei in pericolo immediato chiama il 112 o contatta una persona fidata o il Telefono Amico (02 2327 2327)."
    );
  }

  let candidate: string;

  if (result.status === "needs_clarification") {
    candidate =
      stripTechnicalEngineJargon(
        result.clarificationQuestion ??
          "Puoi darmi qualche dettaglio in più per capire esattamente cosa desideri fare?"
      ) || "Puoi darmi qualche dettaglio in più per capire esattamente cosa desideri fare?";
  } else if (result.status === "timeout") {
    candidate =
      "La richiesta ha impiegato più tempo del previsto ed è stata interrotta in sicurezza. Nessun dato è stato modificato: puoi riprovare tra qualche istante.";
  } else if (result.status === "cancelled" || orchestration?.status === "cancelled") {
    return formatCancelledCognitiveActionReply(result.intent);
  } else if (
    result.status === "awaiting_authorization" ||
    orchestration?.status === "awaiting_approval"
  ) {
    if (result.intent === "DELETE") {
      candidate =
        "Prima di procedere con l'eliminazione ho bisogno della tua conferma esplicita. Al momento nessun dato è stato eliminato: puoi confermare o annullare usando i pulsanti qui sotto.";
    } else if (result.intent === "UPDATE") {
      candidate =
        "Ho preparato la modifica richiesta, ma prima di applicarla ho bisogno della tua conferma esplicita qui sotto. Al momento non è stato cambiato nulla.";
    } else {
      candidate =
        "Ho preparato questa azione per te, ma prima di salvarla ho bisogno della tua conferma esplicita qui sotto.";
    }
  } else if (result.status === "failed" || orchestration?.status === "failed") {
    candidate = formatFailureResponse(result, orchestration);
  } else if (result.intent === "READ") {
    candidate = formatReadDomainResponse({ result, orchestration, userInput });
  } else if (result.intent === "ANALYZE") {
    candidate = formatAnalyzeResponse(result);
  } else if (
    result.intent === "CREATE" ||
    result.intent === "UPDATE" ||
    result.intent === "DELETE" ||
    result.intent === "PLAN"
  ) {
    candidate = formatCompletedMutationResponse(result, orchestration);
  } else {
    candidate =
      stripTechnicalEngineJargon(orchestration?.finalSummary ?? result.summary) ||
      "Operazione completata.";
  }

  const sanitized = stripTechnicalEngineJargon(candidate);
  return applyAntiRepetition(sanitized, previousAssistantMessages);
}

export function formatConversationalCognitiveResponse(params: {
  outcome: ChatCognitiveRouteOutcome;
  userInput?: string;
  previousAssistantMessages?: ReadonlyArray<string>;
}): string | null {
  return formatConversationalResponse({
    result: params.outcome.result,
    mode: params.outcome.mode,
    userInput: params.userInput,
    previousAssistantMessages: params.previousAssistantMessages,
  });
}
