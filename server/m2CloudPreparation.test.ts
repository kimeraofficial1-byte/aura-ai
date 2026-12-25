import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  createAuraApp,
  resolveCorsAllowlist,
  resolveServerPort,
} from "../server";
import type { EmotionalAnalysis } from "../src/emotion/types";
import type { WellnessContext } from "../src/types/aura";

async function startTestHttpServer(app: Awaited<ReturnType<typeof createAuraApp>>) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      }),
  };
}

test("M2.6.1: resolveServerPort gestisce fallback 3000, porte valide e rifiuta valori non validi", () => {
  assert.equal(resolveServerPort(undefined), 3000);
  assert.equal(resolveServerPort(""), 3000);
  assert.equal(resolveServerPort("   "), 3000);

  assert.equal(resolveServerPort("8080"), 8080);
  assert.equal(resolveServerPort(" 10000 "), 10000);
  assert.equal(resolveServerPort("1"), 1);
  assert.equal(resolveServerPort("65535"), 65535);

  for (const invalid of ["0", "-1", "65536", "abc", "3000.5", "NaN", "3000px", "Infinity"]) {
    assert.throws(
      () => resolveServerPort(invalid),
      /PORT/,
      `Expected resolveServerPort(${JSON.stringify(invalid)}) to throw`
    );
  }
});

test("M2.6.2: resolveCorsAllowlist valida origini HTTPS esplicite e rifiuta wildcard o schemi non sicuri", () => {
  const defaultList = resolveCorsAllowlist({ allowHttpLocalhost: false, rawAdditionalOrigins: "" });
  assert.equal(defaultList.has("https://localhost"), true);
  assert.equal(defaultList.has("http://localhost"), false);
  assert.equal(defaultList.size, 1);

  const devHttpList = resolveCorsAllowlist({
    allowHttpLocalhost: true,
    rawAdditionalOrigins: "https://aura-web.example.com, https://app.aura.example.com:8443/",
  });
  assert.equal(devHttpList.has("https://localhost"), true);
  assert.equal(devHttpList.has("http://localhost"), true);
  assert.equal(devHttpList.has("https://aura-web.example.com"), true);
  assert.equal(devHttpList.has("https://app.aura.example.com:8443"), true);

  for (const invalidConfig of [
    "*",
    "https://*",
    "http://external.example.com",
    "https://user:pass@aura.example.com",
    "https://aura.example.com/path",
    "https://aura.example.com?foo=1",
    "https://aura.example.com,,https://other.example.com",
    "not-a-url",
  ]) {
    assert.throws(
      () =>
        resolveCorsAllowlist({
          allowHttpLocalhost: false,
          rawAdditionalOrigins: invalidConfig,
        }),
      /AURA_CORS_ALLOWED_ORIGINS/,
      `Expected invalid CORS config ${JSON.stringify(invalidConfig)} to throw`
    );
  }
});

test("M2.6.2: CORS middleware autorizza https://localhost, origini configurate, preflight OPTIONS, richieste senza Origin e rifiuta origini sconosciute", async () => {
  const allowedOrigins = resolveCorsAllowlist({
    allowHttpLocalhost: false,
    rawAdditionalOrigins: "https://aura-prod.example.com",
  });
  const app = await createAuraApp({
    isProduction: true,
    allowedOrigins,
    deps: {
      getApiKeyFn: () => undefined,
    },
  });
  const srv = await startTestHttpServer(app);

  try {
    // 1. https://localhost autorizzata (GET)
    const capRes = await fetch(`${srv.baseUrl}/api/health`, {
      headers: { Origin: "https://localhost" },
    });
    assert.equal(capRes.status, 200);
    assert.equal(capRes.headers.get("access-control-allow-origin"), "https://localhost");
    assert.notEqual(capRes.headers.get("access-control-allow-origin"), "*");
    assert.equal(capRes.headers.get("access-control-allow-credentials"), null);
    assert.match(capRes.headers.get("vary") ?? "", /Origin/i);

    // 2. http://localhost rifiutata quando disabilitata da configurazione
    const httpLocalRejected = await fetch(`${srv.baseUrl}/api/health`, {
      headers: { Origin: "http://localhost" },
    });
    assert.equal(httpLocalRejected.status, 403);
    assert.equal(httpLocalRejected.headers.get("access-control-allow-origin"), null);

    // 3. Origine web configurata autorizzata
    const webRes = await fetch(`${srv.baseUrl}/api/health`, {
      headers: { Origin: "https://aura-prod.example.com" },
    });
    assert.equal(webRes.status, 200);
    assert.equal(
      webRes.headers.get("access-control-allow-origin"),
      "https://aura-prod.example.com"
    );

    // 4. Origine sconosciuta rifiutata senza header CORS permissivi
    for (const unknownOrigin of ["https://evil.example.com", "null", "not-an-origin"]) {
      const rejected = await fetch(`${srv.baseUrl}/api/health`, {
        headers: { Origin: unknownOrigin },
      });
      assert.equal(rejected.status, 403);
      assert.equal(rejected.headers.get("access-control-allow-origin"), null);
    }

    // 5. Preflight OPTIONS autorizzato su /api/chat e /api/cognitive/route
    const optAllowed = await fetch(`${srv.baseUrl}/api/chat`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://localhost",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "Content-Type, Accept, Authorization",
      },
    });
    assert.equal(optAllowed.status, 204);
    assert.equal(optAllowed.headers.get("access-control-allow-origin"), "https://localhost");
    assert.equal(optAllowed.headers.get("access-control-allow-methods"), "GET, POST, OPTIONS");
    assert.equal(optAllowed.headers.get("access-control-allow-headers"), "Content-Type, Accept, Authorization");
    assert.equal(optAllowed.headers.get("access-control-allow-credentials"), null);

    const optCognitive = await fetch(`${srv.baseUrl}/api/cognitive/route`, {
      method: "OPTIONS",
      headers: { Origin: "https://aura-prod.example.com" },
    });
    assert.equal(optCognitive.status, 204);
    assert.equal(
      optCognitive.headers.get("access-control-allow-origin"),
      "https://aura-prod.example.com"
    );

    // 6. Preflight OPTIONS da origine sconosciuta rifiutato
    const optRejected = await fetch(`${srv.baseUrl}/api/chat`, {
      method: "OPTIONS",
      headers: { Origin: "https://attacker.example.com" },
    });
    assert.equal(optRejected.status, 403);
    assert.equal(optRejected.headers.get("access-control-allow-origin"), null);

    // 7. Richiesta senza Origin (server-to-server / healthcheck cloud) permessa
    const noOriginRes = await fetch(`${srv.baseUrl}/api/health`);
    assert.equal(noOriginRes.status, 200);
    assert.equal(noOriginRes.headers.get("access-control-allow-origin"), null);

    // 8. Richiesta same-origin del web client permessa senza wildcard
    const sameOriginRes = await fetch(`${srv.baseUrl}/api/health`, {
      headers: { Origin: srv.baseUrl },
    });
    assert.equal(sameOriginRes.status, 200);
    assert.equal(sameOriginRes.headers.get("access-control-allow-origin"), null);
  } finally {
    await srv.close();
  }
});

test("M2.6.2b: http://localhost è autorizzata quando esplicitamente abilitata in configurazione", async () => {
  const allowedOrigins = resolveCorsAllowlist({ allowHttpLocalhost: true });
  const app = await createAuraApp({
    isProduction: true,
    allowedOrigins,
    deps: { getApiKeyFn: () => undefined },
  });
  const srv = await startTestHttpServer(app);

  try {
    const res = await fetch(`${srv.baseUrl}/api/health`, {
      headers: { Origin: "http://localhost" },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("access-control-allow-origin"), "http://localhost");
  } finally {
    await srv.close();
  }
});

test("M2.6.3: SSE POST /api/chat imposta X-Accel-Buffering: no, heartbeat, eventi ordinati, chiusura e abort su disconnessione", async () => {
  const fakeAnalysis: EmotionalAnalysis = {
    primaryEmotion: "Serenità",
    secondaryEmotions: [],
    intensity: 3,
    confidence: 0.9,
    uncertain: false,
    evidence: ["respirare"],
    stressSignals: [],
    empathyStrategy: {
      tone: "calmo",
      activeListeningFocus: "respirazione",
      questionStyle: "aperta e delicata",
      pacing: "gentle-warm",
      suggestedExercise: null,
    },
    analyzedAt: "2026-12-05T00:00:00.000Z",
    source: "heuristic",
  };

  let observedSignalAbortedOnDisconnect = false;
  let disconnectTrigger: (() => void) | null = null;
  const streamStarted = new Promise<void>((resolve) => {
    disconnectTrigger = resolve;
  });

  const app = await createAuraApp({
    isProduction: true,
    sseHeartbeatMs: 25,
    deps: {
      getApiKeyFn: () => "synthetic-test-secret-do-not-leak",
      analyzeMessageEmotionFn: async () => ({
        crisisBlocked: false,
        analysis: fakeAnalysis,
      }),
      generateAuraReplyStreamFn: async ({ message, signal, onChunk }) => {
        if (message === "TEST_SLOW_ABORT") {
          onChunk?.("Primo ", "Primo ");
          disconnectTrigger?.();
          await new Promise<void>((resolve) => {
            if (signal?.aborted) {
              observedSignalAbortedOnDisconnect = true;
              resolve();
              return;
            }
            signal?.addEventListener(
              "abort",
              () => {
                observedSignalAbortedOnDisconnect = true;
                resolve();
              },
              { once: true }
            );
          });
          throw new Error("Aborted in test");
        }

        await new Promise((resolve) => setTimeout(resolve, 70));
        onChunk?.("Ciao, ", "Ciao, ");
        onChunk?.("ci sono.", "Ciao, ci sono.");
        return { reply: "Ciao, ci sono.", model: "deterministic-mock-model" };
      },
    },
  });

  const srv = await startTestHttpServer(app);

  try {
    // 1. Stream completo con header SSE, X-Accel-Buffering: no, heartbeat e chiusura
    const sseRes = await fetch(`${srv.baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        Origin: "https://localhost",
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({ message: "Aiutami a respirare" }),
    });

    assert.equal(sseRes.status, 200);
    assert.equal(sseRes.headers.get("access-control-allow-origin"), "https://localhost");
    assert.equal(sseRes.headers.get("content-type"), "text/event-stream; charset=utf-8");
    assert.equal(sseRes.headers.get("cache-control"), "no-cache, no-transform");
    assert.equal(sseRes.headers.get("connection"), "keep-alive");
    assert.equal(sseRes.headers.get("x-accel-buffering"), "no");

    const bodyText = await sseRes.text();
    assert.match(bodyText, /: keepalive\n\n/);
    assert.match(bodyText, /event: analysis\n/);
    assert.match(bodyText, /event: chunk\n/);
    assert.match(bodyText, /event: done\n/);
    assert.doesNotMatch(bodyText, /synthetic-test-secret-do-not-leak/);

    // 2. Disconnessione client abortisce il segnale passato a generateAuraReplyStream
    const abortController = new AbortController();
    const fetchPromise = fetch(`${srv.baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        Origin: "https://localhost",
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({ message: "TEST_SLOW_ABORT" }),
      signal: abortController.signal,
    }).catch(() => null);

    await streamStarted;
    abortController.abort();
    await fetchPromise;
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(observedSignalAbortedOnDisconnect, true);
  } finally {
    await srv.close();
  }
});

test("M2.6.4: Sicurezza e Privacy — fail-closed senza GEMINI_API_KEY, nessun segreto esposto, nessun bypass consenso o dato personale verso Gemini", async () => {
  const FAKE_SECRET = "AIzaSyntheticSecretNeverExpose1234567890";
  let capturedContextInEmotion: WellnessContext | undefined;
  let capturedContextInReply: WellnessContext | undefined;

  // Caso A: API key assente -> fail-closed
  const appMissingKey = await createAuraApp({
    isProduction: true,
    deps: {
      getApiKeyFn: () => undefined,
    },
  });
  const srvMissing = await startTestHttpServer(appMissingKey);
  try {
    const healthRes = await fetch(`${srvMissing.baseUrl}/api/health`);
    const healthJson = (await healthRes.json()) as {
      ok: boolean;
      geminiConfigured: boolean;
      model: string;
    };
    assert.equal(healthRes.status, 200);
    assert.equal(healthJson.ok, true);
    assert.equal(healthJson.geminiConfigured, false);

    const chatNoKey = await fetch(`${srvMissing.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Ciao AURA" }),
    });
    assert.equal(chatNoKey.status, 503);
    const errPayload = (await chatNoKey.json()) as { code: string };
    assert.equal(errPayload.code, "MISSING_API_KEY");

    // Pre-model safety ha priorità assoluta anche senza chiave API
    const crisisRes = await fetch(`${srvMissing.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ message: "Non voglio più vivere, voglio farla finita" }),
    });
    assert.equal(crisisRes.status, 200);
    const crisisJson = (await crisisRes.json()) as {
      crisisDetected: boolean;
      meta: { source: string };
    };
    assert.equal(crisisJson.crisisDetected, true);
    assert.equal(crisisJson.meta.source, "safety-guardrail");
  } finally {
    await srvMissing.close();
  }

  // Caso B: API key presente (sintetica) -> verifica rimozione dati personali client (Opzione B / C1) e nessun segreto nelle risposte
  const appWithKey = await createAuraApp({
    isProduction: true,
    deps: {
      getApiKeyFn: () => FAKE_SECRET,
      analyzeMessageEmotionFn: async (params) => {
        capturedContextInEmotion = params.context;
        return { crisisBlocked: false, analysis: null };
      },
      generateAuraReplyFn: async (params) => {
        capturedContextInReply = params.context;
        return { reply: "Risposta sicura", model: "deterministic-mock-model" };
      },
    },
  });
  const srvWithKey = await startTestHttpServer(appWithKey);
  try {
    const res = await fetch(`${srvWithKey.baseUrl}/api/chat`, {
      method: "POST",
      headers: {
        Origin: "https://localhost",
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({
        message: "Oggi vorrei fare una pausa",
        consentEnabled: true,
        context: {
          mood: "Molto teso",
          stress: 9,
          memorySummary: "Dato personale sensibile dal client",
          orchestratedContextSummary: "Altro dato personale",
        },
      }),
    });

    assert.equal(res.status, 200);
    const text = await res.text();
    assert.doesNotMatch(text, new RegExp(FAKE_SECRET));
    assert.deepEqual(capturedContextInEmotion, {});
    assert.deepEqual(capturedContextInReply, {});

    const healthWithKey = await fetch(`${srvWithKey.baseUrl}/api/health`);
    const healthText = await healthWithKey.text();
    assert.doesNotMatch(healthText, new RegExp(FAKE_SECRET));
  } finally {
    await srvWithKey.close();
  }
});
