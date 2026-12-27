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


test("low energy and high stress exclude medium- and high-effort missions", () => {
  const lowEnergy = generateAdaptiveMissionsLocal(
    makeContext({ availableMinutes: 30, energyLevel: "bassa", recentStress: 2 }),
    20,
    "2026-12-27T11:00:00.000Z"
  );
  const highStress = generateAdaptiveMissionsLocal(
    makeContext({ availableMinutes: 30, energyLevel: "buona", recentStress: 8 }),
    20,
    "2026-12-27T11:01:00.000Z"
  );

  assert.ok(lowEnergy.missions.length > 0);
  assert.ok(highStress.missions.length > 0);
  assert.ok(lowEnergy.missions.every((mission) => mission.effortLevel === "basso"));
  assert.ok(highStress.missions.every((mission) => mission.effortLevel === "basso"));
  assert.ok(lowEnergy.missions.every((mission) => mission.estimatedMinutes <= 30));
  assert.ok(highStress.missions.every((mission) => mission.estimatedMinutes <= 30));
});

test("rejected and cancelled missions are not resurrected by the fallback pool", () => {
  const initial = generateAdaptiveMissionsLocal(
    makeContext({ availableMinutes: 30, energyLevel: "buona", recentStress: 2 }),
    100,
    "2026-12-27T11:05:00.000Z"
  );
  assert.ok(initial.missions.length > 0);

  const rejected = initial.missions.map((mission, index) => ({
    ...mission,
    status: index % 2 === 0 ? "rifiutata" as const : "annullata" as const,
  }));
  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 30,
      energyLevel: "buona",
      recentStress: 2,
      existingMissions: rejected,
    }),
    100,
    "2026-12-27T11:10:00.000Z"
  );

  assert.equal(result.missions.length, 0);
  assert.equal(result.fallbackUsed, true);
  assert.ok(result.fallbackReason?.includes("Non ho trovato una missione compatibile"));
});

test("high-effort progression offers alternatives when the previous high-effort mission was rejected", () => {
  const seed = generateAdaptiveMissionsLocal(
    makeContext({ availableMinutes: 30, energyLevel: "buona", recentStress: 2 }),
    3,
    "2026-12-27T10:00:00.000Z"
  );
  const firstCompleted = seed.missions.slice(0, 2).map((mission) => ({
    ...mission,
    status: "completata" as const,
  }));
  const rejectedHighEffort = {
    ...seed.missions[2],
    title: "Pratica di ascolto profondo e gratitudine",
    effortLevel: "alto" as const,
    status: "rifiutata" as const,
  };

  const result = generateAdaptiveMissionsLocal(
    makeContext({
      availableMinutes: 30,
      energyLevel: "buona",
      recentStress: 2,
      existingMissions: [...firstCompleted, rejectedHighEffort],
    }),
    3,
    "2026-12-27T10:05:00.000Z"
  );

  assert.ok(result.missions.length > 0);
  assert.ok(result.missions.some((mission) => mission.effortLevel === "alto"));
  assert.ok(result.missions.every(
    (mission) => mission.title !== "Pratica di ascolto profondo e gratitudine"
  ));
});

test("high-effort alternatives retain honest duration and substantive instructions", () => {
  const seed = generateAdaptiveMissionsLocal(
    makeContext({ availableMinutes: 30, energyLevel: "buona", recentStress: 2 }),
    3,
    "2026-12-27T10:09:00.000Z"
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
    "2026-12-27T10:10:00.000Z"
  );
  const addedHighEffort = result.missions.filter((mission) =>
    ["Dai forma a un'idea creativa", "Costruisci un piano in tre passi",
      "Esplora una situazione da più prospettive"].includes(mission.title)
  );

  assert.equal(addedHighEffort.length, 3);
  for (const mission of addedHighEffort) {
    assert.equal(mission.effortLevel, "alto");
    assert.equal(mission.estimatedMinutes, 15);
    assert.equal(mission.durationLabel, "15 minuti");
    assert.ok(mission.instructions.some((step) => /cinque minuti/i.test(step)));
  }
});

test("new medium-effort alternatives are available without exceeding selected time", () => {
  const result = generateAdaptiveMissionsLocal(
    makeContext({ availableMinutes: 10, energyLevel: "media", recentStress: 3 }),
    20,
    "2026-12-27T10:15:00.000Z"
  );
  const addedMedium = result.missions.filter((mission) =>
    ["Raccogli tre dettagli della giornata", "Prepara un contatto senza fretta"].includes(mission.title)
  );

  assert.equal(addedMedium.length, 2);
  for (const mission of addedMedium) {
    assert.equal(mission.effortLevel, "medio");
    assert.equal(mission.estimatedMinutes, 8);
    assert.equal(mission.durationLabel, "8 minuti");
    assert.ok(mission.estimatedMinutes <= 10);
  }
});
