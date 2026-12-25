import test from "node:test";
import assert from "node:assert/strict";
import { generateAdaptiveMissionsLocal, transitionMissionStatus } from "./engine";
import { refreshSessionMissions } from "./sessionGeneration";
import type { MissionGenerationContext } from "./types";

function makeContext(
  overrides: Partial<MissionGenerationContext> = {}
): MissionGenerationContext {
  return {
    availableMinutes: 10,
    energyLevel: "media",
    goals: [],
    preferences: [],
    consentEnabled: false,
    existingMissions: [],
    ...overrides,
  };
}

test("session refresh replaces old proposals without immediately repeating them", () => {
  const first = generateAdaptiveMissionsLocal(makeContext(), 3, "2026-12-25T10:00:00.000Z");
  const firstTitles = new Set(first.missions.map((mission) => mission.title));

  const refreshed = refreshSessionMissions(
    makeContext({ existingMissions: first.missions }),
    3,
    "2026-12-25T10:05:00.000Z"
  );

  assert.equal(refreshed.allMissions.length, 3);
  assert.equal(refreshed.missions.length, 3);
  for (const mission of refreshed.missions) {
    assert.equal(firstTitles.has(mission.title), false);
    assert.equal(mission.status, "proposta");
  }
});

test("session refresh preserves accepted missions and does not propose them again", () => {
  const first = generateAdaptiveMissionsLocal(makeContext(), 3, "2026-12-25T10:00:00.000Z");
  const accepted = transitionMissionStatus(
    first.missions[0],
    "accettata",
    "2026-12-25T10:01:00.000Z"
  );

  const refreshed = refreshSessionMissions(
    makeContext({ existingMissions: [accepted] }),
    3,
    "2026-12-25T10:05:00.000Z"
  );

  assert.equal(refreshed.allMissions.some((mission) => mission.id === accepted.id), true);
  assert.equal(
    refreshed.missions.some((mission) => mission.title === accepted.title),
    false
  );
  assert.equal(
    new Set(refreshed.allMissions.map((mission) => mission.id)).size,
    refreshed.allMissions.length
  );
});

test("session refresh keeps low-energy suggestions short and low effort", () => {
  const refreshed = refreshSessionMissions(
    makeContext({ energyLevel: "bassa", availableMinutes: 5, recentStress: 8 }),
    3,
    "2026-12-25T10:00:00.000Z"
  );

  assert.equal(refreshed.missions.length, 3);
  for (const mission of refreshed.missions) {
    assert.ok(mission.estimatedMinutes <= 5);
    assert.equal(mission.effortLevel, "basso");
  }
});

test("session refresh uses declared goals locally without requiring AI-memory consent", () => {
  const refreshed = refreshSessionMissions(
    makeContext({
      goals: ["camminata quotidiana all'aperto"],
      consentEnabled: false,
    }),
    3,
    "2026-12-25T10:00:00.000Z"
  );

  assert.ok(
    refreshed.missions.some((mission) =>
      mission.goal.includes("camminata quotidiana all'aperto")
    )
  );
});
