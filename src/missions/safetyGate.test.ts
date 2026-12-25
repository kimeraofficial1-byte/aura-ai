import test from "node:test";
import assert from "node:assert/strict";
import { runMissionSafetyGate, type MissionSafetyOnlyPayload } from "./safetyGate";

const base = {
  availableMinutes: 10,
  energyLevel: "media" as const,
  isSafetyRelevant: (text: string) => text.includes("controllo"),
};

test("ordinary mission generation does not make a remote safety request", async () => {
  let calls = 0;
  const result = await runMissionSafetyGate({
    ...base,
    focusNote: "qualcosa di tranquillo",
    requestSafetyCheck: async () => {
      calls += 1;
      return {};
    },
  });
  assert.deepEqual(result, { status: "continue" });
  assert.equal(calls, 0);
});

test("safety request sends only the trimmed focus and empty personal context", async () => {
  let received: MissionSafetyOnlyPayload | undefined;
  const result = await runMissionSafetyGate({
    ...base,
    focusNote: "  richiesta di controllo  ",
    requestSafetyCheck: async (payload) => {
      received = payload;
      return {};
    },
  });
  assert.deepEqual(result, { status: "continue" });
  assert.deepEqual(received, {
    availableMinutes: 10,
    energyLevel: "media",
    goals: [],
    preferences: [],
    consentEnabled: false,
    existingMissions: [],
    focusNote: "richiesta di controllo",
    useGemini: false,
  });
});

test("blocked safety result prevents continuing", async () => {
  const result = await runMissionSafetyGate({
    ...base,
    focusNote: "controllo",
    requestSafetyCheck: async () => ({ blockedBySafety: true }),
  });
  assert.deepEqual(result, { status: "blocked" });
});

test("unavailable safety service fails closed", async () => {
  const result = await runMissionSafetyGate({
    ...base,
    focusNote: "controllo",
    requestSafetyCheck: async () => {
      throw new Error("offline");
    },
  });
  assert.deepEqual(result, { status: "unavailable" });
});
