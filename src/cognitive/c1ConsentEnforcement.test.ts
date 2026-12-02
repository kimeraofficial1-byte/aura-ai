import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildAuraSystemInstruction,
  generateAuraReplyStream,
} from "../../server/auraAgent";
import {
  analyzeMessageEmotion,
  classifyEmotionWithGemini,
} from "../../server/emotionEngine";
import {
  generatePersonalInsights,
  validateGrowthInsightsRequest,
} from "../../server/growthEngine";
import {
  generateAdaptiveMissions,
  validateMissionGenerateRequest,
} from "../../server/missionEngine";
import { evaluatePreModelSafety, validateChatRequest } from "../../server/safety";
import {
  buildNeutralChatRequestPayload,
  executeGuardedAiReplyTurn,
  executeGuardedCheckinSave,
  executeGuardedConfirmAction,
  executeGuardedCoordinatorTurn,
  executeGuardedGrowthGoalsSync,
  executeGuardedMissionSync,
  revalidateConsentAfterAwait,
  verifyConsentSnapshotForPersonalOp,
} from "../App";
import { createGrowthGoal } from "../growth/engine";
import { createEmptyLongTermMemory } from "../memory/extractor";
import { AuraMemoryStore, MEMORY_STORAGE_KEYS } from "../memory/storage";
import { generateAdaptiveMissionsLocal, transitionMissionStatus } from "../missions/engine";
import { DataRepository } from "../persistence/dataManagement";
import type { MinimalWebStorage } from "../persistence/storageAdapters";
import { CognitiveCoordinator } from "./cognitiveCoordinator";
import {
  AI_MEMORY_CONSENT_STORAGE_KEY,
  ConsentLifecycleService,
} from "./consentLifecycleService";

function createTestStorage(): MinimalWebStorage & { dump: () => Record<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
    dump: () => Object.fromEntries(map.entries()),
  };
}

function createFailingStorage(): MinimalWebStorage {
  return {
    getItem: () => {
      throw new Error("Storage unavailable");
    },
    setItem: () => {
      throw new Error("Storage unavailable");
    },
    removeItem: () => {
      throw new Error("Storage unavailable");
    },
  };
}

test("C1-A/B: Server chat boundary and Gemini instruction exclude all untrusted client personal fields (Option B)", async () => {
  const secretFields = {
    mood: "SegretoUmoreTeso",
    stress: 9,
    completedMissions: 2,
    totalMissions: 4,
    memorySummary: "SegretoMemorySummaryFamiliare",
    emotionalTrendSummary: "SegretoEmotionalTrendAnsia",
    orchestratedContextSummary: "CONTESTO PERSONALE AUTORIZZATO SegretoOrchestrated",
    emotionalProfile: {
      primaryEmotion: "Tristezza",
      intensity: "high" as const,
      notes: "SegretoProfileNote",
    },
  };

  const validated = validateChatRequest({
    message: "Vorrei respirare con calma",
    history: [{ role: "user", text: "Ciao AURA" }],
    context: secretFields,
  });
  assert.equal(validated.ok, true);
  if (validated.ok) {
    assert.deepEqual(validated.data.context, {});
  }

  let capturedSystemInstruction = "";
  const streamResult = await generateAuraReplyStream({
    apiKey: "test-key",
    message: "Vorrei respirare con calma",
    history: [{ role: "user", text: "Ciao AURA" }],
    context: secretFields,
    clientOverride: {
      models: {
        generateContentStream: (async (req: {
          config?: { systemInstruction?: string };
        }) => {
          capturedSystemInstruction = req.config?.systemInstruction ?? "";
          async function* chunks() {
            yield { text: "Proviamo tre respiri lenti insieme." };
          }
          return chunks();
        }) as never,
      },
    } as unknown as NonNullable<
      Parameters<typeof generateAuraReplyStream>[0]["clientOverride"]
    >,
  });

  assert.equal(streamResult.reply, "Proviamo tre respiri lenti insieme.");
  for (const forbidden of [
    "SegretoUmoreTeso",
    "9/10",
    "SegretoMemorySummaryFamiliare",
    "SegretoEmotionalTrendAnsia",
    "SegretoOrchestrated",
    "CONTESTO PERSONALE AUTORIZZATO",
    "SegretoProfileNote",
    "MEMORIA VERIFICATA",
  ]) {
    assert.equal(
      capturedSystemInstruction.includes(forbidden),
      false,
      `Forbidden personal marker leaked to Gemini systemInstruction: ${forbidden}`
    );
  }
  assert.match(capturedSystemInstruction, /CONFINI CLINICI RIGOROSI/);

  const directInstr = buildAuraSystemInstruction(secretFields, "Ciao", []);
  assert.doesNotMatch(directInstr, /Segreto/);
});

test("C1-B2: Direct calls to server/emotionEngine.ts never forward mood or stress to Gemini", async () => {
  let capturedPrompt = "";
  const mockClient = {
    models: {
      generateContent: async (req: { contents?: unknown }) => {
        capturedPrompt = String(req.contents ?? "");
        return {
          text: JSON.stringify({
            primaryEmotion: "Ansia",
            secondaryEmotions: [],
            intensity: 6,
            confidence: 0.85,
            uncertain: false,
            evidence: ["ansia prima"],
            stressSignals: [],
          }),
        };
      },
    },
  };

  const directLlm = await classifyEmotionWithGemini({
    apiKey: "test-key",
    message: "Sento ansia prima del colloquio",
    context: {
      mood: "SegretoUmoreCheckIn",
      stress: 9,
      memorySummary: "SegretoMemory",
    },
    clientOverride: mockClient as never,
  });

  assert.ok(directLlm);
  assert.doesNotMatch(capturedPrompt, /SegretoUmoreCheckIn/);
  assert.doesNotMatch(capturedPrompt, /9\/10/);
  assert.doesNotMatch(capturedPrompt, /Check-in attuale/);
  assert.doesNotMatch(capturedPrompt, /SegretoMemory/);

  capturedPrompt = "";
  const hybrid = await analyzeMessageEmotion({
    apiKey: "test-key",
    message: "Sento ansia prima del colloquio",
    context: { mood: "AltroUmoreSegreto", stress: 10 },
    useGeminiClassifier: true,
    clientOverride: mockClient as never,
  });
  assert.equal(hybrid.crisisBlocked, false);
  assert.doesNotMatch(capturedPrompt, /AltroUmoreSegreto/);
  assert.doesNotMatch(capturedPrompt, /10\/10/);
  assert.doesNotMatch(capturedPrompt, /Check-in attuale/);
});

test("C1-C: Async revocation during in-flight Gemini call prevails over reply and blocks all personal persistence", async () => {
  const storage = createTestStorage();
  const memoryStore = new AuraMemoryStore(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });
  consentService.grantAiMemoryConsent();

  let resolveGemini!: (value: Awaited<ReturnType<typeof import("../services/auraClient").sendAuraChatMessage>>) => void;
  const deferredPromise = new Promise<
    Awaited<ReturnType<typeof import("../services/auraClient").sendAuraChatMessage>>
  >((resolve) => {
    resolveGemini = resolve;
  });

  let analysisCallbacksAfterRevoke = 0;
  let chunkCallbacksAfterRevoke = 0;
  let invalidatedMidStreamFired = 0;

  const turnPromise = executeGuardedAiReplyTurn({
    consentService,
    memoryStore,
    cleanMessage: "Mi piace camminare la mattina prima di lavorare",
    historySnapshot: [],
    updatedMessagesWithUser: [
      { role: "user", text: "Mi piace camminare la mattina prima di lavorare", time: "10:00" },
    ],
    crisisBlocked: false,
    longTermMemory: createEmptyLongTermMemory(),
    sendChatFn: async (payload, options) => {
      assert.deepEqual(payload.context, {});
      options?.onChunk?.("Chunk prima della revoca");
      // Utente revoca il consenso mentre Gemini sta ancora rispondendo
      consentService.revokeAiMemoryConsent();
      options?.onAnalysis?.({
        primaryEmotion: "Serenità",
        secondaryEmotions: [],
        intensity: 4,
        confidence: 0.9,
        uncertain: false,
        evidence: ["camminare"],
        stressSignals: [],
        empathyStrategy: {
          tone: "calmo",
          activeListeningFocus: "abitudine positiva",
          questionStyle: "aperta",
          pacing: "light-open",
          suggestedExercise: null,
        },
        source: "heuristic",
        analyzedAt: "2026-11-29T10:00:00Z",
      });
      options?.onChunk?.("Chunk dopo la revoca");
      return deferredPromise;
    },
    onStreamingAnalysis: () => {
      analysisCallbacksAfterRevoke += 1;
    },
    onStreamingChunk: (txt) => {
      if (txt.includes("dopo la revoca")) {
        chunkCallbacksAfterRevoke += 1;
      }
    },
    onInvalidatedMidStream: () => {
      invalidatedMidStreamFired += 1;
    },
  });

  resolveGemini({
    reply: "Ottima abitudine mattutina.",
    crisisDetected: false,
    meta: { model: "gemini-4-hydrogen", source: "gemini", latencyMs: 120 },
    emotionalAnalysis: {
      primaryEmotion: "Serenità",
      secondaryEmotions: [],
      intensity: 4,
      confidence: 0.9,
      uncertain: false,
      evidence: ["camminare"],
      stressSignals: [],
      empathyStrategy: {
        tone: "calmo",
        activeListeningFocus: "abitudine positiva",
        questionStyle: "aperta",
        pacing: "light-open",
        suggestedExercise: null,
      },
      source: "heuristic",
      analyzedAt: "2026-11-29T10:00:00Z",
    },
  });

  const outcome = await turnPromise;
  assert.equal(outcome.status, "invalidated_by_lifecycle");
  assert.equal(outcome.persisted, false);
  assert.equal(analysisCallbacksAfterRevoke, 0);
  assert.equal(chunkCallbacksAfterRevoke, 0);
  assert.equal(invalidatedMidStreamFired, 1);
  assert.equal(memoryStore.getShortTermMemory().messages.length, 0);
  assert.equal(memoryStore.getEmotionalTrends().length, 0);
  assert.equal(storage.getItem(MEMORY_STORAGE_KEYS.shortTerm), null);
  assert.equal(storage.getItem(MEMORY_STORAGE_KEYS.longTerm), null);
});

test("C1-C2: Revoke + re-grant while Gemini is in-flight still invalidates stale consentEpoch", async () => {
  const storage = createTestStorage();
  const memoryStore = new AuraMemoryStore(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });
  consentService.grantAiMemoryConsent();

  const outcome = await executeGuardedAiReplyTurn({
    consentService,
    memoryStore,
    cleanMessage: "Preferisco fare respirazione lenta la sera",
    historySnapshot: [],
    updatedMessagesWithUser: [
      { role: "user", text: "Preferisco fare respirazione lenta la sera", time: "21:00" },
    ],
    crisisBlocked: false,
    longTermMemory: createEmptyLongTermMemory(),
    sendChatFn: async () => {
      consentService.revokeAiMemoryConsent();
      consentService.grantAiMemoryConsent();
      return {
        reply: "La respirazione lenta è utile.",
        crisisDetected: false,
        meta: { model: "gemini-4-hydrogen", source: "gemini", latencyMs: 50 },
      };
    },
  });

  assert.equal(outcome.status, "invalidated_by_lifecycle");
  assert.equal(outcome.persisted, false);
  assert.equal(outcome.postCheck.staleEpoch, true);
  assert.equal(storage.getItem(MEMORY_STORAGE_KEYS.shortTerm), null);
  assert.equal(storage.getItem(MEMORY_STORAGE_KEYS.longTerm), null);
});

test("C1-D: Guarded coordinator turn and confirmation block stale consentEpoch after await", async () => {
  const storage = createTestStorage();
  const memoryStore = new AuraMemoryStore(storage);
  const repository = new DataRepository(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });
  consentService.grantAiMemoryConsent();

  const coordinator = new CognitiveCoordinator(
    { repository, memoryStore },
    storage,
    consentService
  );

  // Simula revoca asincrona tramite turn token invalidato mentre routeChatMessageWithCoordinator è in attesa
  let turnActive = true;
  const originalExecute = coordinator.execute.bind(coordinator);
  coordinator.execute = async (req) => {
    const res = await originalExecute(req);
    consentService.revokeAiMemoryConsent();
    turnActive = false;
    return res;
  };

  const coordOutcome = await executeGuardedCoordinatorTurn({
    coordinator,
    consentService,
    memoryStore,
    cleanInput: "Mostrami i miei piani",
    nextMessagesWithUser: [{ role: "user", text: "Mostrami i miei piani", time: "11:00" }],
    crisisBlocked: false,
    activeTab: "chat",
    isStillCurrentTurn: () => turnActive,
  });

  assert.equal(coordOutcome.status, "invalidated_by_lifecycle");
  assert.equal(coordOutcome.persisted, false);
  assert.equal(storage.getItem(MEMORY_STORAGE_KEYS.shortTerm), null);

  consentService.grantAiMemoryConsent();
  const confirmOutcome = await executeGuardedConfirmAction({
    coordinator,
    consentService,
    action: {
      executionId: "exec-1",
      originalInput: "Elimina il piano di test",
      intent: "DELETE",
      operationId: "op-delete",
      description: "Conferma eliminazione",
      engines: ["safety_engine"],
    },
    crisisBlocked: false,
  });

  assert.equal(confirmOutcome.status, "invalidated_by_lifecycle");
});

test("C1-E: Check-in, Mission sync, and Growth goal sync enforce ConsentLifecycleService and block personal memory when off or stale", () => {
  const storage = createTestStorage();
  const memoryStore = new AuraMemoryStore(storage);
  const repository = new DataRepository(storage);
  const consentService = new ConsentLifecycleService({ storage, memoryStore });

  // Consenso disattivo: check-in non persiste, mission/goal sync salvano solo operational
  const offCheckin = executeGuardedCheckinSave({
    consentService,
    memoryStore,
    mood: "Teso",
    stress: 7,
    crisisBlocked: false,
  });
  assert.equal(offCheckin.persisted, false);
  assert.equal(memoryStore.getCheckIns().length, 0);

  const doneMission = transitionMissionStatus(
    generateAdaptiveMissionsLocal(
      {
        availableMinutes: 10,
        energyLevel: "media",
        goals: [],
        preferences: [],
        consentEnabled: false,
        existingMissions: [],
      },
      1
    ).missions[0],
    "completata"
  );
  const offMissionSync = executeGuardedMissionSync({
    consentService,
    dataRepository: repository,
    memoryStore,
    nextMissions: [doneMission],
    currentLongTermMemory: createEmptyLongTermMemory(),
    crisisBlocked: false,
  });
  assert.equal(offMissionSync.syncedToMemory, false);
  assert.equal(repository.getMissions().length, 1);
  assert.equal(storage.getItem(MEMORY_STORAGE_KEYS.longTerm), null);

  const goal = createGrowthGoal({ title: "Camminare 10 minuti" })!;
  const offGoalSync = executeGuardedGrowthGoalsSync({
    consentService,
    dataRepository: repository,
    memoryStore,
    nextGoals: [goal],
    currentLongTermMemory: createEmptyLongTermMemory(),
    crisisBlocked: false,
  });
  assert.equal(offGoalSync.syncedToMemory, false);
  assert.equal(repository.getGrowthGoals().length, 1);
  assert.equal(storage.getItem(MEMORY_STORAGE_KEYS.longTerm), null);

  // Consenso attivo ma epoch obsoleto (simula revoca durante await precedente) -> bloccato
  const snap1 = consentService.grantAiMemoryConsent().snapshot;
  consentService.revokeAiMemoryConsent();
  consentService.grantAiMemoryConsent();
  const staleSync = executeGuardedMissionSync({
    consentService,
    dataRepository: repository,
    memoryStore,
    nextMissions: [doneMission],
    currentLongTermMemory: createEmptyLongTermMemory(),
    expectedEpoch: snap1.consentEpoch,
    crisisBlocked: false,
  });
  assert.equal(staleSync.syncedToMemory, false);
  assert.equal(storage.getItem(MEMORY_STORAGE_KEYS.longTerm), null);
});

test("C1-F: Fail-closed blocks personal persistence whenever consent state is corrupted or storage is unavailable", async () => {
  const corruptedStorage = createTestStorage();
  corruptedStorage.setItem(AI_MEMORY_CONSENT_STORAGE_KEY, "{corrupted-json");
  const corruptedMemoryStore = new AuraMemoryStore(corruptedStorage);
  const corruptedConsentService = new ConsentLifecycleService({
    storage: corruptedStorage,
    memoryStore: corruptedMemoryStore,
  });

  const preCorrupted = verifyConsentSnapshotForPersonalOp(
    corruptedConsentService,
    false
  );
  assert.equal(preCorrupted.verifiable, false);
  assert.equal(preCorrupted.canPersistPersonal, false);

  const postCorrupted = revalidateConsentAfterAwait(
    corruptedConsentService,
    preCorrupted.snapshot,
    false
  );
  assert.equal(postCorrupted.verifiable, false);
  assert.equal(postCorrupted.canPersistPersonal, false);

  const corruptedCheckin = executeGuardedCheckinSave({
    consentService: corruptedConsentService,
    memoryStore: corruptedMemoryStore,
    mood: "Bene",
    stress: 3,
    crisisBlocked: false,
  });
  assert.equal(corruptedCheckin.persisted, false);
  assert.equal(corruptedCheckin.verifiable, false);

  const unavailableService = new ConsentLifecycleService({
    storage: null,
  });
  const preUnavailable = verifyConsentSnapshotForPersonalOp(
    unavailableService,
    false
  );
  assert.equal(preUnavailable.verifiable, false);
  assert.equal(preUnavailable.canPersistPersonal, false);

  const failingStorage = createFailingStorage();
  const throwingMemoryStore = new AuraMemoryStore(failingStorage);
  const throwingService = new ConsentLifecycleService({
    storage: failingStorage,
    memoryStore: throwingMemoryStore,
  });
  const grantResult = throwingService.grantAiMemoryConsent();
  assert.equal(grantResult.allowed, false);
  assert.equal(grantResult.failClosed, true);
  assert.equal(grantResult.blockedBy, "storage_unavailable");

  const preThrowing = verifyConsentSnapshotForPersonalOp(throwingService, false);
  assert.equal(preThrowing.canPersistPersonal, false);
  const throwingCheckin = executeGuardedCheckinSave({
    consentService: throwingService,
    memoryStore: throwingMemoryStore,
    mood: "Bene",
    stress: 3,
    crisisBlocked: false,
  });
  assert.equal(throwingCheckin.persisted, false);
});

test("C1-G/H: App.tsx removes legacy Gemini fallbacks and all 3 server engines preserve safety while excluding personal data", async () => {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const appSource = readFileSync(path.join(currentDir, "..", "App.tsx"), "utf8");
  assert.doesNotMatch(appSource, /buildMemorySummaryForGemini/);
  assert.doesNotMatch(appSource, /buildEmotionalTrendSummaryForGemini/);
  assert.doesNotMatch(appSource, /orchestratePersonalContext/);
  assert.doesNotMatch(appSource, /formatOrchestratedContextForGemini/);

  const neutralPayload = buildNeutralChatRequestPayload("Ciao AURA", [
    { role: "user", text: "Primo messaggio", time: "09:00" },
  ]);
  assert.deepEqual(neutralPayload.context, {});

  // Crisis safety rimane sempre attiva su tutti e 3 i motori + emotionEngine
  assert.equal(evaluatePreModelSafety("Non voglio più vivere").crisisDetected, true);

  const missionReq = validateMissionGenerateRequest({
    availableMinutes: 15,
    energyLevel: "bassa",
    goals: ["Voglio farla finita"],
    consentEnabled: true,
  });
  assert.equal(missionReq.ok, true);
  if (missionReq.ok) {
    assert.equal(missionReq.data.consentEnabled, false);
    assert.deepEqual(missionReq.data.goals, []);
    const missionSafetyRes = await generateAdaptiveMissions({
      context: missionReq.data,
      useGemini: false,
    });
    assert.equal(missionSafetyRes.blockedBySafety, true);
    assert.match(missionSafetyRes.safetyReply ?? "", /112/);
  }

  const growthReq = validateGrowthInsightsRequest({
    focusPrompt: "Non voglio più vivere",
    goals: [createGrowthGoal({ title: "Camminare" })!],
    consentEnabled: true,
  });
  assert.equal(growthReq.ok, true);
  if (growthReq.ok) {
    assert.equal(growthReq.data.consentEnabled, false);
    assert.deepEqual(growthReq.data.goals, []);
    const growthSafetyRes = await generatePersonalInsights({
      context: growthReq.data,
      useGemini: false,
    });
    assert.equal(growthSafetyRes.blockedBySafety, true);
    assert.match(growthSafetyRes.safetyReply ?? "", /112/);
  }
});
