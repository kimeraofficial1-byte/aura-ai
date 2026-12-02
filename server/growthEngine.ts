import { generateLocalPersonalInsights } from "../src/growth/engine";
import type {
  PersonalInsightsContext,
  PersonalInsightsResult,
} from "../src/growth/types";
import { CRISIS_EMERGENCY_REPLY, evaluatePreModelSafety } from "./safety";

export interface ValidatedGrowthInsightsRequest extends PersonalInsightsContext {
  useGemini: boolean;
}

export function validateGrowthInsightsRequest(
  rawBody: unknown
): { ok: true; data: ValidatedGrowthInsightsRequest } | { ok: false; error: string } {
  if (!rawBody || typeof rawBody !== "object") {
    return { ok: false, error: "Formato della richiesta di crescita personale non valido." };
  }

  const body = rawBody as Record<string, unknown>;

  const collectCrisisCandidates = (): string[] => {
    const out: string[] = [];
    if (typeof body.focusPrompt === "string" && body.focusPrompt.trim()) {
      out.push(body.focusPrompt.trim().slice(0, 300));
    }
    if (Array.isArray(body.preferences)) {
      for (const p of body.preferences.slice(0, 10)) {
        if (typeof p === "string" && p.trim()) out.push(p.trim().slice(0, 200));
      }
    }
    if (Array.isArray(body.goals)) {
      for (const g of body.goals.slice(0, 25)) {
        if (!g || typeof g !== "object") continue;
        const rec = g as Record<string, unknown>;
        if (typeof rec.title === "string" && rec.title.trim()) out.push(rec.title.trim());
        if (typeof rec.description === "string" && rec.description.trim()) {
          out.push(rec.description.trim());
        }
        if (Array.isArray(rec.steps)) {
          for (const s of rec.steps.slice(0, 12)) {
            if (s && typeof s === "object" && typeof (s as Record<string, unknown>).title === "string") {
              out.push(String((s as Record<string, unknown>).title));
            }
          }
        }
      }
    }
    return out;
  };

  // Mantiene il controllo di sicurezza pre-modello su eventuali testi di crisi in ingresso,
  // escludendo invece ogni dato personale dal payload validato (Opzione B / C1).
  const crisisTrigger = collectCrisisCandidates().find(
    (text) => evaluatePreModelSafety(text).crisisDetected
  );

  return {
    ok: true,
    data: {
      goals: [],
      preferences: [],
      missions: [],
      checkIns: [],
      emotionalTrends: [],
      latestAnalysis: null,
      consentEnabled: false,
      focusPrompt: crisisTrigger,
      useGemini: body.useGemini !== false,
    },
  };
}

function checkGrowthContextSafety(ctx: PersonalInsightsContext): boolean {
  const texts: string[] = [
    ctx.focusPrompt ?? "",
    ...ctx.preferences,
    ...ctx.goals.flatMap((g) => [
      g.title,
      g.description ?? "",
      ...g.steps.map((s) => s.title),
    ]),
  ].filter(Boolean);

  return texts.some((t) => evaluatePreModelSafety(t).crisisDetected);
}

export async function generatePersonalInsights(params: {
  context: PersonalInsightsContext;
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
}): Promise<PersonalInsightsResult> {
  const { context } = params;

  // 1. SAFETY ENGINE HA SEMPRE LA PRIORITÀ ASSOLUTA
  if (checkGrowthContextSafety(context)) {
    return {
      insights: [],
      insufficientData: false,
      source: "local-reflective",
      fallbackUsed: false,
      blockedBySafety: true,
      safetyReply: CRISIS_EMERGENCY_REPLY,
      generatedAt: new Date().toISOString(),
    };
  }

  // 2. Opzione B (C1): il server non possiede verifica indipendente del consenso.
  // Esclude goals, preferences, missions, checkIns, emotionalTrends e focusPrompt,
  // evitando qualsiasi invio di dati personali a Gemini.
  const neutralContext: PersonalInsightsContext = {
    goals: [],
    preferences: [],
    missions: [],
    checkIns: [],
    emotionalTrends: [],
    latestAnalysis: null,
    consentEnabled: false,
    focusPrompt: undefined,
  };

  return generateLocalPersonalInsights(neutralContext);
}
