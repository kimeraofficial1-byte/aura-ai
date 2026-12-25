import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import {
  AuraClientError,
  buildAuraEndpointUrl,
  checkAuraBackendHealth,
  resolveAuraBackendBaseUrl,
  sendAuraChatMessage,
} from "../services/auraClient";
import {
  handleNativeForegroundResume,
  resolveAndroidBackAction,
} from "./nativeLifecycle";

test("C3-C2b-M.1: Risoluzione URL backend HTTPS vs Web same-origin vs Android non configurato", () => {
  const webDefault = resolveAuraBackendBaseUrl({
    isNativePlatform: false,
    rawBaseUrl: "",
  });
  assert.equal(webDefault.status, "same_origin_web");
  assert.equal(webDefault.baseUrl, "");
  assert.equal(
    buildAuraEndpointUrl("/api/chat", { isNativePlatform: false, rawBaseUrl: "" }),
    "/api/chat"
  );

  // Android nativo senza backend HTTPS configurato non inventa alcun URL e segnala assenza configurazione
  const nativeMissing = resolveAuraBackendBaseUrl({
    isNativePlatform: true,
    rawBaseUrl: "",
  });
  assert.equal(nativeMissing.status, "missing_backend_url");
  assert.equal(nativeMissing.baseUrl, null);
  assert.match(nativeMissing.error ?? "", /https/i);
  assert.throws(
    () => buildAuraEndpointUrl("/api/chat", { isNativePlatform: true, rawBaseUrl: "" }),
    (err: unknown) =>
      err instanceof AuraClientError &&
      err.code === "BACKEND_NOT_CONFIGURED" &&
      err.status === 503
  );

  // Blocca rigorosamente HTTP non cifrato, credenziali o schemi non HTTPS
  for (const unsafeUrl of [
    "http://aura.example.com",
    "http://192.168.1.10:3000",
    "javascript:alert(1)",
    "https://user:pass@aura.example.com",
    "https://aura.example.com?token=abc",
    "not-a-valid-url",
  ]) {
    const rejected = resolveAuraBackendBaseUrl({
      isNativePlatform: true,
      rawBaseUrl: unsafeUrl,
    });
    assert.equal(rejected.status, "invalid_backend_url", `Expected reject for ${unsafeUrl}`);
    assert.equal(rejected.baseUrl, null);
  }

  // Verifica comportamento sicuro quando import.meta.env non è disponibile (es. test Node) senza rawBaseUrl
  const nativeWithoutEnv = resolveAuraBackendBaseUrl({ isNativePlatform: true });
  assert.equal(nativeWithoutEnv.status, "missing_backend_url");
  assert.equal(nativeWithoutEnv.baseUrl, null);

  // Accetta HTTPS valido normalizzando spazi superflui e slash finale
  const configured = resolveAuraBackendBaseUrl({
    isNativePlatform: true,
    rawBaseUrl: "  https://aura-ai-hp4i.onrender.com///  ",
  });
  assert.equal(configured.status, "configured_https");
  assert.equal(configured.baseUrl, "https://aura-ai-hp4i.onrender.com");
  assert.equal(
    buildAuraEndpointUrl("/api/health", {
      isNativePlatform: true,
      rawBaseUrl: "https://aura-ai-hp4i.onrender.com/",
    }),
    "https://aura-ai-hp4i.onrender.com/api/health"
  );

  // Guard di regressione: auraClient.ts deve usare accesso diretto import.meta.env.VITE_AURA_API_BASE_URL per sostituzione statica Vite
  const auraClientSource = fs.readFileSync(
    path.join(process.cwd(), "src/services/auraClient.ts"),
    "utf8"
  );
  assert.match(auraClientSource, /\bimport\.meta\.env\.VITE_AURA_API_BASE_URL\b/);
});

test("C3-C2b-M.2: checkAuraBackendHealth e sendAuraChatMessage gestiscono assenza configurazione, rete e risposta reale", async () => {
  // Senza URL su Android nativo non effettua fetch di rete e segnala BACKEND_NOT_CONFIGURED
  const healthUnconfigured = await checkAuraBackendHealth({
    runtime: { isNativePlatform: true, rawBaseUrl: "" },
  });
  assert.equal(healthUnconfigured.ok, false);
  assert.equal(healthUnconfigured.configured, false);
  assert.equal(healthUnconfigured.geminiConfigured, false);
  assert.equal(healthUnconfigured.code, "BACKEND_NOT_CONFIGURED");

  await assert.rejects(
    () =>
      sendAuraChatMessage(
        { message: "Ciao AURA" },
        { runtime: { isNativePlatform: true, rawBaseUrl: "" } }
      ),
    (err: unknown) =>
      err instanceof AuraClientError && err.code === "BACKEND_NOT_CONFIGURED"
  );

  // Verifica reale /api/health e /api/chat via fetch controllato su server locale
  const server = http.createServer((req, res) => {
    if (req.method === "GET" && req.url === "/api/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ ok: true, geminiConfigured: false, model: "gemini-4-hydrogen" }));
      return;
    }
    if (req.method === "POST" && req.url === "/api/chat") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          reply: "Risposta reale dal backend locale.",
          crisisDetected: false,
          meta: { model: "safety-guardrail", source: "safety-guardrail", latencyMs: 4 },
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const localOrigin = `http://127.0.0.1:${address.port}`;

  const originalFetch = globalThis.fetch;
  globalThis.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input.toString();
    const mapped = raw.startsWith("https://aura.test")
      ? raw.replace("https://aura.test", localOrigin)
      : raw;
    return originalFetch(mapped, init);
  };

  try {
    const health = await checkAuraBackendHealth({
      runtime: { isNativePlatform: true, rawBaseUrl: "https://aura.test" },
    });
    assert.equal(health.ok, true);
    assert.equal(health.configured, true);
    assert.equal(health.geminiConfigured, false);
    assert.equal(health.model, "gemini-4-hydrogen");

    const chatReply = await sendAuraChatMessage(
      { message: "Ciao" },
      {
        runtime: { isNativePlatform: true, rawBaseUrl: "https://aura.test" },
        getToken: async () => null,
      }
    );
    assert.equal(chatReply.reply, "Risposta reale dal backend locale.");
  } finally {
    globalThis.fetch = originalFetch;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("C3-C2b-M.3: Pulsante Indietro Android e ciclo di vita foreground rispettano gerarchia UI e Boot Protection Gate", async () => {
  // Gerarchia Android Back: chiude prima Impostazioni, poi torna in Panoramica, poi browser history, poi exit
  assert.deepEqual(
    resolveAndroidBackAction({ showSettings: true, activeTab: "chat", canGoBack: true }),
    { type: "close_settings" }
  );
  assert.deepEqual(
    resolveAndroidBackAction({ showSettings: false, activeTab: "planning", canGoBack: true }),
    { type: "navigate_overview" }
  );
  assert.deepEqual(
    resolveAndroidBackAction({ showSettings: false, activeTab: "overview", canGoBack: true }),
    { type: "browser_back" }
  );
  assert.deepEqual(
    resolveAndroidBackAction({ showSettings: false, activeTab: "overview", canGoBack: false }),
    { type: "exit_app" }
  );

  // Foreground resume con protection_unknown non aggira il Boot Protection Gate
  let calls: string[] = [];
  const unknownOutcome = await handleNativeForegroundResume({
    getGateStatus: () => "protection_unknown",
    refreshConsentState: () => calls.push("refresh_consent"),
    runBootVerification: async () => {
      calls.push("run_boot_verification");
    },
    syncOperationalState: () => calls.push("sync_operational"),
  });
  assert.equal(unknownOutcome, "reverified_unknown_gate");
  assert.deepEqual(calls, ["refresh_consent", "run_boot_verification"]);

  // Foreground resume con gate verificato/bloccato riallinea consenso e repository senza cancellare nulla
  calls = [];
  const verifiedOutcome = await handleNativeForegroundResume({
    getGateStatus: () => "safe_to_load",
    refreshConsentState: () => calls.push("refresh_consent"),
    runBootVerification: async () => {
      calls.push("run_boot_verification");
    },
    syncOperationalState: () => calls.push("sync_operational"),
  });
  assert.equal(verifiedOutcome, "synced_existing_gate");
  assert.deepEqual(calls, ["refresh_consent", "sync_operational"]);
});

test("C3-C2b-M.4: Configurazione Capacitor, AndroidManifest, NetworkSecurityConfig e Workflow CI sono coerenti e privi di segreti", () => {
  const root = process.cwd();
  const capConfig = fs.readFileSync(path.join(root, "capacitor.config.ts"), "utf8");
  assert.match(capConfig, /appId:\s*"com\.auraai\.wellness"/);
  assert.match(capConfig, /appName:\s*"AURA AI"/);
  assert.match(capConfig, /webDir:\s*"dist"/);
  assert.match(capConfig, /androidScheme:\s*"https"/);
  assert.match(capConfig, /cleartext:\s*false/);
  assert.match(capConfig, /allowMixedContent:\s*false/);

  const manifest = fs.readFileSync(
    path.join(root, "android/app/src/main/AndroidManifest.xml"),
    "utf8"
  );
  assert.match(manifest, /android:screenOrientation="portrait"/);
  assert.match(manifest, /android:usesCleartextTraffic="false"/);
  assert.match(manifest, /android:allowBackup="false"/);
  assert.match(manifest, /android:networkSecurityConfig="@xml\/network_security_config"/);
  const permissions = manifest.match(/<uses-permission\b[^>]*>/g) ?? [];
  assert.equal(permissions.length, 1);
  assert.match(permissions[0], /android\.permission\.INTERNET/);

  const netSec = fs.readFileSync(
    path.join(root, "android/app/src/main/res/xml/network_security_config.xml"),
    "utf8"
  );
  assert.match(netSec, /cleartextTrafficPermitted="false"/);

  const workflow = fs.readFileSync(
    path.join(root, ".github/workflows/android-debug-apk.yml"),
    "utf8"
  );
  assert.match(workflow, /name:\s*aura-ai-debug-apk/);
  assert.match(workflow, /assembleDebug/);
  assert.match(workflow, /dist\/assets/);
  assert.match(workflow, /android\/app\/src\/main\/assets\/public\/assets/);
  assert.doesNotMatch(workflow, /secrets\.GEMINI_API_KEY/);
  assert.doesNotMatch(workflow, /AIza[0-9A-Za-z_-]{20,}/);
  // La firma stabile usa GitHub Secrets: i nomi possono comparire nel workflow, i valori mai.
  assert.match(workflow, /ANDROID_KEYSTORE_BASE64:\s*\$\{\{\s*secrets\.ANDROID_KEYSTORE_BASE64\s*\}\}/);
  // Il workflow passa i secrets a Gradle tramite variabili AURA_* nello step di build.
  assert.match(workflow, /AURA_KEYSTORE_PATH:\s*\$\{\{\s*runner\.temp\s*\}\}\/aura-ai-release\.p12/);
  assert.match(workflow, /AURA_KEYSTORE_PASSWORD:\s*\$\{\{\s*secrets\.ANDROID_KEYSTORE_PASSWORD\s*\}\}/);
  assert.match(workflow, /AURA_KEY_ALIAS:\s*\$\{\{\s*secrets\.ANDROID_KEY_ALIAS\s*\}\}/);
  assert.match(workflow, /AURA_KEY_PASSWORD:\s*\$\{\{\s*secrets\.ANDROID_KEY_PASSWORD\s*\}\}/);
  assert.doesNotMatch(workflow, /GITHUB_ENV/);
  assert.match(workflow, /base64 --decode/);
  assert.match(workflow, /if:\s*always\(\)/);
  assert.match(workflow, /rm -f "\$RUNNER_TEMP\/aura-ai-release\.p12"/);
});
