import { ThinkingLevel, Type } from "@google/genai";
import { normalizeText } from "../src/memory/privacyFilter";
import {
  generateAdaptiveMissionsLocal,
  parseAndValidateMissionsJson,
} from "../src/missions/engine";
import {
  MISSION_CATEGORIES,
  type EnergyLevel,
  type MissionGenerationContext,
  type MissionGenerationResult,
} from "../src/missions/types";
import { createGeminiClient, getAuraModelName, mapGeminiError } from "./auraAgent";
import { CRISIS_EMERGENCY_REPLY, evaluatePreModelSafety } from "./safety";

const MISSION_GEMINI_TIMEOUT_MS = 22_000;

const MISSIONS_RESPONSE_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    missions: {
      type: Type.ARRAY,
      items: {
        type: Type.OBJECT,
        properties: {
          title: { type: Type.STRING, description: "Titolo breve in italiano." },
          description: { type: Type.STRING, description: "Descrizione accogliente, mai colpevolizzante." },
          category: {
            type: Type.STRING,
            description: `Esattamente una tra: ${MISSION_CATEGORIES.join(", ")}.`,
          },
          estimatedMinutes: { type: Type.INTEGER, description: "Durata stimata in minuti." },
          effortLevel: {
            type: Type.STRING,
            description: "Uno tra: basso, medio, alto.",
          },
          goal: { type: Type.STRING, description: "Obiettivo semplice collegato al contesto reale." },
          instructions: {
            type: Type.ARRAY,
            items: { type: Type.STRING },
            description: "Da 2 a 4 istruzioni pratiche e chiare.",
          },
          adaptationNote: {
            type: Type.STRING,
            description: "Breve nota su come è stata adattata a tempo/energia.",
          },
        },
        required: [
          "title",
          "description",
          "category",
          "estimatedMinutes",
          "effortLevel",
          "goal",
          "instructions",
        ],
      },
    },
  },
  required: ["missions"],
};

export interface ValidatedMissionRequest extends MissionGenerationContext {
  useGemini: boolean;
}

export function validateMissionGenerateRequest(
  rawBody: unknown
): { ok: true; data: ValidatedMissionRequest } | { ok: false; error: string } {
  if (!rawBody || typeof rawBody !== "object") {
    return { ok: false, error: "Formato della richiesta missioni non valido." };
  }

  const body = rawBody as Record<string, unknown>;
  const availableMinutes =
    typeof body.availableMinutes === "number" && Number.isFinite(body.availableMinutes)
      ? Math.max(2, Math.min(60, Math.round(body.availableMinutes)))
      : 10;

  const energyLevel: EnergyLevel =
    body.energyLevel === "bassa" ||
    body.energyLevel === "media" ||
    body.energyLevel === "buona"
      ? body.energyLevel
      : "media";

  const collectStrings = (val: unknown, maxLen = 200): string[] => {
    if (!Array.isArray(val)) return [];
    return val
      .filter((x): x is string => typeof x === "string")
      .map((x) => x.trim().slice(0, maxLen))
      .filter((x) => x.length > 0)
      .slice(0, 10);
  };

  // Mantiene il controllo di sicurezza pre-modello su eventuali testi di crisi in ingresso,
  // escludendo invece ogni dato personale dal payload validato (Opzione B / C1).
  const candidateSafetyTexts = [
    typeof body.focusNote === "string" ? body.focusNote.trim().slice(0, 400) : "",
    ...collectStrings(body.goals),
    ...collectStrings(body.preferences),
  ].filter(Boolean);
  const crisisTrigger = candidateSafetyTexts.find(
    (text) => evaluatePreModelSafety(text).crisisDetected
  );

  return {
    ok: true,
    data: {
      availableMinutes,
      energyLevel,
      goals: [],
      preferences: [],
      recentMood: undefined,
      recentStress: undefined,
      emotionalAnalysis: null,
      consentEnabled: false,
      existingMissions: [],
      focusNote: crisisTrigger,
      useGemini: body.useGemini !== false,
    },
  };
}

function checkMissionContextSafety(ctx: MissionGenerationContext): boolean {
  const textsToCheck = [
    ctx.focusNote ?? "",
    ...ctx.goals,
    ...ctx.preferences,
  ].filter(Boolean);

  return textsToCheck.some((text) => evaluatePreModelSafety(text).crisisDetected);
}

function buildMissionGeminiPrompt(ctx: MissionGenerationContext): string {
  // Opzione B (C1): esclude completamente goals, preferences, recentMood, recentStress,
  // emotionalAnalysis, existingMissions e focusNote dal prompt Gemini.
  return [
    `Tempo disponibile dichiarato: massimo ${ctx.availableMinutes} minuti per missione.`,
    `Livello di energia attuale: ${ctx.energyLevel}. (Se 'bassa', usa solo effortLevel='basso'.)`,
    "Dati personali, obiettivi e storico dell'utente non inclusi lato server (modalità neutra senza consenso verificato server-side).",
    "Proponi esclusivamente 3 micro-missioni quotidiane neutre, gentili e accessibili adatte al tempo e all'energia indicati, senza presumere obiettivi, preferenze o stato emotivo dell'utente.",
  ].join("\n");
}

export async function generateAdaptiveMissions(params: {
  context: MissionGenerationContext;
  apiKey?: string;
  useGemini?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  generateJsonFn?: (args: {
    model: string;
    prompt: string;
    systemInstruction: string;
    signal: AbortSignal;
  }) => Promise<string>;
}): Promise<MissionGenerationResult> {
  const { context } = params;

  // 1. SAFETY ENGINE HA PRIORITÀ ASSOLUTA
  if (checkMissionContextSafety(context)) {
    return {
      missions: [],
      source: "local-adaptive",
      askUserPreference: false,
      fallbackUsed: false,
      blockedBySafety: true,
      safetyReply: CRISIS_EMERGENCY_REPLY,
    };
  }

  // Opzione B (C1): minimizzazione stretta su contesto neutro non personale
  const neutralContext: MissionGenerationContext = {
    availableMinutes: context.availableMinutes,
    energyLevel: context.energyLevel,
    goals: [],
    preferences: [],
    recentMood: undefined,
    recentStress: undefined,
    emotionalAnalysis: null,
    consentEnabled: false,
    existingMissions: [],
    focusNote: undefined,
  };

  const localResult = generateAdaptiveMissionsLocal(neutralContext, 3);
  const hasCustomGenerator = typeof params.generateJsonFn === "function";
  const shouldUseGemini =
    params.useGemini !== false && (hasCustomGenerator || Boolean(params.apiKey?.trim()));

  if (!shouldUseGemini || (!hasCustomGenerator && !params.apiKey?.trim())) {
    return {
      ...localResult,
      fallbackUsed: params.useGemini !== false && !params.apiKey?.trim(),
      fallbackReason: !params.apiKey?.trim() ? "MISSING_API_KEY" : undefined,
    };
  }

  const model = getAuraModelName();
  const timeoutMs = params.timeoutMs ?? MISSION_GEMINI_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();

  if (params.signal) {
    if (params.signal.aborted) {
      clearTimeout(timer);
      return { ...localResult, fallbackUsed: true, fallbackReason: "ABORTED" };
    }
    params.signal.addEventListener("abort", onAbort, { once: true });
  }

  const systemInstruction = [
    "Sei il modulo Adaptive Mission Engine di AURA AI.",
    "Genera esattamente 3 micro-missioni di benessere quotidiane neutre e gentili in italiano.",
    `Categorie consentite (esatte): ${MISSION_CATEGORIES.join(", ")}.`,
    "REGOLE RIGOROSE:",
    "- NON inventare obiettivi, preferenze, check-in o ricordi non forniti nel prompt.",
    "- NON formulare diagnosi cliniche né usare tono colpevolizzante, classifiche o pressioni.",
    "- Rispetta rigorosamente il limite di tempo disponibile e riduci l'impegno a 'basso' se l'energia è bassa.",
    "- Restituisci esclusivamente JSON valido conforme allo schema.",
  ].join("\n");

  const thinkingLevel = model.includes("gemini-3.1-flash-lite")
    ? ThinkingLevel.MINIMAL
    : ThinkingLevel.LOW;

  try {
    const prompt = buildMissionGeminiPrompt(neutralContext);
    let rawText = "";
    if (params.generateJsonFn) {
      rawText = await params.generateJsonFn({
        model,
        prompt,
        systemInstruction,
        signal: controller.signal,
      });
    } else {
      const ai = createGeminiClient(params.apiKey ?? "");
      const response = await ai.models.generateContent({
        model,
        contents: prompt,
        config: {
          systemInstruction,
          responseMimeType: "application/json",
          responseSchema: MISSIONS_RESPONSE_SCHEMA,
          thinkingConfig: { thinkingLevel },
          abortSignal: controller.signal,
        },
      });
      rawText = response.text ?? "";
    }

    const parsed = parseAndValidateMissionsJson(rawText, {
      maxMinutes: context.availableMinutes,
      energyLevel: context.energyLevel,
      source: "gemini-json",
    });

    if (!parsed.ok) {
      return {
        ...localResult,
        fallbackUsed: true,
        fallbackReason: "INVALID_JSON_SCHEMA",
      };
    }

    const rejectedSet = new Set(
      context.existingMissions
        .filter((m) => m.status === "rifiutata" || m.status === "annullata")
        .map((m) => normalizeText(m.title))
    );
    const filteredMissions = parsed.missions.filter(
      (m) => !rejectedSet.has(normalizeText(m.title))
    );

    if (filteredMissions.length === 0) {
      return {
        ...localResult,
        fallbackUsed: true,
        fallbackReason: "FILTERED_REJECTED_MISSIONS",
      };
    }

    return {
      missions: filteredMissions,
      source: "gemini-json",
      askUserPreference: localResult.askUserPreference,
      preferencePrompt: localResult.preferencePrompt,
      fallbackUsed: false,
    };
  } catch (error) {
    const mapped = mapGeminiError(error);
    return {
      ...localResult,
      fallbackUsed: true,
      fallbackReason: mapped.code,
    };
  } finally {
    clearTimeout(timer);
    params.signal?.removeEventListener("abort", onAbort);
  }
}
