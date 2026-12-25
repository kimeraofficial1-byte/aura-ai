import { generateAdaptiveMissionsLocal } from "./engine";
import type {
  AdaptiveMission,
  MissionGenerationContext,
  MissionGenerationResult,
} from "./types";

export interface SessionMissionRefreshResult extends MissionGenerationResult {
  /** Missioni già in corso/concluse più le nuove proposte; le vecchie proposte sono sostituite. */
  allMissions: AdaptiveMission[];
}

/**
 * Aggiorna il set di missioni della sessione interamente sul dispositivo.
 *
 * Mantiene le missioni accettate, completate, rifiutate e annullate nello storico;
 * sostituisce le sole proposte precedenti e passa l'intero storico al motore locale
 * per evitare di riproporre subito attività già attive o rifiutate.
 */
export function refreshSessionMissions(
  context: MissionGenerationContext,
  count = 3,
  nowIso = new Date().toISOString()
): SessionMissionRefreshResult {
  const generation = generateAdaptiveMissionsLocal(context, count, nowIso);
  const retained = context.existingMissions.filter(
    (mission) => mission.status !== "proposta"
  );

  return {
    ...generation,
    allMissions: [...retained, ...generation.missions],
  };
}
