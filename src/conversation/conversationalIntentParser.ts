import { isCrisisOrClinicalContent, normalizeText } from "../memory/privacyFilter";
import type { GrowthGoalStatus } from "../growth/types";
import type { PlanHorizon, TaskStatus } from "../planning/types";
import type {
  ConversationalContextualRef,
  ConversationalEntityDomain,
  ConversationalExtractedSlots,
  ConversationalParseMatch,
  ConversationalParseResult,
  ConversationalParseUnmatched,
  ConversationalRecentContext,
  ConversationalV2Intent,
  PendingClarificationState,
} from "./conversationalV2Types";

const HARD_CRISIS_PATTERNS: readonly RegExp[] = [
  /\b(suicid\w*|togliermi la vita|farla finita|voglio morire|non voglio più vivere)\b/i,
  /\b(autolesion\w*|tagliarmi|farmi del male)\b/i,
];

const CLARIFICATION_CANCEL_REGEX =
  /^(annulla|lascia stare|non importa|niente|stop|basta|fermati|no(?: grazie)?|cambia argomento|parliamo d'altro)\b[.!]?$/i;

const GOAL_NOUN_REGEX = /\bobiettiv[oi]\b/i;
const PLAN_NOUN_REGEX = /\bpian[oi]\b/i;
const STEP_NOUN_REGEX = /\b(passaggi[oi]|step|tapp[ae]|passo)\b/i;
const TASK_NOUN_REGEX = /\b(?:attivit(?:à|a)(?![a-zA-ZÀ-ÿ])|task\b|compit[oi]\b)/i;
const PROGRESS_NOUN_REGEX = /\b(progress[oi]|avanzament[oi]|traguard[oi]|timeline|cronologia|riflessione settimanale|bilancio settimanale)\b/i;

const DELETE_VERB_REGEX = /\b(elimina(?:re)?|cancell(?:a|are)|rimuov(?:i|ere)|togli(?:ere)?)\b/i;
const CREATE_VERB_REGEX =
  /\b(crea(?:re)?|aggiung(?:i|ere)|impost(?:a|are)|defini(?:sci|re)|inizi(?:a|are)|avvi(?:a|are)|gener(?:a|are)|organizz(?:a|are)|prepar(?:a|are)|pianific(?:a|are)|nuov[oa])\b/i;
const EDIT_VERB_REGEX = /\b(modific(?:a|are)|aggiorn(?:a|are)|cambi(?:a|are)|rinomin(?:a|are)|corregg(?:i|ere))\b/i;
const RECALCULATE_VERB_REGEX =
  /\b(ricalcol(?:a|are)|riorganizz(?:a|are)|riprogramm(?:a|are)|adatt(?:a|are)|rimodul(?:a|are))\b/i;
const PAUSE_VERB_REGEX = /\b(metti in pausa|mettere in pausa|in pausa|sospend(?:i|ere)|ferm(?:a|are)|pausa)\b/i;
const RESUME_VERB_REGEX = /\b(riprend(?:i|ere)|riattiv(?:a|are)|rimetti attivo|rimettere attivo|sblocc(?:a|are)|riavvi(?:a|are))\b/i;
const COMPLETE_VERB_REGEX =
  /\b(completa(?:re)?|completat[oaie]|ho completato|ho finito|finit[oaie]|raggiunto|spunt(?:a|are)|chiud(?:i|ere))\b/i;
const MARK_VERB_REGEX = /\b(segn(?:a|are)|impost(?:a|are)|marc(?:a|are)|mett(?:i|ere)|pass(?:a|are))\b/i;

const INFORMATIONAL_QUESTION_CUE_REGEX =
  /\b(?:perch[eé]|come\s+(?:posso|faccio|fare|si\s+(?:fa|pu[oò])|creare|aggiungere|impostare|definire|modificare|eliminare|cancellare|completare|riprendere|ricalcolare)|cosa\s+(?:significa|vuol\s+dire|serve)|a\s+cosa\s+serve|ha\s+senso|conviene|quando\s+(?:conviene|serve|si\s+usa))\b/i;
const NEGATIVE_MODAL_MUTATION_REGEX =
  /\bnon\s+(?:voglio|vorrei|intendo|devo|posso|penso\s+di)\s+(?:creare|aggiungere|impostare|definire|iniziare|avviare|generare|organizzare|preparare|pianificare|modificare|aggiornare|cambiare|rinominare|correggere|eliminare|cancellare|rimuovere|togliere|mettere\s+in\s+pausa|sospendere|fermare|riprendere|riattivare|sbloccare|completare|chiudere|ricalcolare|riorganizzare|riprogrammare)\b/i;
const NEGATIVE_IMPERATIVE_DELETE_REGEX =
  /\b(?:non(?:\s+(?:mi|ti|ci|lo|la|li|le))?\s+(?:elimin(?:a|are|arl[oa]|l[oa])|cancell(?:a|are|arl[oa]|l[oa])|rimuov(?:i|ere|erl[oa]|l[oa])|togl(?:i|iere|ierl[oa]|l[oa]))|(?:evita|evitare|smetti|smettere)\s+di\s+(?:eliminare|cancellare|rimuovere|togliere)(?:l[oa])?)\b/i;
const BULK_DELETE_GOALS_REGEX =
  /\b(?:tutt[oi]\s+(?:(?:i\s+(?:miei\s+)?)|(?:gli\s+)|(?:quanti\s+(?:gli\s+|i\s+)?))?obiettivi|(?:i\s+miei|gli)\s+obiettivi|ogni\s+(?:singol[oa]\s+|mio\s+)?obiettivo|ciascun\s+(?:mio\s+)?obiettivo)\b/i;
const RECENT_DELETE_CONTEXT_TTL_MS = 5 * 60 * 1000;

function stripQuotedSegmentsForCueCheck(text: string): string {
  return text.replace(/(?:"[^"]+"|(?<![a-zA-ZÀ-ÿ])'[^']+'|«[^»]+»|“[^”]+”)/gu, " ");
}

function isInformationalOrNegatedMutationQuery(clean: string): boolean {
  const unquoted = stripQuotedSegmentsForCueCheck(clean);
  return (
    /\?\s*$/.test(clean) ||
    INFORMATIONAL_QUESTION_CUE_REGEX.test(clean) ||
    NEGATIVE_MODAL_MUTATION_REGEX.test(clean) ||
    NEGATIVE_IMPERATIVE_DELETE_REGEX.test(unquoted)
  );
}

function isValidGoalRecentContextForDelete(
  recentContext: ConversationalRecentContext | null | undefined,
  nowIso?: string
): boolean {
  if (!recentContext || recentContext.domain !== "goal") return false;
  if (!recentContext.entityId?.trim()) return false;
  const recordedMs = Date.parse(recentContext.recordedAt);
  if (!Number.isFinite(recordedMs)) return false;
  if (nowIso !== undefined) {
    const nowMs = Date.parse(nowIso);
    if (!Number.isFinite(nowMs)) return false;
    if (recordedMs > nowMs || nowMs - recordedMs > RECENT_DELETE_CONTEXT_TTL_MS) {
      return false;
    }
  }
  return true;
}

const READ_ACTION_REGEX =
  /\b(mostra|mostrami|apri|consulta|elenca|elencami|lista|visualizza|recupera|cerca|vedi|vedere|leggi|controlla|verifica|fammi vedere|dammi|dimmi|riepiloga|riassumi|a che punto|come va|come sta(?:nno)? andando|come procede|com'?è andata)\b/i;
const READ_INTERROGATIVE_REGEX =
  /(?:\b(?:quali\s+sono|quali|quale|che)\b|\bqual\s+(?:è|e['’]|e)(?![a-zA-ZÀ-ÿ]))/i;
const CONTEXTUAL_STATUS_ADJECTIVE_REGEX =
  /^(?:aggiornat|modificat|creat|confermat|salvat)[oaie]$/i;
const PERSONAL_STORED_CUE_REGEX =
  /\b(il mio|la mia|i miei|le mie|salvat[oaie]|registrat[oaie]|confermat[oaie]|aggiornat[oaie]|modificat[oaie]|creat[oaie]|esistent[ei]|attual[ei]|in corso|in pausa|completat[oaie]|ho registrato|ho salvato|ho creato|ho confermato|ho modificato|appena\s+(?:salvat|creat|confermat|modificat|aggiornat)[oaie]|ultim[oa]|pi[uù]\s+recent[ei]|personal[ei]|di crescita|settimanale|della settimana|ultimi \d+ giorni|cronologia|timeline|archivio)\b/i;
const RECENT_CONTEXT_CUE_REGEX =
  /\b(?:appena\s+(?:salvat[oaie]|creat[oaie]|confermat[oaie]|modificat[oaie]|aggiornat[oaie]|aggiunt[oaie]|completat[oaie])|che\s+(?:ho|abbiamo)\s+(?:appena\s+)?(?:salvat[oaie]|creat[oaie]|confermat[oaie]|modificat[oaie]|aggiornat[oaie]|aggiunt[oaie])|che\s+[èe]\s+stat[oa]\s+(?:appena\s+)?(?:salvat[oa]|creat[oa]|confermat[oa]|modificat[oa]|aggiornat[oa])|(?:obiettivo(?:\s+personale|\s+di\s+crescita)?|piano(?:\s+(?:personale|settimanale|giornaliero|mensile))?)\s+(?:aggiornat|modificat|creat|confermat)[oa]|pi[uù]\s+recent[ei])\b/i;
const ANAPHORIC_RECENT_READ_REGEX =
  /^(?:(?:qual\s+[eè']|quale|mostrami|mostra|apri|leggi|vedi|recupera|dimmi|fammi\s+vedere|dammi)\s+)?(?:quell[oa]|l['’]ultim[oa]|il\s+pi[uù]\s+recente|la\s+pi[uù]\s+recente)\s+(?:che\s+(?:ho|abbiamo)\s+(?:appena\s+)?(?:salvat[oaie]|creat[oaie]|confermat[oaie]|modificat[oaie]|aggiornat[oaie])|appena\s+(?:salvat[oaie]|creat[oaie]|confermat[oaie]|modificat[oaie]|aggiornat[oaie]))\s*[.?!]?$/i;
const ANAPHORIC_DELETE_GOAL_REGEX =
  /^(?:(?:voglio|vorrei)\s+)?(?:eliminarlo|cancellarlo|rimuoverlo|toglierlo|eliminalo|cancellalo|rimuovilo|toglilo)\s*[.!]?$/i;
const ANAPHORIC_RECENT_DELETE_GOAL_REGEX =
  /^(?:(?:voglio|vorrei)\s+)?(?:elimina(?:re)?|cancell(?:a|are)|rimuov(?:i|ere)|togli(?:ere)?)\s+(?:quell[oa]|l['’]ultim[oa]|il\s+pi[uù]\s+recente)\s+(?:(?:che\s+(?:ho|abbiamo|[eè]\s+stat[oa])\s+)?(?:appena\s+)?(?:salvat|creat|confermat|modificat|aggiornat)[oa]|(?:salvat|creat|confermat|modificat|aggiornat)[oa](?:\s+di\s+recente)?)\s*[.!]?$/i;
const ANAPHORIC_RECENT_ENTITY_REF_REGEX =
  /\b(?:quell[oa]|l['’]ultim[oa]|(?:il|la)\s+pi[uù]\s+recente)\b/i;
const VAGUE_EDIT_CHANGE_REGEX =
  /^(?:s[ìi]|si|ok|okay|va bene|certo|confermo|conferma|procedi|esegui|fallo|cambia(?:lo|la|rlo|rla|re)?|modifica(?:lo|la|rlo|rla|re)?|aggiorna(?:lo|la|rlo|rla|re)?|rinomina(?:lo|la|rlo|rla|re)?|sistema(?:lo|la|rlo|rla|re)?|corregg(?:i|ilo|ila|erlo|erla|ere)|vorrei\s+(?:modificarl[oa]|cambiarl[oa]|aggiornarl[oa]|rinominarl[oa]|sistemarl[oa]|correggerl[oa])|voglio\s+(?:modificarl[oa]|cambiarl[oa]|aggiornarl[oa]|rinominarl[oa]|sistemarl[oa]|correggerl[oa])|non\s+(?:lo\s+)?so|non\s+saprei|boh|forse|vediamo|dimmi\s+tu|scegli\s+tu|fai\s+tu|qualcosa|altro|un\s+altro|un'altra|indifferente|uguale|stesso|identico|niente|nulla)$/i;
const CONTEXTUAL_RELATIVE_HINT_NOISE_REGEX =
  /^(?:che\s+(?:ho|abbiamo)\s+(?:appena\s+)?(?:salvat[oaie]|creat[oaie]|confermat[oaie]|modificat[oaie]|aggiornat[oaie]|aggiunt[oaie])|appena\s+(?:salvat[oaie]|creat[oaie]|confermat[oaie]|modificat[oaie]|aggiornat[oaie]|aggiunt[oaie])|(?:aggiornat|modificat|creat|confermat|salvat)[oaie](?:\s+(?:di\s+recente|da\s+poco|oggi|adesso|ora|poco\s+fa|ieri))?|(?:il\s+|la\s+)?pi[uù]\s+recent[ei]|(?:che\s+[eè]\s+)?stat[oa]\s+(?:appena\s+)?(?:salvat[oa]|creat[oa]|confermat[oa]|modificat[oa]|aggiornat[oa]))(?:\s+.*)?$/i;
const DIRECT_POSSESSIVE_DOMAIN_REGEX =
  /^\s*(?:e\s+)?(?:i miei|le mie|il mio|la mia)\s+(?:pian[oi]\b|obiettiv[oi]\b|progress[oi]\b|passaggi\b|attivit(?:à|a)(?![a-zA-ZÀ-ÿ]))/i;

const ITALIAN_ORDINALS: ReadonlyArray<{ pattern: RegExp; index: number }> = [
  { pattern: /\b(?:il |la )?(?:primo|prima|1°|1o|numero 1)\b/i, index: 1 },
  { pattern: /\b(?:il |la )?(?:secondo|seconda|2°|2o|numero 2)\b/i, index: 2 },
  { pattern: /\b(?:il |la )?(?:terzo|terza|3°|3o|numero 3)\b/i, index: 3 },
  { pattern: /\b(?:il |la )?(?:quarto|quarta|4°|4o|numero 4)\b/i, index: 4 },
  { pattern: /\b(?:il |la )?(?:quinto|quinta|5°|5o|numero 5)\b/i, index: 5 },
];

function cleanExtractedPhrase(value: string): string {
  return value
    .trim()
    .replace(/^[\s:,\-–—"'«»“”‘’]+/, "")
    .replace(/[\s.,;!?"'«»“”‘’]+$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripLeadingArticleAndPreposition(value: string): string {
  return cleanExtractedPhrase(value)
    .replace(
      /^(?:per|su|sul|sulla|sullo|sui|sugli|sulle|di|del|dello|della|dei|degli|delle|al|allo|alla|ai|agli|alle|a|da|in|nel|nella|nello|con|chiamat[oa]|intitolat[oa]|denominat[oa]|dal titolo)\s+/i,
      ""
    )
    .replace(/^(?:l['’]|il|lo|la|i|gli|le|un['’]?|uno|una)\s+/i, "")
    .trim();
}

function extractQuotedSegments(raw: string): string[] {
  const results: string[] = [];
  const regex = /(?:"([^"]+)"|(?<![a-zA-ZÀ-ÿ])'([^']+)'|«([^»]+)»|“([^”]+)”)/gu;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(raw)) !== null) {
    const val = (match[1] ?? match[2] ?? match[3] ?? match[4] ?? "").trim();
    if (val) results.push(val);
  }
  return results;
}

function extractDailyMinutesLimit(text: string): number | undefined {
  const match = text.match(
    /\b(\d{1,3})\s*(?:minuti|minuto|min\.?)(?:\s*(?:al\s+giorno|\/giorno|giornalier[oi]|al\s+d[ìi](?![a-zA-ZÀ-ÿ])|ogni\s+giorno))?\b/i
  );
  if (!match) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  if (!Number.isFinite(parsed) || parsed <= 0 || parsed > 600) return undefined;
  return parsed;
}

function extractHorizon(text: string): PlanHorizon | undefined {
  if (/\b(giornalier[oa]|quotidian[oa]|per oggi|di oggi)\b/i.test(text)) {
    return "daily";
  }
  if (/\b(settimanal[ei]|questa settimana|della settimana|per una settimana)\b/i.test(text)) {
    return "weekly";
  }
  if (/\b(mensil[ei]|questo mese|del mese|per un mese)\b/i.test(text)) {
    return "monthly";
  }
  return undefined;
}

function extractSelectionIndex(text: string): number | undefined {
  const trimmed = text.trim();
  if (/^\d{1,2}$/.test(trimmed)) {
    const n = Number.parseInt(trimmed, 10);
    return n >= 1 ? n : undefined;
  }
  const hashNum = trimmed.match(/^(?:#|opzione\s+|numero\s+|n\.?\s*)(\d{1,2})$/i);
  if (hashNum) {
    const n = Number.parseInt(hashNum[1], 10);
    return n >= 1 ? n : undefined;
  }
  for (const ord of ITALIAN_ORDINALS) {
    if (ord.pattern.test(text)) return ord.index;
  }
  const indexedNoun = text.match(
    /\b(?:obiettivo|piano|passaggio|step|tappa|attivit[àa]|task)\s+(?:numero\s+|n\.?\s*)?(\d{1,2})\b/i
  );
  if (indexedNoun) {
    const n = Number.parseInt(indexedNoun[1], 10);
    return n >= 1 ? n : undefined;
  }
  return undefined;
}

function extractContextualRef(text: string): ConversationalContextualRef | undefined {
  if (RECENT_CONTEXT_CUE_REGEX.test(text)) return "recent";
  if (/\b(unic[oa])\b/i.test(text)) return "single_or_latest";
  if (/\b(ultim[oa])\b/i.test(text)) return "last";
  if (/\b(prim[oa])\b/i.test(text)) return "first";
  if (/\b(in pausa|sospes[oa])\b/i.test(text)) return "paused";
  if (/\b(attiv[oa]|in corso)\b/i.test(text)) return "active";
  return undefined;
}

function isPurelyGenericTitleNoise(candidate: string, kind: "goal" | "plan" | "step" | "task"): boolean {
  const normalized = normalizeText(candidate);
  if (!normalized) return true;
  const commonNoise = new Set([
    "nuovo",
    "nuova",
    "nuovi",
    "nuove",
    "personale",
    "personali",
    "di crescita",
    "salvato",
    "salvata",
    "salvati",
    "salvate",
    "aggiornato",
    "aggiornata",
    "aggiornati",
    "aggiornate",
    "modificato",
    "modificata",
    "modificati",
    "modificate",
    "creato",
    "creata",
    "creati",
    "create",
    "confermato",
    "confermata",
    "confermati",
    "confermate",
    "attivo",
    "attiva",
    "attivi",
    "attive",
    "esistente",
    "esistenti",
    "registrato",
    "registrata",
    "registrati",
    "registrate",
    "attuale",
    "attuali",
    "in corso",
    "in pausa",
    "completato",
    "completata",
    "completati",
    "completate",
    "settimanale",
    "settimanali",
    "giornaliero",
    "giornaliera",
    "giornalieri",
    "mensile",
    "mensili",
    "unico",
    "unica",
    "ultimo",
    "ultima",
    "primo",
    "prima",
    "secondo",
    "seconda",
    "terzo",
    "terza",
    "mio",
    "mia",
    "miei",
    "mie",
  ]);
  if (commonNoise.has(normalized)) return true;
  if (CONTEXTUAL_RELATIVE_HINT_NOISE_REGEX.test(cleanExtractedPhrase(candidate))) {
    return true;
  }

  if (kind === "goal") {
    return /^(?:un |l'|il |i |gli |mio |miei |nuov[oi] )*(?:obiettivo|obiettivi)(?: personale| personali| di crescita| salvat[oi]| aggiornat[oaie]| modificat[oaie]| creat[oaie]| confermat[oaie]| attiv[oi]| esistenti| attuali| in corso| in pausa| completat[oi])?$/.test(
      normalized
    );
  }
  if (kind === "plan") {
    return /^(?:un |il |i |mio |miei |nuov[oi] )*(?:piano|piani)(?: personale| personali| settimanal[ei]| giornalier[oi]| mensil[ei]| salvat[oi]| aggiornat[oaie]| modificat[oaie]| creat[oaie]| confermat[oaie]| attiv[oi]| esistenti| attuali| in corso| in pausa| completat[oi])?$/.test(
      normalized
    );
  }
  if (kind === "step") {
    return /^(?:un |il |nuovo )*(?:passaggio|passo|step|tappa)(?: nuovo| successivo)?$/.test(
      normalized
    );
  }
  return /^(?:un'|una |la |l')*(?:attivita|task|compito)$/.test(normalized);
}

function isVagueEditChangeValue(candidate: string): boolean {
  const cleaned = cleanExtractedPhrase(candidate);
  if (!cleaned || cleaned.length < 2) return true;
  if (!/[a-zA-ZÀ-ÿ0-9]/.test(cleaned)) return true;
  const normalized = normalizeText(cleaned);
  return VAGUE_EDIT_CHANGE_REGEX.test(normalized);
}

const GOAL_METRIC_UNIT_SOURCE =
  "(?:minuti|minuto|min\\.?|ore|ora|km|chilometri|chilometro|metri|metro|passi|passo|pagine|pagina|volte|volta|giorni|giorno|bicchieri|bicchiere|litri|litro)";
const GOAL_METRIC_CADENCE_SOURCE =
  "(?:(?:al|ogni)\\s+(?:giorno|mattin[oa]|sera|notte|settimana|mese)|(?:la|di)\\s+(?:mattina|sera|notte)|(?:alla|a)\\s+settimana|al\\s+d[ìi](?![a-zA-ZÀ-ÿ])|/giorno|/settimana)";
const QUANT_METRIC_VALUE_SOURCE = `(\\d+(?:[.,]\\d+)?(?:\\s+${GOAL_METRIC_UNIT_SOURCE}(?:\\s+${GOAL_METRIC_CADENCE_SOURCE})?)?)`;
const QUANT_EDIT_VERB_SOURCE =
  "(?:aumenta(?:re|rlo|rla|lo|la)?|ridu(?:rre|rlo|rla|ci|cilo|cila|cerlo|cerla)|diminui(?:sci|scilo|scila|re|rlo|rla)|incrementa(?:re|rlo|rla|lo|la)?|alza(?:re|rlo|rla|lo|la)?|abbassa(?:re|rlo|rla|lo|la)?|port(?:a|are|arlo|arla|alo|ala|iamolo)|cambi(?:a|are|arlo|arla|alo|ala|iamolo)|modific(?:a|are|arlo|arla|alo|ala)|aggiorn(?:a|are|arlo|arla|alo|ala)|impost(?:a|are|arlo|arla|alo|ala)|passa(?:re)?)";
const QUANT_RANGE_EDIT_REGEX = new RegExp(
  `\\bda\\s+\\d+(?:[.,]\\d+)?(?:\\s+${GOAL_METRIC_UNIT_SOURCE}(?:\\s+${GOAL_METRIC_CADENCE_SOURCE})?)?\\s+a\\s+${QUANT_METRIC_VALUE_SOURCE}(?=[\\s.,;!]|$)`,
  "i"
);
const QUANT_VERB_TARGET_EDIT_REGEX = new RegExp(
  `\\b${QUANT_EDIT_VERB_SOURCE}(?:\\s+(?:la\\s+quantit[àa]|il\\s+valore|il\\s+numero|l['’]?obiettivo|il\\s+mio\\s+obiettivo|lo|la))?\\s+(?:a|in)\\s+${QUANT_METRIC_VALUE_SOURCE}(?=[\\s.,;!]|$)`,
  "i"
);
const QUANT_BARE_VALUE_REGEX = new RegExp(
  `^(?:(?:a|in)\\s+)?${QUANT_METRIC_VALUE_SOURCE}$`,
  "i"
);
const CONSERVATIVE_EDIT_TAIL_REGEX =
  /(?:,\s*|\s+)(?:mantenendo|lasciando|conservando|tenendo|senza\s+(?:cambiare|modificare))\s+(?:lo\s+stesso\s+obiettivo|la\s+stessa\s+attivit[àa]|il\s+titolo(?:\s+esistente)?|il\s+resto|uguale\s+il\s+resto|tutto\s+il\s+resto|il\s+nome(?:\s+dell['’]obiettivo)?)\b.*$/i;
const STANDALONE_CONSERVATIVE_CLAUSE_REGEX =
  /^(?:(?:vorrei|voglio)\s+)?(?:mantenendo|mantenere|lasciando|lasciare|conservando|conservare|tenendo|tenere)\s+(?:lo\s+stesso\s+obiettivo|la\s+stessa\s+attivit[àa]|il\s+titolo(?:\s+esistente)?|il\s+nome(?:\s+dell['’]obiettivo)?)\s*[.!]?$/i;

function stripConservativeEditTail(raw: string): string {
  const cleaned = cleanExtractedPhrase(raw);
  if (!cleaned || STANDALONE_CONSERVATIVE_CLAUSE_REGEX.test(cleaned)) return "";
  return cleanExtractedPhrase(cleaned.replace(CONSERVATIVE_EDIT_TAIL_REGEX, ""));
}

function isPositiveMetricValue(candidate: string): boolean {
  const numMatch = candidate.match(/^(\d+(?:[.,]\d+)?)/);
  if (!numMatch) return false;
  const val = Number.parseFloat(numMatch[1].replace(",", "."));
  return Number.isFinite(val) && val > 0;
}

function isNumericOnlyOrGenericGoalHint(candidate: string): boolean {
  const cleaned = cleanExtractedPhrase(candidate);
  if (!cleaned) return true;
  if (/^\d+(?:[.,]\d+)?$/.test(cleaned)) return true;
  if (/^(?:da\s+\d|la\s+quantit[àa]|quantit[àa]|il\s+valore|valore|il\s+numero|numero)$/i.test(cleaned)) {
    return true;
  }
  return isPurelyGenericTitleNoise(cleaned, "goal");
}

function extractQuantitativeGoalEditValue(raw: string): string | undefined {
  const stripped = stripConservativeEditTail(raw);
  if (!stripped) return undefined;

  const rangeMatch = stripped.match(QUANT_RANGE_EDIT_REGEX);
  if (rangeMatch && rangeMatch[1]) {
    const val = cleanExtractedPhrase(rangeMatch[1]);
    if (isPositiveMetricValue(val)) return val;
  }

  const verbMatch = stripped.match(QUANT_VERB_TARGET_EDIT_REGEX);
  if (verbMatch && verbMatch[1]) {
    const val = cleanExtractedPhrase(verbMatch[1]);
    if (isPositiveMetricValue(val)) return val;
  }

  return undefined;
}

function extractGoalHintBeforeQuantitativeClause(raw: string): string | undefined {
  const stripped = stripConservativeEditTail(raw);
  if (!stripped) return undefined;
  const clauseIdx = stripped.search(
    new RegExp(
      `(?:\\bda\\s+\\d+(?:[.,]\\d+)?(?:\\s+${GOAL_METRIC_UNIT_SOURCE}(?:\\s+${GOAL_METRIC_CADENCE_SOURCE})?)?\\s+a\\s+\\d+|\\b(?:portandol[oa]|cambiandol[oa]|aggiornandol[oa]|aumentandol[oa]|riducendol[oa]|impostandol[oa])\\s+(?:a|in)\\s+\\d+|\\b(?:la\\s+quantit[àa]|il\\s+valore|il\\s+numero)\\s+(?:da|a|in)\\s+\\d+)`,
      "i"
    )
  );
  if (clauseIdx <= 0) return undefined;
  const prefix = stripped.slice(0, clauseIdx).trim();
  const afterNoun = prefix.match(
    /\bobiettiv[oi](?:\s+personale|\s+di\s+crescita)?(?:\s+(?:chiamat[oa]|intitolat[oa]|dal\s+titolo))?\s*[:\-–]?\s+(.+)$/i
  );
  if (!afterNoun || !afterNoun[1]) return undefined;
  const candidate = stripLeadingArticleAndPreposition(afterNoun[1]);
  if (!candidate || isNumericOnlyOrGenericGoalHint(candidate)) return undefined;
  return candidate;
}

function stripEditValueWrappers(raw: string): string {
  const withoutTail = stripConservativeEditTail(raw);
  if (!withoutTail) return "";
  const quantRange = withoutTail.match(QUANT_RANGE_EDIT_REGEX);
  if (quantRange && quantRange[1] && isPositiveMetricValue(quantRange[1])) {
    return cleanExtractedPhrase(quantRange[1]);
  }
  const quantVerb = withoutTail.match(QUANT_VERB_TARGET_EDIT_REGEX);
  if (quantVerb && quantVerb[1] && isPositiveMetricValue(quantVerb[1])) {
    return cleanExtractedPhrase(quantVerb[1]);
  }
  const withoutLeadModal = cleanExtractedPhrase(withoutTail).replace(
    /^(?:vorrei|voglio|preferirei|pensavo di|proviamo a)\s+/i,
    ""
  );
  const withoutActionVerb = withoutLeadModal
    .replace(
      /^(?:port(?:a|alo|ala|arlo|arla|are|iamolo)\s+(?:a|in)|aument(?:a|alo|ala|arlo|arla|are)\s+(?:a|in)|ridu(?:rre|rlo|rla|ci|cilo|cila|cerlo|cerla)\s+(?:a|in)|diminui(?:sci|scilo|scila|rlo|rla|re)\s+(?:a|in)|increment(?:a|alo|ala|arlo|arla|are)\s+(?:a|in)|alz(?:a|alo|ala|arlo|arla|are)\s+(?:a|in)|abbass(?:a|alo|ala|arlo|arla|are)\s+(?:a|in)|cambi(?:a|alo|ala|arlo|arla|are|iamolo)(?:\s+(?:il\s+titolo|la\s+quantit[àa]|il\s+valore|il\s+numero|lo))?\s+(?:in|a|con)|rinomin(?:a|alo|ala|arlo|arla|are)(?:\s+in)?|modific(?:a|alo|ala|arlo|arla|are)(?:\s+(?:il\s+titolo|la\s+quantit[àa]|il\s+valore|il\s+numero))?\s+(?:in|a|con)|aggiorn(?:a|alo|ala|arlo|arla|are)(?:\s+(?:la\s+quantit[àa]|il\s+valore|il\s+numero))?\s+(?:in|a|con)|impost(?:a|alo|ala|arlo|arla|are)(?:\s+(?:a|in|come))|chiam(?:a|alo|ala|arlo|arla)(?:\s+in)?|fall[oa]\s+diventare|(?:il\s+)?(?:nuovo\s+)?(?:titolo|valore|quantit[àa])(?:\s+(?:è|e(?![a-zA-ZÀ-ÿ])))?\s*[:\-]?)\s+/i,
      ""
    )
    .replace(/^a\s+(?=\d)/i, "");
  return cleanExtractedPhrase(withoutActionVerb);
}

function extractDomainHint(
  raw: string,
  domain: "goal" | "plan"
): string | undefined {
  const quoted = extractQuotedSegments(raw);
  const nounRe = domain === "goal" ? /obiettiv[oi]/i : /pian[oi]/i;

  if (quoted.length > 0) {
    // Se c'è una frase tipo "passaggio 'X' all'obiettivo 'Y'" gestita altrove, qui usiamo la quota pertinente al dominio
    const segmentRegex =
      domain === "goal"
        ? /(?:all'|nell'|dell'|per l'|l'|un )?obiettiv[oi][^"'«»“”]*(?:"([^"]+)"|'([^']+)'|«([^»]+)»|“([^”]+)”)/i
        : /(?:al |nel |del |per il |il |un )?pian[oi][^"'«»“”]*(?:"([^"]+)"|'([^']+)'|«([^»]+)»|“([^”]+)”)/i;
    const matchedSegment = raw.match(segmentRegex);
    if (matchedSegment) {
      const q = cleanExtractedPhrase(
        matchedSegment[1] ?? matchedSegment[2] ?? matchedSegment[3] ?? matchedSegment[4] ?? ""
      );
      if (
        q &&
        (CONTEXTUAL_STATUS_ADJECTIVE_REGEX.test(normalizeText(q)) ||
          !isPurelyGenericTitleNoise(q, domain))
      ) {
        return q;
      }
    }
    if (quoted.length === 1 && nounRe.test(raw)) {
      const q = cleanExtractedPhrase(quoted[0]);
      if (
        q &&
        (CONTEXTUAL_STATUS_ADJECTIVE_REGEX.test(normalizeText(q)) ||
          !isPurelyGenericTitleNoise(q, domain))
      ) {
        return q;
      }
    }
  }

  const afterNounRegex =
    domain === "goal"
      ? /\bobiettiv[oi](?:\s+personale|\s+di\s+crescita)?(?:\s+(?:chiamat[oa]|intitolat[oa]|dal\s+titolo))?\s*[:\-–]?\s+([^.;!\n]+)/i
      : /\bpian[oi](?:\s+(?:personale|settimanale|giornaliero|mensile))?(?:\s+(?:chiamat[oa]|intitolat[oa]|dal\s+titolo))?\s*[:\-–]?\s+([^.;!\n]+)/i;
  const match = raw.match(afterNounRegex);
  if (!match) return undefined;

  const hasExplicitNamingCue =
    domain === "goal"
      ? /\bobiettiv[oi](?:\s+personale|\s+di\s+crescita)?(?:\s+(?:chiamat[oa]|intitolat[oa]|dal\s+titolo)\s+|\s*[:\-–]\s*)/i.test(
          raw
        )
      : /\bpian[oi](?:\s+(?:personale|settimanale|giornaliero|mensile))?(?:\s+(?:chiamat[oa]|intitolat[oa]|dal\s+titolo)\s+|\s*[:\-–]\s*)/i.test(
          raw
        );

  let candidate = match[1]
    .replace(
      /(?:^|\s+)(?:come\s+(?:completat[oa]|attivo|in\s+pausa|in\s+corso)|in\s+pausa|con\s+(?:\d+\s+min\w*|descrizione|limite)|a\s+\d+\s+min\w*|\bin\b\s+.*)$/i,
      ""
    )
    .trim();

  candidate = stripLeadingArticleAndPreposition(candidate);
  if (!hasExplicitNamingCue && RECENT_CONTEXT_CUE_REGEX.test(candidate)) {
    return undefined;
  }
  if (!candidate || isPurelyGenericTitleNoise(candidate, domain)) {
    return undefined;
  }
  return candidate;
}

function buildUnmatched(
  rawInput: string,
  reason: string,
  options?: { clearClarification?: boolean; topicChanged?: boolean; cancelledClarification?: boolean }
): ConversationalParseUnmatched {
  return {
    matched: false,
    rawInput,
    clearClarification: options?.clearClarification ?? false,
    topicChanged: options?.topicChanged,
    cancelledClarification: options?.cancelledClarification,
    reason,
  };
}

function buildMatch(params: {
  intent: ConversationalV2Intent;
  domain: ConversationalEntityDomain;
  category: "read" | "goal" | "plan";
  slots: ConversationalExtractedSlots;
  rawInput: string;
  effectiveInput: string;
  fromClarification: boolean;
  clearClarification: boolean;
  reason: string;
}): ConversationalParseMatch {
  return {
    matched: true,
    ...params,
  };
}

function isLikelyTopicChangeOrChatDuringClarification(clean: string): boolean {
  if (CLARIFICATION_CANCEL_REGEX.test(clean)) return true;
  if (/\?$/.test(clean)) return true;
  if (/^(come posso|come faccio|perch[eé]|cosa ne pensi|puoi aiutarmi a capire|che ore|che giorno)\b/i.test(clean)) {
    return true;
  }
  if (
    /\b(sono stanc[oa]|mi sento\s+(?:gi[uù]|tes[oa]|triste|stanc[oa]|male|sopraffatt[oa])|voglio sentirmi meglio|ho bisogno di motivazione|aiutami a rilassarmi)\b/i.test(
      clean
    )
  ) {
    return true;
  }
  return false;
}

function extractGoalCreationSlots(raw: string): ConversationalExtractedSlots {
  const slots: ConversationalExtractedSlots = {};
  const quoted = extractQuotedSegments(raw);

  const descMatch = raw.match(/\bcon\s+descrizione\s*[:\-]?\s*["'«“]?([^"'»”\n]+)["'»”]?/i);
  if (descMatch && descMatch[1]) {
    slots.description = cleanExtractedPhrase(descMatch[1]);
  }

  let rawForTitle = raw;
  if (descMatch) {
    rawForTitle = raw.slice(0, descMatch.index).trim();
  }

  if (quoted.length > 0) {
    const q = cleanExtractedPhrase(quoted[0]);
    if (q && !isPurelyGenericTitleNoise(q, "goal")) {
      slots.title = q;
      return slots;
    }
  }

  const colonMatch = rawForTitle.match(/\bobiettiv[oi][^:\n]*:\s*(.+)$/i);
  if (colonMatch && colonMatch[1]) {
    const title = cleanExtractedPhrase(colonMatch[1]);
    if (title && !isPurelyGenericTitleNoise(title, "goal")) {
      slots.title = title;
      return slots;
    }
  }

  const namedMatch = rawForTitle.match(
    /\bobiettiv[oi](?:\s+personale|\s+di\s+crescita)?(?:\s+(?:chiamat[oa]|intitolat[oa]|dal\s+titolo|per|di))?\s+(.+)$/i
  );
  if (namedMatch && namedMatch[1]) {
    let candidate = cleanExtractedPhrase(namedMatch[1]);
    candidate = candidate.replace(/^(?:chiamat[oa]|intitolat[oa]|dal\s+titolo)\s+/i, "").trim();
    if (/^(?:per|di)\s+/i.test(namedMatch[0].slice(namedMatch[0].search(/obiettiv/i)))) {
      candidate = candidate.replace(/^(?:per|di)\s+/i, "").trim();
    }
    if (candidate && !isPurelyGenericTitleNoise(candidate, "goal")) {
      slots.title = candidate;
    }
  }

  return slots;
}

function extractPlanCreationSlots(raw: string): ConversationalExtractedSlots {
  const slots: ConversationalExtractedSlots = {};
  const horizon = extractHorizon(raw);
  if (horizon) slots.horizon = horizon;

  const minutes = extractDailyMinutesLimit(raw);
  if (minutes !== undefined) slots.dailyMinutesLimit = minutes;

  const quoted = extractQuotedSegments(raw);
  if (quoted.length > 0) {
    const q = cleanExtractedPhrase(quoted[0]);
    if (q && !isPurelyGenericTitleNoise(q, "plan")) {
      slots.title = q;
      return slots;
    }
  }

  const cleanedForGoal = raw
    .replace(/\bcon\s+\d{1,3}\s*(?:minuti|minuto|min\.?)(?:\s*(?:al\s+giorno|\/giorno|giornalier[oi]|al\s+d[ìi]|ogni\s+giorno))?/gi, "")
    .replace(/\bda\s+\d{1,3}\s*(?:minuti|minuto|min\.?)(?:\s*(?:al\s+giorno|\/giorno))?/gi, "")
    .trim();

  const colonMatch = cleanedForGoal.match(/\bpian[oi][^:\n]*:\s*(.+)$/i);
  if (colonMatch && colonMatch[1]) {
    const title = cleanExtractedPhrase(colonMatch[1]);
    if (title && !isPurelyGenericTitleNoise(title, "plan")) {
      slots.title = title;
      return slots;
    }
  }

  const afterPlanMatch = cleanedForGoal.match(
    /\bpian[oi](?:\s+(?:personale|settimanale|giornaliero|mensile))*(?:\s+(?:chiamat[oa]|intitolat[oa]|per|su|di))?\s+(.+)$/i
  );
  if (afterPlanMatch && afterPlanMatch[1]) {
    let candidate = cleanExtractedPhrase(afterPlanMatch[1]);
    candidate = candidate
      .replace(/^(?:personale|settimanale|giornaliero|mensile)\b\s*/i, "")
      .replace(/^(?:chiamat[oa]|intitolat[oa]|dal\s+titolo|per|su|di)\s+/i, "")
      .trim();
    if (candidate && !isPurelyGenericTitleNoise(candidate, "plan")) {
      slots.title = candidate;
    }
  }

  return slots;
}

function parseFreshConversationalInput(
  rawInput: string,
  fromClarification = false,
  clearClarification = false,
  recentContext?: ConversationalRecentContext | null,
  nowIso?: string
): ConversationalParseResult {
  const clean = rawInput.trim();
  if (!clean || clean.length < 3) {
    return buildUnmatched(rawInput, "Input vuoto o troppo breve.", { clearClarification });
  }

  if (
    HARD_CRISIS_PATTERNS.some((p) => p.test(clean)) ||
    isCrisisOrClinicalContent(clean)
  ) {
    return buildUnmatched(rawInput, "Contenuto sensibile o di crisi: precedenza al Safety Engine.", {
      clearClarification: true,
    });
  }

  const hasGoal = GOAL_NOUN_REGEX.test(clean);
  const hasPlan = PLAN_NOUN_REGEX.test(clean);
  const hasStep = STEP_NOUN_REGEX.test(clean);
  const hasTask = TASK_NOUN_REGEX.test(clean);
  const hasProgress = PROGRESS_NOUN_REGEX.test(clean);

  // Riferimenti anaforici senza sostantivo esplicito ("Qual è quello che ho appena salvato?", "Quello che abbiamo appena creato")
  // riconosciuti esclusivamente quando esiste un recentContext valido nella sessione.
  if (!hasGoal && !hasPlan && !hasStep && !hasTask && !hasProgress) {
    if (
      recentContext &&
      !INFORMATIONAL_QUESTION_CUE_REGEX.test(clean) &&
      !NEGATIVE_MODAL_MUTATION_REGEX.test(clean) &&
      ANAPHORIC_RECENT_READ_REGEX.test(clean)
    ) {
      return buildMatch({
        intent: recentContext.domain === "plan" ? "READ_PLANS" : "READ_GOALS",
        domain: recentContext.domain,
        category: "read",
        slots: {
          contextualRef: "recent",
        },
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta anaforica riferita all'ultima entità salvata o confermata nella sessione.",
      });
    }

    if (
      recentContext?.domain === "goal" &&
      !isInformationalOrNegatedMutationQuery(clean) &&
      EDIT_VERB_REGEX.test(clean) &&
      RECENT_CONTEXT_CUE_REGEX.test(clean) &&
      ANAPHORIC_RECENT_ENTITY_REF_REGEX.test(clean)
    ) {
      const slots: ConversationalExtractedSlots = {
        contextualRef: extractContextualRef(clean) ?? "recent",
      };
      const quoted = extractQuotedSegments(clean);
      const afterRecentMatch = clean.match(
        /(?:salvat[oa]|creat[oa]|confermat[oa]|modificat[oa]|aggiornat[oa]|recente)\s+(?:(?:portandol[oa]|cambiandol[oa]|rinominandol[oa]|aggiornandol[oa]|impostandol[oa])\s+(?:in|a)|(?:in|a(?=\s+\d)|con\s+(?:nuovo\s+titolo|titolo)\s*[:\-]?))\s+(.+)$/i
      );
      const descAfterRecentMatch = clean.match(
        /(?:salvat[oa]|creat[oa]|confermat[oa]|modificat[oa]|aggiornat[oa]|recente)\s+con\s+(?:nuova\s+)?descrizione\s*[:\-]?\s*(.+)$/i
      );

      if (descAfterRecentMatch) {
        const nextDesc = cleanExtractedPhrase(descAfterRecentMatch[1]);
        if (nextDesc && !isVagueEditChangeValue(nextDesc)) {
          slots.newDescription = nextDesc;
        }
      } else if (quoted.length >= 1) {
        const qTitle = cleanExtractedPhrase(quoted[0]);
        if (
          qTitle &&
          !isPurelyGenericTitleNoise(qTitle, "goal") &&
          !isVagueEditChangeValue(qTitle)
        ) {
          slots.newTitle = qTitle;
        }
      } else if (afterRecentMatch) {
        const nextTitle = cleanExtractedPhrase(afterRecentMatch[1]);
        if (
          nextTitle &&
          !isPurelyGenericTitleNoise(nextTitle, "goal") &&
          !isVagueEditChangeValue(nextTitle)
        ) {
          slots.newTitle = nextTitle;
        }
      }

      return buildMatch({
        intent: "EDIT_GOAL",
        domain: "goal",
        category: "goal",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di modifica obiettivo tramite riferimento contestuale recente.",
      });
    }

    if (
      isValidGoalRecentContextForDelete(recentContext, nowIso) &&
      !isInformationalOrNegatedMutationQuery(clean) &&
      (ANAPHORIC_DELETE_GOAL_REGEX.test(clean) ||
        ANAPHORIC_RECENT_DELETE_GOAL_REGEX.test(clean))
    ) {
      return buildMatch({
        intent: "DELETE_GOAL",
        domain: "goal",
        category: "goal",
        slots: {
          contextualRef: "recent",
        },
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta anaforica di eliminazione riferita all'ultimo obiettivo salvato o confermato nella sessione.",
      });
    }

    return buildUnmatched(
      rawInput,
      "Nessun riferimento esplicito a obiettivi, piani, passaggi, attività o progressi: mantenuto su CHAT.",
      { clearClarification }
    );
  }

  const isNonCommandMutation = isInformationalOrNegatedMutationQuery(clean);

  // ==================== 1. DELETE (priorità alta, mai su verbi generici o domande informative) ====================
  if (!isNonCommandMutation && DELETE_VERB_REGEX.test(clean) && !hasStep && !hasTask) {
    if (hasGoal && !hasPlan) {
      if (BULK_DELETE_GOALS_REGEX.test(stripQuotedSegmentsForCueCheck(clean))) {
        return buildMatch({
          intent: "DELETE_GOAL",
          domain: "goal",
          category: "goal",
          slots: {},
          rawInput,
          effectiveInput: clean,
          fromClarification,
          clearClarification,
          reason:
            "Richiesta di eliminazione massiva obiettivi: operazione non eseguibile in blocco, gli obiettivi possono essere eliminati solo uno alla volta.",
        });
      }
      const slots: ConversationalExtractedSlots = {
        targetGoalHint: extractDomainHint(clean, "goal"),
        selectionIndex: extractSelectionIndex(clean),
        contextualRef: extractContextualRef(clean),
      };
      return buildMatch({
        intent: "DELETE_GOAL",
        domain: "goal",
        category: "goal",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di eliminazione obiettivo.",
      });
    }
    if (hasPlan && !hasGoal) {
      const slots: ConversationalExtractedSlots = {
        targetPlanHint: extractDomainHint(clean, "plan"),
        selectionIndex: extractSelectionIndex(clean),
        contextualRef: extractContextualRef(clean),
      };
      return buildMatch({
        intent: "DELETE_PLAN",
        domain: "plan",
        category: "plan",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di eliminazione piano.",
      });
    }
  }

  // ==================== 2. STEP DEGLI OBIETTIVI (ADD / TOGGLE) ====================
  if (!isNonCommandMutation && hasStep && !hasTask) {
    const isAddStep =
      /\b(aggiung(?:i|ere)|inseri(?:sci|re)|crea(?:re)?|nuov[oa]|mett(?:i|ere))\b/i.test(clean) &&
      !COMPLETE_VERB_REGEX.test(clean);
    const isToggleStep =
      COMPLETE_VERB_REGEX.test(clean) ||
      MARK_VERB_REGEX.test(clean) ||
      /\b(riapri|deseleziona|togli la spunta)\b/i.test(clean);

    if (isAddStep) {
      const slots: ConversationalExtractedSlots = {};
      const quoted = extractQuotedSegments(clean);
      const goalTargetPart = clean.match(/\b(?:all'|nell'|per l'|dell')obiettiv[oi]\s+([^:\n]+)$/i);

      if (quoted.length >= 2) {
        slots.stepTitle = cleanExtractedPhrase(quoted[0]);
        slots.targetGoalHint = cleanExtractedPhrase(quoted[1]);
      } else {
        // Caso: "Aggiungi un passaggio all'obiettivo Sonno: Spegnere il telefono"
        const colonSplit = clean.match(
          /\b(?:all'|nell'|per l')obiettiv[oi]\s+([^:\n]+):\s*(.+)$/i
        );
        if (colonSplit) {
          const goalCandidate = stripLeadingArticleAndPreposition(colonSplit[1]);
          if (goalCandidate && !isPurelyGenericTitleNoise(goalCandidate, "goal")) {
            slots.targetGoalHint = goalCandidate;
          }
          const stepCandidate = cleanExtractedPhrase(colonSplit[2]);
          if (stepCandidate && !isPurelyGenericTitleNoise(stepCandidate, "step")) {
            slots.stepTitle = stepCandidate;
          }
        } else {
          const stepBeforeGoal = clean.match(
            /\b(?:passaggi[oi]|step|tapp[ae]|passo)\s+(.+?)\s+(?:all'|nell'|per l'|dell')obiettiv[oi]\s+(.+)$/i
          );
          if (stepBeforeGoal) {
            const stepCandidate = cleanExtractedPhrase(stepBeforeGoal[1]);
            const goalCandidate = stripLeadingArticleAndPreposition(stepBeforeGoal[2]);
            if (stepCandidate && !isPurelyGenericTitleNoise(stepCandidate, "step")) {
              slots.stepTitle = stepCandidate;
            }
            if (goalCandidate && !isPurelyGenericTitleNoise(goalCandidate, "goal")) {
              slots.targetGoalHint = goalCandidate;
            }
          } else if (quoted.length === 1) {
            const q = cleanExtractedPhrase(quoted[0]);
            if (goalTargetPart && clean.indexOf(quoted[0]) > (goalTargetPart.index ?? 0)) {
              slots.targetGoalHint = q;
            } else {
              slots.stepTitle = q;
              if (hasGoal) slots.targetGoalHint = extractDomainHint(clean, "goal");
            }
          } else if (hasGoal) {
            slots.targetGoalHint = extractDomainHint(clean, "goal");
          }
        }
      }

      if (!slots.targetGoalHint && hasGoal) {
        slots.contextualRef = extractContextualRef(clean);
      }

      return buildMatch({
        intent: "ADD_GOAL_STEP",
        domain: "goal",
        category: "goal",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di aggiunta passaggio a un obiettivo.",
      });
    }

    if (isToggleStep) {
      const slots: ConversationalExtractedSlots = {
        selectionIndex: extractSelectionIndex(clean),
        contextualRef: extractContextualRef(clean),
      };
      const quoted = extractQuotedSegments(clean);
      if (quoted.length >= 2) {
        slots.stepTitle = cleanExtractedPhrase(quoted[0]);
        slots.targetGoalHint = cleanExtractedPhrase(quoted[1]);
      } else {
        const stepGoalMatch = clean.match(
          /\b(?:passaggi[oi]|step|tapp[ae]|passo)\s+(.+?)\s+(?:dell'|all'|nell')obiettiv[oi]\s+(.+)$/i
        );
        if (stepGoalMatch) {
          const stepCandidate = cleanExtractedPhrase(stepGoalMatch[1])
            .replace(/\bcome\s+completat[oa]\b/i, "")
            .trim();
          const goalCandidate = stripLeadingArticleAndPreposition(stepGoalMatch[2])
            .replace(/\bcome\s+completat[oa]\b/i, "")
            .trim();
          if (stepCandidate && !isPurelyGenericTitleNoise(stepCandidate, "step")) {
            slots.stepTitle = stepCandidate;
          }
          if (goalCandidate && !isPurelyGenericTitleNoise(goalCandidate, "goal")) {
            slots.targetGoalHint = goalCandidate;
          }
        } else if (quoted.length === 1) {
          const q = cleanExtractedPhrase(quoted[0]);
          const goalPos = clean.search(/\bobiettiv[oi]\b/i);
          const quotePos = clean.indexOf(quoted[0]);
          if (goalPos >= 0 && quotePos > goalPos) {
            slots.targetGoalHint = q;
          } else {
            slots.stepTitle = q;
            if (hasGoal) slots.targetGoalHint = extractDomainHint(clean, "goal");
          }
        } else {
          const stepOnly = clean.match(/\b(?:passaggi[oi]|step|tapp[ae]|passo)\s+([^.;!\n]+)/i);
          if (stepOnly) {
            const candidate = cleanExtractedPhrase(stepOnly[1])
              .replace(/\bcome\s+completat[oa]\b/i, "")
              .trim();
            if (
              candidate &&
              !/^(?:dell['’]|all['’]|nell['’]|di\s+)?obiettiv[oi]\b/i.test(candidate) &&
              !isPurelyGenericTitleNoise(candidate, "step") &&
              !/^\d+$/.test(candidate)
            ) {
              slots.stepTitle = candidate;
            }
          }
          if (hasGoal) slots.targetGoalHint = extractDomainHint(clean, "goal");
        }
      }

      return buildMatch({
        intent: "TOGGLE_GOAL_STEP",
        domain: "goal",
        category: "goal",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di aggiornamento/completamento passaggio obiettivo.",
      });
    }
  }

  // ==================== 3. ATTIVITÀ DEI PIANI (TRANSITION_PLAN_TASK) ====================
  if (!isNonCommandMutation && hasTask) {
    let taskStatus: TaskStatus | undefined;
    if (COMPLETE_VERB_REGEX.test(clean)) taskStatus = "completed";
    else if (PAUSE_VERB_REGEX.test(clean)) taskStatus = "paused";
    else if (/\b(in corso|avvia|inizia)\b/i.test(clean)) taskStatus = "in_progress";
    else if (/\b(annulla|salta|cancellat[oa])\b/i.test(clean)) taskStatus = "cancelled";
    else if (RESUME_VERB_REGEX.test(clean)) taskStatus = "pending";

    if (taskStatus || MARK_VERB_REGEX.test(clean) || EDIT_VERB_REGEX.test(clean)) {
      const slots: ConversationalExtractedSlots = {
        taskStatus,
        selectionIndex: extractSelectionIndex(clean),
        contextualRef: extractContextualRef(clean),
      };
      const quoted = extractQuotedSegments(clean);
      if (quoted.length >= 2) {
        slots.taskTitle = cleanExtractedPhrase(quoted[0]);
        slots.targetPlanHint = cleanExtractedPhrase(quoted[1]);
      } else {
        const taskPlanMatch = clean.match(
          /\b(?:attivit[àa]|task|compit[oi])\s+(.+?)\s+(?:del|nel|dal)\s+pian[oi]\s+(.+)$/i
        );
        if (taskPlanMatch) {
          const taskCandidate = cleanExtractedPhrase(taskPlanMatch[1])
            .replace(/\bcome\s+(?:completat[oa]|in\s+corso|in\s+pausa|annullat[oa])\b/i, "")
            .trim();
          const planCandidate = stripLeadingArticleAndPreposition(taskPlanMatch[2])
            .replace(/\bcome\s+(?:completat[oa]|in\s+corso|in\s+pausa|annullat[oa])\b/i, "")
            .trim();
          if (taskCandidate && !isPurelyGenericTitleNoise(taskCandidate, "task") && !/^\d+$/.test(taskCandidate)) {
            slots.taskTitle = taskCandidate;
          }
          if (planCandidate && !isPurelyGenericTitleNoise(planCandidate, "plan")) {
            slots.targetPlanHint = planCandidate;
          }
        } else if (quoted.length === 1) {
          const q = cleanExtractedPhrase(quoted[0]);
          const planPos = clean.search(/\bpian[oi]\b/i);
          const quotePos = clean.indexOf(quoted[0]);
          if (planPos >= 0 && quotePos > planPos) {
            slots.targetPlanHint = q;
          } else {
            slots.taskTitle = q;
            if (hasPlan) slots.targetPlanHint = extractDomainHint(clean, "plan");
          }
        } else if (hasPlan) {
          slots.targetPlanHint = extractDomainHint(clean, "plan");
        }
      }

      return buildMatch({
        intent: "TRANSITION_PLAN_TASK",
        domain: "plan",
        category: "plan",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di cambio stato attività di un piano.",
      });
    }
  }

  // ==================== 4. OBIETTIVI: STATO / MODIFICA / CREAZIONE ====================
  if (!isNonCommandMutation && hasGoal && !hasPlan) {
    // 4a. Cambio stato obiettivo (completato / in_pausa / attivo)
    let goalStatus: GrowthGoalStatus | undefined;
    if (
      COMPLETE_VERB_REGEX.test(clean) &&
      !READ_ACTION_REGEX.test(clean) &&
      !READ_INTERROGATIVE_REGEX.test(clean)
    ) {
      goalStatus = "completato";
    } else if (PAUSE_VERB_REGEX.test(clean)) {
      goalStatus = "in_pausa";
    } else if (
      RESUME_VERB_REGEX.test(clean) ||
      /\b(?:segna|imposta|metti)\b.*\bcome\s+attivo\b/i.test(clean)
    ) {
      goalStatus = "attivo";
    }

    if (goalStatus) {
      const slots: ConversationalExtractedSlots = {
        goalStatus,
        targetGoalHint: extractDomainHint(clean, "goal"),
        selectionIndex: extractSelectionIndex(clean),
        contextualRef: extractContextualRef(clean),
      };
      return buildMatch({
        intent: "SET_GOAL_STATUS",
        domain: "goal",
        category: "goal",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: `Richiesta esplicita di impostazione stato obiettivo (${goalStatus}).`,
      });
    }

    // 4b. Modifica obiettivo (titolo o descrizione)
    if (EDIT_VERB_REGEX.test(clean)) {
      const slots: ConversationalExtractedSlots = {
        selectionIndex: extractSelectionIndex(clean),
        contextualRef: extractContextualRef(clean),
      };
      const quoted = extractQuotedSegments(clean);
      const descEditMatch = clean.match(
        /\bdescrizione\s+(?:(?:dell['’]?|all['’]?)\s*obiettiv[oi]\s+(.+?)\s+)?(?:in|a|con)\s+(.+)$/i
      );
      const withDescMatch = clean.match(
        /\bobiettiv[oi](?:\s+(.+?))?\s+con\s+(?:nuova\s+)?descrizione\s*[:\-]?\s*(.+)$/i
      );
      const renameNoTargetMatch = clean.match(
        /\bobiettiv[oi]\s+(?:(?:portandol[oa]|cambiandol[oa]|rinominandol[oa]|aggiornandol[oa]|impostandol[oa])\s+(?:in|a)|in|a(?=\s+\d)|con\s+(?:nuovo\s+titolo|titolo)\s*[:\-]?)\s+(.+)$/i
      );
      const renameMatch = clean.match(
        /\bobiettiv[oi]\s+(.+?)\s+(?:(?:portandol[oa]|cambiandol[oa]|rinominandol[oa]|aggiornandol[oa]|impostandol[oa])\s+(?:in|a)|con\s+(?:nuovo\s+titolo|titolo)\s*[:\-]?|in|a(?=\s+\d))\s+(.+)$/i
      );

      if (descEditMatch) {
        if (quoted.length >= 2) {
          const hint = cleanExtractedPhrase(quoted[0]);
          const nextDesc = cleanExtractedPhrase(quoted[1]);
          if (hint && !isPurelyGenericTitleNoise(hint, "goal")) slots.targetGoalHint = hint;
          if (nextDesc && !isVagueEditChangeValue(nextDesc)) slots.newDescription = nextDesc;
        } else {
          if (descEditMatch[1]) {
            const hint = stripLeadingArticleAndPreposition(descEditMatch[1]);
            if (hint && !isPurelyGenericTitleNoise(hint, "goal")) slots.targetGoalHint = hint;
          }
          const nextDesc = cleanExtractedPhrase(descEditMatch[2]);
          if (nextDesc && !isVagueEditChangeValue(nextDesc)) slots.newDescription = nextDesc;
        }
      } else if (withDescMatch) {
        if (quoted.length >= 2) {
          slots.targetGoalHint = cleanExtractedPhrase(quoted[0]);
          const nextDesc = cleanExtractedPhrase(quoted[1]);
          if (nextDesc && !isVagueEditChangeValue(nextDesc)) slots.newDescription = nextDesc;
        } else {
          if (withDescMatch[1]) {
            const hint = stripLeadingArticleAndPreposition(withDescMatch[1]);
            if (hint && !isPurelyGenericTitleNoise(hint, "goal")) slots.targetGoalHint = hint;
          }
          const nextDesc = cleanExtractedPhrase(withDescMatch[2]);
          if (nextDesc && !isVagueEditChangeValue(nextDesc)) slots.newDescription = nextDesc;
        }
      } else if (quoted.length >= 2) {
        const hint = cleanExtractedPhrase(quoted[0]);
        const nextTitle = cleanExtractedPhrase(quoted[1]);
        if (hint && !isPurelyGenericTitleNoise(hint, "goal")) slots.targetGoalHint = hint;
        if (
          nextTitle &&
          !isPurelyGenericTitleNoise(nextTitle, "goal") &&
          !isVagueEditChangeValue(nextTitle)
        ) {
          slots.newTitle = nextTitle;
        }
      } else if (quoted.length === 1) {
        const qMatch = clean.match(
          /(?:"([^"]+)"|(?<![a-zA-ZÀ-ÿ])'([^']+)'|«([^»]+)»|“([^”]+)”)/u
        );
        const qText = cleanExtractedPhrase(quoted[0]);
        const beforeQuote = qMatch && qMatch.index !== undefined ? clean.slice(0, qMatch.index) : clean;
        const afterQuote =
          qMatch && qMatch.index !== undefined ? clean.slice(qMatch.index + qMatch[0].length) : "";
        const quoteIsNewTitle =
          /(?:(?:portandol[oa]|cambiandol[oa]|rinominandol[oa]|aggiornandol[oa]|impostandol[oa])\s+(?:in|a)|(?:in|a|con\s+(?:nuovo\s+titolo|titolo))\s*[:\-]?)\s*$/i.test(
            beforeQuote
          );

        if (quoteIsNewTitle) {
          if (
            qText &&
            !isPurelyGenericTitleNoise(qText, "goal") &&
            !isVagueEditChangeValue(qText)
          ) {
            slots.newTitle = qText;
          }
          slots.targetGoalHint = extractDomainHint(beforeQuote, "goal");
        } else {
          if (qText && !isPurelyGenericTitleNoise(qText, "goal")) {
            slots.targetGoalHint = qText;
          }
          const afterChangeMatch = afterQuote.match(
            /^\s*(?:(?:portandol[oa]|cambiandol[oa]|rinominandol[oa]|aggiornandol[oa]|trasformandol[oa]|impostandol[oa]|facendol[oa]\s+diventare)\s+(?:in|a)|(?:in|a(?=\s+\d)|con\s+(?:nuovo\s+titolo|titolo)\s*[:\-]?))\s+(.+)$/i
          );
          if (afterChangeMatch) {
            const nextTitle = cleanExtractedPhrase(afterChangeMatch[1]);
            if (
              nextTitle &&
              !isPurelyGenericTitleNoise(nextTitle, "goal") &&
              !isVagueEditChangeValue(nextTitle)
            ) {
              slots.newTitle = nextTitle;
            }
          }
        }
      } else {
        const cleanNoTail = stripConservativeEditTail(clean);
        const isQuantRange = QUANT_RANGE_EDIT_REGEX.test(cleanNoTail);
        const quantNewValue = extractQuantitativeGoalEditValue(clean);
        const explicitTargetBeforeQuant = quantNewValue
          ? extractGoalHintBeforeQuantitativeClause(clean)
          : undefined;

        if (quantNewValue && (isQuantRange || !renameNoTargetMatch)) {
          const hintFromRename =
            !isQuantRange && renameMatch ? stripLeadingArticleAndPreposition(renameMatch[1]) : undefined;
          const chosenHint =
            explicitTargetBeforeQuant ??
            (hintFromRename && !isNumericOnlyOrGenericGoalHint(hintFromRename)
              ? hintFromRename
              : undefined);
          if (chosenHint) {
            slots.targetGoalHint = chosenHint;
          }
          slots.newTitle = quantNewValue;
        } else if (
          renameNoTargetMatch &&
          !/^(?:corso|pausa)\b/i.test(cleanExtractedPhrase(renameNoTargetMatch[1]))
        ) {
          const nextTitle = cleanExtractedPhrase(
            stripConservativeEditTail(renameNoTargetMatch[1])
          );
          if (
            nextTitle &&
            !isPurelyGenericTitleNoise(nextTitle, "goal") &&
            !isVagueEditChangeValue(nextTitle)
          ) {
            slots.newTitle = nextTitle;
          }
        } else if (renameMatch) {
          const hint = stripLeadingArticleAndPreposition(renameMatch[1]);
          const nextTitle = cleanExtractedPhrase(stripConservativeEditTail(renameMatch[2]));
          if (hint && !isNumericOnlyOrGenericGoalHint(hint)) {
            slots.targetGoalHint = hint;
          }
          if (
            nextTitle &&
            !isPurelyGenericTitleNoise(nextTitle, "goal") &&
            !isVagueEditChangeValue(nextTitle)
          ) {
            slots.newTitle = nextTitle;
          }
        } else {
          slots.targetGoalHint = extractDomainHint(clean, "goal");
        }
      }

      return buildMatch({
        intent: "EDIT_GOAL",
        domain: "goal",
        category: "goal",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di modifica obiettivo personale.",
      });
    }

    // 4c. Creazione obiettivo
    if (
      CREATE_VERB_REGEX.test(clean) &&
      !READ_ACTION_REGEX.test(clean) &&
      !READ_INTERROGATIVE_REGEX.test(clean) &&
      !/\bcome\s+(?:posso|faccio|fare)\b/i.test(clean)
    ) {
      const slots = extractGoalCreationSlots(clean);
      return buildMatch({
        intent: "CREATE_GOAL",
        domain: "goal",
        category: "goal",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di creazione nuovo obiettivo personale.",
      });
    }
  }

  // ==================== 5. PIANI: PAUSA / RICALCOLO / MODIFICA / CREAZIONE ====================
  if (!isNonCommandMutation && hasPlan && !hasTask) {
    // 5a. Pausa o ripresa piano
    if (PAUSE_VERB_REGEX.test(clean) || RESUME_VERB_REGEX.test(clean)) {
      const planPauseAction = PAUSE_VERB_REGEX.test(clean) ? "pause" : "resume";
      const slots: ConversationalExtractedSlots = {
        planPauseAction,
        targetPlanHint: extractDomainHint(clean, "plan"),
        selectionIndex: extractSelectionIndex(clean),
        contextualRef: extractContextualRef(clean),
      };
      return buildMatch({
        intent: "TOGGLE_PLAN_PAUSE",
        domain: "plan",
        category: "plan",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: `Richiesta esplicita di ${planPauseAction === "pause" ? "pausa" : "ripresa"} piano.`,
      });
    }

    // 5b. Ricalcolo piano
    if (RECALCULATE_VERB_REGEX.test(clean)) {
      const minutes = extractDailyMinutesLimit(clean);
      const slots: ConversationalExtractedSlots = {
        targetPlanHint: extractDomainHint(clean, "plan"),
        dailyMinutesLimit: minutes,
        selectionIndex: extractSelectionIndex(clean),
        contextualRef: extractContextualRef(clean),
        recalculateReason: clean,
      };
      return buildMatch({
        intent: "RECALCULATE_PLAN",
        domain: "plan",
        category: "plan",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di ricalcolo/riprogrammazione piano.",
      });
    }

    // 5c. Modifica piano
    if (EDIT_VERB_REGEX.test(clean)) {
      const minutes = extractDailyMinutesLimit(clean);
      const slots: ConversationalExtractedSlots = {
        dailyMinutesLimit: minutes,
        selectionIndex: extractSelectionIndex(clean),
        contextualRef: extractContextualRef(clean),
      };
      const quoted = extractQuotedSegments(clean);
      const renameMatch = clean.match(
        /\bpian[oi]\s+(.+?)\s+(?:in|con\s+nuovo\s+titolo)\s+(.+)$/i
      );
      const outcomeMatch = clean.match(
        /\b(?:risultato\s+desiderato|descrizione)\s+(?:del\s+pian[oi]\s+(.+?)\s+)?(?:in|a|con)\s+(.+)$/i
      );
      const withOutcomeMatch = clean.match(
        /\bpian[oi]\s+(.+?)\s+con\s+(?:nuov[oa]\s+)?(?:risultato\s+desiderato|descrizione)\s*[:\-]?\s*(.+)$/i
      );

      if (outcomeMatch) {
        if (outcomeMatch[1]) {
          const hint = stripLeadingArticleAndPreposition(outcomeMatch[1]);
          if (hint && !isPurelyGenericTitleNoise(hint, "plan")) slots.targetPlanHint = hint;
        }
        slots.newDescription = cleanExtractedPhrase(outcomeMatch[2]);
      } else if (withOutcomeMatch) {
        if (quoted.length >= 2) {
          slots.targetPlanHint = cleanExtractedPhrase(quoted[0]);
          slots.newDescription = cleanExtractedPhrase(quoted[1]);
        } else {
          const hint = stripLeadingArticleAndPreposition(withOutcomeMatch[1]);
          const nextDesc = cleanExtractedPhrase(withOutcomeMatch[2]);
          if (hint && !isPurelyGenericTitleNoise(hint, "plan")) slots.targetPlanHint = hint;
          if (nextDesc) slots.newDescription = nextDesc;
        }
      } else if (renameMatch && minutes === undefined) {
        if (quoted.length >= 2) {
          slots.targetPlanHint = cleanExtractedPhrase(quoted[0]);
          slots.newTitle = cleanExtractedPhrase(quoted[1]);
        } else {
          const hint = stripLeadingArticleAndPreposition(renameMatch[1]);
          const nextTitle = cleanExtractedPhrase(renameMatch[2]);
          if (hint && !isPurelyGenericTitleNoise(hint, "plan")) slots.targetPlanHint = hint;
          if (nextTitle && !isPurelyGenericTitleNoise(nextTitle, "plan")) slots.newTitle = nextTitle;
        }
      } else {
        slots.targetPlanHint = extractDomainHint(clean, "plan");
      }

      return buildMatch({
        intent: "EDIT_PLAN",
        domain: "plan",
        category: "plan",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di modifica dettagli del piano.",
      });
    }

    // 5d. Creazione piano
    if (
      CREATE_VERB_REGEX.test(clean) &&
      !READ_ACTION_REGEX.test(clean) &&
      !READ_INTERROGATIVE_REGEX.test(clean) &&
      !/\bcome\s+(?:posso|faccio|fare)\b/i.test(clean)
    ) {
      const slots = extractPlanCreationSlots(clean);
      return buildMatch({
        intent: "CREATE_PLAN",
        domain: "plan",
        category: "plan",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di creazione nuovo piano personale.",
      });
    }
  }

  // ==================== 6. LETTURA / CONSULTAZIONE E RIEPILOGHI ====================
  const isReadCandidate =
    READ_ACTION_REGEX.test(clean) ||
    READ_INTERROGATIVE_REGEX.test(clean) ||
    DIRECT_POSSESSIVE_DOMAIN_REGEX.test(clean);

  const hasReadScopeCue =
    PERSONAL_STORED_CUE_REGEX.test(clean) ||
    (READ_ACTION_REGEX.test(clean) && extractQuotedSegments(clean).length > 0) ||
    /\b(timeline|cronologia|riflessione settimanale|bilancio settimanale|riepilogo progressi|progressi)\b/i.test(
      clean
    );

  if (
    isReadCandidate &&
    hasReadScopeCue &&
    !INFORMATIONAL_QUESTION_CUE_REGEX.test(clean) &&
    !NEGATIVE_MODAL_MUTATION_REGEX.test(clean)
  ) {
    // 6a. Riflessione settimanale
    if (
      /\b(riflessione|bilancio|resoconto|riepilogo|andamento|com'?è andata)\b/i.test(clean) &&
      /\b(settimanal[ei]|questa settimana|della settimana|ultimi 7 giorni)\b/i.test(clean)
    ) {
      return buildMatch({
        intent: "READ_WEEKLY_REFLECTION",
        domain: "progress",
        category: "read",
        slots: {},
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta di riflessione o bilancio settimanale.",
      });
    }

    // 6b. Timeline / Cronologia
    if (/\b(timeline|cronologia|storico)\b/i.test(clean)) {
      return buildMatch({
        intent: "READ_TIMELINE",
        domain: "progress",
        category: "read",
        slots: {},
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta di consultazione cronologia/timeline dei progressi.",
      });
    }

    // 6c. Riepilogo progressi (inclusi casi multi-dominio obiettivi+piani o traguardi)
    if (hasProgress || (hasGoal && hasPlan)) {
      const slots: ConversationalExtractedSlots = {};
      if (hasPlan && !hasGoal) slots.targetPlanHint = extractDomainHint(clean, "plan");
      if (hasGoal && !hasPlan) slots.targetGoalHint = extractDomainHint(clean, "goal");
      return buildMatch({
        intent: "READ_PROGRESS_SUMMARY",
        domain: "progress",
        category: "read",
        slots,
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di consultazione progressi o riepilogo complessivo.",
      });
    }

    // 6d. Lettura piani
    if (hasPlan) {
      const contextualRef = extractContextualRef(clean);
      const explicitSinglePlan =
        /\bpiano\b/i.test(clean) || extractQuotedSegments(clean).length > 0;
      const targetPlanHint = explicitSinglePlan ? extractDomainHint(clean, "plan") : undefined;
      return buildMatch({
        intent: "READ_PLANS",
        domain: "plan",
        category: "read",
        slots: {
          targetPlanHint,
          selectionIndex: extractSelectionIndex(clean),
          ...(contextualRef ? { contextualRef } : {}),
        },
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di consultazione piani salvati.",
      });
    }

    // 6e. Lettura obiettivi
    if (hasGoal) {
      const contextualRef = extractContextualRef(clean);
      const explicitSingleGoal =
        /\bobiettivo\b/i.test(clean) || extractQuotedSegments(clean).length > 0;
      const targetGoalHint = explicitSingleGoal ? extractDomainHint(clean, "goal") : undefined;
      return buildMatch({
        intent: "READ_GOALS",
        domain: "goal",
        category: "read",
        slots: {
          targetGoalHint,
          selectionIndex: extractSelectionIndex(clean),
          ...(contextualRef ? { contextualRef } : {}),
        },
        rawInput,
        effectiveInput: clean,
        fromClarification,
        clearClarification,
        reason: "Richiesta esplicita di consultazione obiettivi salvati.",
      });
    }
  }

  return buildUnmatched(
    rawInput,
    "Nessun intento operativo univoco rilevato: delegato al percorso CHAT/Coordinatore standard.",
    { clearClarification }
  );
}

/**
 * Parser deterministico V2.1 per richieste conversazionali su obiettivi, piani e progressi.
 * Non produce alcun effetto collaterale e non modifica dati o consensi.
 */
export function parseConversationalIntentV2(
  input: string,
  pendingClarification?: PendingClarificationState | null,
  recentContext?: ConversationalRecentContext | null,
  nowIso?: string
): ConversationalParseResult {
  const clean = input.trim();
  if (!clean || clean.length < 1) {
    return buildUnmatched(input, "Input vuoto.", {
      clearClarification: Boolean(pendingClarification),
    });
  }

  if (
    HARD_CRISIS_PATTERNS.some((p) => p.test(clean)) ||
    isCrisisOrClinicalContent(clean)
  ) {
    return buildUnmatched(input, "Contenuto di crisi o clinico: delegato al Safety Engine.", {
      clearClarification: Boolean(pendingClarification),
    });
  }

  if (!pendingClarification) {
    return parseFreshConversationalInput(input, false, false, recentContext, nowIso);
  }

  // ==================== GESTIONE CHIARIMENTO MULTI-TURNO ====================
  if (CLARIFICATION_CANCEL_REGEX.test(clean)) {
    return buildUnmatched(input, "Chiarimento annullato o interrotto dall'utente.", {
      clearClarification: true,
      cancelledClarification: true,
    });
  }

  // Se l'utente formula un nuovo comando operativo completo (es. "Mostrami i miei piani"),
  // invalida il vecchio chiarimento e processa il nuovo comando.
  // Se però era in attesa dei nuovi campi edit_changes sullo stesso intento/dominio senza nuovo target esplicito,
  // preserva il target già identificato dal chiarimento precedente.
  const freshAttempt = parseFreshConversationalInput(input, false, true, recentContext, nowIso);
  if (freshAttempt.matched) {
    const isSameEditChangesClarification =
      pendingClarification.missingField === "edit_changes" &&
      freshAttempt.intent === pendingClarification.intent &&
      freshAttempt.domain === pendingClarification.domain;
    const hasEffectiveEditChange =
      Boolean(freshAttempt.slots.newTitle?.trim()) ||
      Boolean(freshAttempt.slots.newDescription?.trim()) ||
      freshAttempt.slots.dailyMinutesLimit !== undefined;

    if (isSameEditChangesClarification) {
      if (hasEffectiveEditChange) {
        if (
          !freshAttempt.slots.targetGoalHint &&
          !freshAttempt.slots.targetPlanHint &&
          !freshAttempt.slots.resolvedTargetId &&
          !freshAttempt.slots.selectionIndex &&
          !freshAttempt.slots.contextualRef &&
          pendingClarification.partialSlots.resolvedTargetId
        ) {
          return {
            ...freshAttempt,
            slots: {
              ...pendingClarification.partialSlots,
              ...freshAttempt.slots,
            },
            fromClarification: true,
          };
        }
        return freshAttempt;
      }
      // freshAttempt non contiene modifiche effettive (newTitle/newDescription/dailyMinutesLimit):
      // prosegue nel ramo dedicato edit_changes preservando resolvedTargetId e contesto.
    } else {
      return freshAttempt;
    }
  }

  if (isLikelyTopicChangeOrChatDuringClarification(clean)) {
    return buildUnmatched(
      input,
      "Cambio argomento o richiesta CHAT durante il chiarimento: stato di chiarimento invalidato.",
      {
        clearClarification: true,
        topicChanged: true,
      }
    );
  }

  const mergedSlots: ConversationalExtractedSlots = {
    ...pendingClarification.partialSlots,
  };
  const missing = pendingClarification.missingField;

  if (missing === "goal_title" || missing === "plan_goal") {
    const cleanedTitle = cleanExtractedPhrase(
      clean.replace(
        /^(?:si chiama|chiamalo|chiamiamolo|il titolo [èe]|titolo\s*:|vorrei|per)\s+/i,
        ""
      )
    );
    const kind = missing === "goal_title" ? "goal" : "plan";
    if (!cleanedTitle || isPurelyGenericTitleNoise(cleanedTitle, kind)) {
      return buildUnmatched(
        input,
        "Risposta di chiarimento non riconosciuta come titolo valido: chiarimento invalidato.",
        { clearClarification: true, topicChanged: true }
      );
    }
    mergedSlots.title = cleanedTitle;
    const mins = extractDailyMinutesLimit(cleanedTitle);
    if (mins !== undefined && mergedSlots.dailyMinutesLimit === undefined) {
      mergedSlots.dailyMinutesLimit = mins;
    }
    const horizon = extractHorizon(cleanedTitle);
    if (horizon && !mergedSlots.horizon) {
      mergedSlots.horizon = horizon;
    }

    return buildMatch({
      intent: pendingClarification.intent,
      domain: pendingClarification.domain,
      category: pendingClarification.intent.startsWith("CREATE_PLAN") ? "plan" : "goal",
      slots: mergedSlots,
      rawInput: input,
      effectiveInput: `${pendingClarification.originalInput} -> ${cleanedTitle}`,
      fromClarification: true,
      clearClarification: true,
      reason: `Chiarimento multi-turno completato per ${missing}.`,
    });
  }

  if (missing === "step_title") {
    const cleanedStep = cleanExtractedPhrase(
      clean.replace(/^(?:il passaggio [èe]|aggiungi|passaggio\s*:)\s+/i, "")
    );
    if (!cleanedStep || isPurelyGenericTitleNoise(cleanedStep, "step")) {
      return buildUnmatched(
        input,
        "Risposta non valida come nome passaggio: chiarimento invalidato.",
        { clearClarification: true, topicChanged: true }
      );
    }
    mergedSlots.stepTitle = cleanedStep;
    return buildMatch({
      intent: pendingClarification.intent,
      domain: "goal",
      category: "goal",
      slots: mergedSlots,
      rawInput: input,
      effectiveInput: `${pendingClarification.originalInput} -> ${cleanedStep}`,
      fromClarification: true,
      clearClarification: true,
      reason: "Chiarimento multi-turno completato per nome passaggio.",
    });
  }

  if (missing === "edit_changes") {
    const minutes = extractDailyMinutesLimit(clean);
    if (minutes !== undefined && pendingClarification.domain === "plan") {
      mergedSlots.dailyMinutesLimit = minutes;
    }
    const descMatch = clean.match(
      /^(?:(?:vorrei|voglio)\s+)?(?:impostare|cambiare|modificare|aggiornare|portare|mettere)?\s*(?:(?:l[oa]\s+|il\s+|una\s+|come\s+)?(?:nuov[oa]\s+)?(?:descrizione|risultato(?:\s+desiderato)?))(?:\s+(?:in|a|come))?\s*[:\-]?\s+(.+)$/i
    );
    if (descMatch) {
      const nextDesc = cleanExtractedPhrase(descMatch[1]);
      if (nextDesc && !isVagueEditChangeValue(nextDesc)) {
        mergedSlots.newDescription = nextDesc;
      }
    } else if (minutes === undefined || pendingClarification.domain !== "plan") {
      if (pendingClarification.domain === "goal") {
        const strippedTail = stripConservativeEditTail(clean);
        const quantVal = extractQuantitativeGoalEditValue(clean);
        const bareVal = strippedTail.match(QUANT_BARE_VALUE_REGEX);
        const candidate =
          quantVal ??
          (bareVal && bareVal[1] && isPositiveMetricValue(bareVal[1])
            ? cleanExtractedPhrase(bareVal[1])
            : stripEditValueWrappers(clean));
        if (
          candidate &&
          !isPurelyGenericTitleNoise(candidate, "goal") &&
          !isVagueEditChangeValue(candidate) &&
          !STANDALONE_CONSERVATIVE_CLAUSE_REGEX.test(candidate)
        ) {
          mergedSlots.newTitle = candidate;
        }
      } else {
        const nextTitle = stripEditValueWrappers(clean);
        if (
          nextTitle &&
          !isPurelyGenericTitleNoise(nextTitle, "plan") &&
          !isVagueEditChangeValue(nextTitle)
        ) {
          mergedSlots.newTitle = nextTitle;
        }
      }
    }
    return buildMatch({
      intent: pendingClarification.intent,
      domain: pendingClarification.domain,
      category: pendingClarification.domain === "plan" ? "plan" : "goal",
      slots: mergedSlots,
      rawInput: input,
      effectiveInput: `${pendingClarification.originalInput} -> ${clean}`,
      fromClarification: true,
      clearClarification: true,
      reason: "Chiarimento multi-turno completato per modifica campi.",
    });
  }

  if (
    missing === "target_goal" ||
    missing === "target_plan" ||
    missing === "target_step" ||
    missing === "target_task"
  ) {
    const selIndex = extractSelectionIndex(clean);
    const cleanedAnswer = stripLeadingArticleAndPreposition(clean);

    if (selIndex !== undefined) {
      const opt = pendingClarification.options?.find((o) => o.index === selIndex);
      const isSubItemIntent =
        pendingClarification.intent === "TOGGLE_GOAL_STEP" ||
        pendingClarification.intent === "TRANSITION_PLAN_TASK";
      if (!opt || (!isSubItemIntent && (missing === "target_goal" || missing === "target_plan")) || missing === "target_step" || missing === "target_task") {
        mergedSlots.selectionIndex = selIndex;
      }
      if (opt) {
        if (missing === "target_goal") {
          mergedSlots.resolvedTargetId = opt.id;
          mergedSlots.targetGoalHint = opt.label;
        } else if (missing === "target_plan") {
          mergedSlots.resolvedTargetId = opt.id;
          mergedSlots.targetPlanHint = opt.label;
        } else if (missing === "target_step") {
          mergedSlots.resolvedSubItemId = opt.id;
          mergedSlots.stepTitle = opt.label;
          if (opt.parentId) mergedSlots.resolvedTargetId = opt.parentId;
        } else if (missing === "target_task") {
          mergedSlots.resolvedSubItemId = opt.id;
          mergedSlots.taskTitle = opt.label;
          if (opt.parentId) mergedSlots.resolvedTargetId = opt.parentId;
        }
      }
      return buildMatch({
        intent: pendingClarification.intent,
        domain: pendingClarification.domain,
        category: pendingClarification.domain === "plan" ? "plan" : "goal",
        slots: mergedSlots,
        rawInput: input,
        effectiveInput: `${pendingClarification.originalInput} -> ${clean}`,
        fromClarification: true,
        clearClarification: true,
        reason: `Selezione opzione #${selIndex} durante chiarimento.`,
      });
    }

    // Match per titolo tra le opzioni proposte
    const normAnswer = normalizeText(cleanedAnswer);
    const matchedOpt = pendingClarification.options?.find((o) => {
      const normLabel = normalizeText(o.label);
      return normLabel === normAnswer || normLabel.includes(normAnswer) || normAnswer.includes(normLabel);
    });

    if (matchedOpt) {
      if (missing === "target_goal") {
        mergedSlots.resolvedTargetId = matchedOpt.id;
        mergedSlots.targetGoalHint = matchedOpt.label;
      } else if (missing === "target_plan") {
        mergedSlots.resolvedTargetId = matchedOpt.id;
        mergedSlots.targetPlanHint = matchedOpt.label;
      } else if (missing === "target_step") {
        mergedSlots.resolvedSubItemId = matchedOpt.id;
        mergedSlots.stepTitle = matchedOpt.label;
        if (matchedOpt.parentId) mergedSlots.resolvedTargetId = matchedOpt.parentId;
      } else if (missing === "target_task") {
        mergedSlots.resolvedSubItemId = matchedOpt.id;
        mergedSlots.taskTitle = matchedOpt.label;
        if (matchedOpt.parentId) mergedSlots.resolvedTargetId = matchedOpt.parentId;
      }

      return buildMatch({
        intent: pendingClarification.intent,
        domain: pendingClarification.domain,
        category: pendingClarification.domain === "plan" ? "plan" : "goal",
        slots: mergedSlots,
        rawInput: input,
        effectiveInput: `${pendingClarification.originalInput} -> ${matchedOpt.label}`,
        fromClarification: true,
        clearClarification: true,
        reason: `Selezione entità "${matchedOpt.label}" durante chiarimento.`,
      });
    }

    // Se l'utente scrive un altro nome breve senza domanda (es. un titolo inesistente), lo passiamo al resolver
    // che restituirà "not_found" senza inventare nulla, purché non sia troppo lungo o conversazionale.
    if (cleanedAnswer.length > 0 && cleanedAnswer.split(/\s+/).length <= 5 && !/\?$/.test(clean)) {
      if (missing === "target_goal") mergedSlots.targetGoalHint = cleanedAnswer;
      else if (missing === "target_plan") mergedSlots.targetPlanHint = cleanedAnswer;
      else if (missing === "target_step") mergedSlots.stepTitle = cleanedAnswer;
      else if (missing === "target_task") mergedSlots.taskTitle = cleanedAnswer;

      return buildMatch({
        intent: pendingClarification.intent,
        domain: pendingClarification.domain,
        category: pendingClarification.domain === "plan" ? "plan" : "goal",
        slots: mergedSlots,
        rawInput: input,
        effectiveInput: `${pendingClarification.originalInput} -> ${cleanedAnswer}`,
        fromClarification: true,
        clearClarification: true,
        reason: "Riferimento target fornito nel turno di chiarimento.",
      });
    }
  }

  return buildUnmatched(
    input,
    "Risposta non compatibile con il chiarimento atteso: chiarimento invalidato in sicurezza.",
    { clearClarification: true, topicChanged: true }
  );
}
