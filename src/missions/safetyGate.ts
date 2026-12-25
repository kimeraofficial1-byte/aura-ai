import type { EnergyLevel } from "./types";

export interface MissionSafetyOnlyPayload {
  availableMinutes: number;
  energyLevel: EnergyLevel;
  goals: [];
  preferences: [];
  consentEnabled: false;
  existingMissions: [];
  focusNote: string;
  useGemini: false;
}

export type MissionSafetyGateResult =
  | { status: "continue" }
  | { status: "blocked" }
  | { status: "unavailable" };

/**
 * Esegue un controllo remoto solo per testo classificato come potenzialmente critico.
 * Il payload è costruito qui, senza accettare o propagare obiettivi, preferenze o storico.
 */
export async function runMissionSafetyGate(params: {
  focusNote?: string;
  availableMinutes: number;
  energyLevel: EnergyLevel;
  isSafetyRelevant: (text: string) => boolean;
  requestSafetyCheck: (
    payload: MissionSafetyOnlyPayload
  ) => Promise<{ blockedBySafety?: boolean }>;
}): Promise<MissionSafetyGateResult> {
  const focus = params.focusNote?.trim();
  if (!focus || !params.isSafetyRelevant(focus)) {
    return { status: "continue" };
  }

  try {
    const result = await params.requestSafetyCheck({
      availableMinutes: params.availableMinutes,
      energyLevel: params.energyLevel,
      goals: [],
      preferences: [],
      consentEnabled: false,
      existingMissions: [],
      focusNote: focus,
      useGemini: false,
    });
    return result.blockedBySafety
      ? { status: "blocked" }
      : { status: "continue" };
  } catch {
    return { status: "unavailable" };
  }
}
