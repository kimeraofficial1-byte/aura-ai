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


test("mission goals are attached only when meaningful words match the activity", () => {
  const goal = "Prendermi 10 minuti di pausa durante la giornata, senza sentirmi in colpa.";
  const result = generateAdaptiveMissionsLocal(makeContext({ goals: [goal] }), 12);

  const pauseMission = result.missions.find(
    (mission) => mission.title === "Pausa di disconnessione breve"
  );
  const creativeMission = result.missions.find(
    (mission) => mission.title === "Esprimiti su carta libera"
  );

  assert.ok(pauseMission);
  assert.ok(pauseMission.goal.includes(goal));
  assert.ok(creativeMission);
  assert.equal(creativeMission.goal.includes(goal), false);
});

test("generic wording alone does not attach an unrelated personal goal", () => {
  const goal = "Senza sentirmi in colpa durante la giornata.";
  const result = generateAdaptiveMissionsLocal(makeContext({ goals: [goal] }), 12);

  for (const mission of result.missions) {
    assert.equal(mission.goal.includes(goal), false);
  }
});


test("explicit rest-without-movement preference excludes movement and non-rest activities", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 5,
      energyLevel: "bassa",
      focusNote: "Vorrei solo riposare, senza muovermi",
    }),
    3,
    "2026-12-26T10:00:00.000Z"
  );

  assert.ok(result.missions.length > 0);
  for (const mission of result.missions) {
    assert.ok(
      mission.category === "Pausa e recupero" ||
      mission.category === "Respirazione e rilassamento"
    );
    assert.notEqual(mission.category, "Movimento leggero");
    assert.ok(mission.estimatedMinutes <= 5);
  }
});


test("rejecting rest does not activate the rest-only preference guard", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 20,
      energyLevel: "buona",
      recentStress: 2,
      focusNote: "Non voglio riposare, preferisco muovermi e fare qualcosa di attivo",
    }),
    12,
    "2026-12-26T12:00:00.000Z"
  );

  assert.ok(result.missions.some((mission) => mission.category === "Movimento leggero"));
  // A positive movement preference should not also require a creative mission.
  assert.ok(result.missions.every((mission) => mission.category !== "Pausa e recupero"));
});

test("five-minute availability never truncates a longer mission into a false five-minute label", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({ availableMinutes: 5, energyLevel: "bassa" }),
    12,
    "2026-12-26T10:00:00.000Z"
  );

  for (const mission of result.missions) {
    assert.ok(mission.estimatedMinutes <= 5);
    assert.notEqual(mission.title, "Pratica di ascolto profondo e gratitudine");
    assert.notEqual(mission.title, "Esprimiti su carta libera");
  }
});


test("rest-without-movement preference offers a genuinely passive pause", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 5,
      energyLevel: "bassa",
      goals: ["Prendermi 10 minuti di pausa durante la giornata, senza sentirmi in colpa."],
      focusNote: "Vorrei solo riposare, senza muovermi",
    }),
    3,
    "2026-12-26T10:00:00.000Z"
  );

  assert.ok(
    result.missions.some((mission) => mission.title === "Pausa di quiete senza compiti")
  );
  assert.ok(
    result.missions.every((mission) => mission.category === "Pausa e recupero")
  );
  assert.ok(
    result.missions.every((mission) => mission.title !== "Respiro lento 4-6")
  );
});

test("creative seated preference selects only calm creative missions at the available duration", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 10,
      energyLevel: "bassa",
      goals: ["Prendermi 10 minuti di pausa durante la giornata, senza sentirmi in colpa."],
      focusNote: "Vorrei un'attività creativa, tranquilla, da fare seduto, senza esercizi fisici.",
    }),
    3,
    "2026-12-26T16:00:00.000Z"
  );

  assert.ok(result.missions.length > 0);
  assert.ok(result.missions.every((mission) => mission.category === "Creatività"));
  assert.ok(result.missions.every((mission) => mission.estimatedMinutes <= 10));
  assert.ok(result.missions.every((mission) => mission.effortLevel === "basso"));
  assert.ok(result.missions.every((mission) => mission.category !== "Movimento leggero"));
  assert.ok(result.missions.every((mission) => mission.instructions.some((step) => /siediti|sedut/i.test(step))));
});



test("positive gentle movement request excludes creative activities explicitly", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 10,
      energyLevel: "bassa",
      focusNote: "Vorrei un'attività di movimento molto dolce, senza scrivere, disegnare o fare attività creative.",
    }),
    3,
    "2026-12-26T18:00:00.000Z"
  );

  assert.ok(result.missions.length > 0);
  assert.ok(result.missions.every((mission) => mission.category === "Movimento leggero"));
  assert.ok(result.missions.every((mission) => mission.category !== "Creatività"));
  assert.ok(result.missions.every((mission) => mission.estimatedMinutes <= 10));
  assert.ok(result.missions.every((mission) => mission.effortLevel === "basso"));
});

test("negative creative wording does not become a positive creative preference", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 10,
      energyLevel: "bassa",
      focusNote: "Non voglio scrivere o disegnare; preferisco una pausa tranquilla.",
    }),
    3,
    "2026-12-26T18:05:00.000Z"
  );

  assert.ok(result.missions.length > 0);
  assert.ok(result.missions.every((mission) => mission.category !== "Creatività"));
});

test("positive creative preference remains active when another category is excluded", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 10,
      energyLevel: "bassa",
      focusNote: "Vorrei un'attività creativa, ma senza movimento.",
    }),
    3,
    "2026-12-26T18:10:00.000Z"
  );

  assert.ok(result.missions.length > 0);
  assert.ok(result.missions.every((mission) => mission.category === "Creatività"));
});

test("negative movement wording does not become a positive movement preference", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 10,
      energyLevel: "bassa",
      focusNote: "Non voglio fare movimento; preferisco un'attività creativa.",
    }),
    3,
    "2026-12-26T18:15:00.000Z"
  );

  assert.ok(result.missions.length > 0);
  assert.ok(result.missions.every((mission) => mission.category === "Creatività"));
});

test("no compatible mission returns an explicit explanation", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 1,
      energyLevel: "bassa",
      focusNote: "Vorrei un'attività di movimento molto dolce.",
    }),
    3,
    "2026-12-26T18:20:00.000Z"
  );

  assert.equal(result.missions.length, 0);
  assert.equal(result.fallbackUsed, true);
  assert.ok(result.fallbackReason?.includes("Non ho trovato una missione compatibile"));
});

test("creative seated preference with no movement remains creative, not passive rest", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 10,
      energyLevel: "bassa",
      focusNote: "Vorrei un'attività creativa da seduto, non voglio muovermi.",
    }),
    3,
    "2026-12-26T18:25:00.000Z"
  );

  assert.ok(result.missions.length > 0);
  assert.ok(result.missions.every((mission) => mission.category === "Creatività"));
  assert.ok(result.missions.every((mission) => mission.category !== "Pausa e recupero"));
  assert.ok(result.missions.every((mission) => mission.category !== "Movimento leggero"));
});


test("low energy is a hard constraint and never relabels a higher-effort activity", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 30,
      energyLevel: "bassa",
      recentStress: 2,
    }),
    20,
    "2026-12-27T09:00:00.000Z"
  );

  assert.ok(result.missions.length > 0);
  assert.ok(result.missions.every((mission) => mission.effortLevel === "basso"));
  assert.ok(result.missions.every((mission) =>
    !["Camminata consapevole breve", "Un messaggio leggero a una persona fidata",
      "Pagina di chiarezza interiore", "Pratica di ascolto profondo e gratitudine"].includes(mission.title)
  ));
});

test("medium energy excludes high-effort templates even with ample time", () => {
  const seed = generateAdaptiveMissionsLocal(
    makeContext({ availableMinutes: 30, energyLevel: "buona", recentStress: 2 }),
    3,
    "2026-12-27T09:00:00.000Z"
  );
  const completed = seed.missions.slice(0, 2).map((mission) => ({
    ...mission,
    status: "completata" as const,
  }));
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 30,
      energyLevel: "media",
      recentStress: 2,
      existingMissions: completed,
    }),
    20,
    "2026-12-27T09:05:00.000Z"
  );

  assert.ok(result.missions.every((mission) => mission.effortLevel !== "alto"));
  assert.ok(result.missions.every((mission) =>
    mission.title !== "Pratica di ascolto profondo e gratitudine"
  ));
});

test("high effort is available only when all progression conditions are met", () => {
  const seed = generateAdaptiveMissionsLocal(
    makeContext({ availableMinutes: 30, energyLevel: "buona", recentStress: 2 }),
    3,
    "2026-12-27T09:00:00.000Z"
  );
  const completed = seed.missions.slice(0, 2).map((mission) => ({
    ...mission,
    status: "completata" as const,
  }));
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 30,
      energyLevel: "buona",
      recentStress: 2,
      existingMissions: completed,
    }),
    20,
    "2026-12-27T09:05:00.000Z"
  );

  assert.ok(result.missions.some((mission) =>
    mission.title === "Pratica di ascolto profondo e gratitudine" &&
    mission.effortLevel === "alto"
  ));
});

test("every generated duration label matches its real duration and available time", () => {
  for (const availableMinutes of [5, 10, 15, 30]) {
    const result = generateAdaptiveMissionsLocal(
      makeContext({ availableMinutes, energyLevel: "media" }),
      20,
      "2026-12-27T09:10:00.000Z"
    );

    for (const mission of result.missions) {
      assert.ok(mission.estimatedMinutes <= availableMinutes);
      assert.equal(
        mission.durationLabel,
        mission.estimatedMinutes === 1
          ? "1 minuto"
          : `${mission.estimatedMinutes} minuti`
      );
    }
  }
});


test("fixed-duration mission instructions agree with their declared minutes", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({ availableMinutes: 30, energyLevel: "buona", recentStress: 2 }),
    20,
    "2026-12-27T09:15:00.000Z"
  );
  const byTitle = new Map(result.missions.map((mission) => [mission.title, mission]));

  const quietPause = byTitle.get("Pausa di quiete senza compiti");
  assert.ok(quietPause);
  assert.equal(quietPause.estimatedMinutes, 5);
  assert.ok(quietPause.instructions.some((step) => /cinque minuti/i.test(step)));

  const screenBreak = byTitle.get("Pausa di disconnessione breve");
  assert.ok(screenBreak);
  assert.equal(screenBreak.estimatedMinutes, 4);
  assert.ok(screenBreak.instructions.some((step) => /4 minuti/i.test(step)));

  const creative = byTitle.get("Esprimiti su carta libera");
  assert.ok(creative);
  assert.equal(creative.estimatedMinutes, 10);
  assert.ok(creative.instructions.some((step) => /dieci minuti/i.test(step)));
});
