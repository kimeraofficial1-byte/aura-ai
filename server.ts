import express from "express";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { generateAuraReply, generateAuraReplyStream, getAuraModelName, mapGeminiError } from "./server/auraAgent";
import { analyzeMessageEmotion } from "./server/emotionEngine";
import { generatePersonalInsights, validateGrowthInsightsRequest } from "./server/growthEngine";
import { generateAdaptiveMissions, validateMissionGenerateRequest } from "./server/missionEngine";
import { createCognitiveRouter } from "./server/cognitiveRoutes";
import { evaluatePreModelSafety, validateChatRequest } from "./server/safety";
import { createFirebaseAuthMiddleware } from "./server/firebaseAuthMiddleware";
import type { FirebaseIdentity } from "./server/firebaseTokenVerifier";
import type { AuraChatResponse, AuraErrorResponse } from "./src/types/aura";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_PORT = 3000;
const DEFAULT_SSE_HEARTBEAT_MS = 10_000;
const CAPACITOR_HTTPS_ORIGIN = "https://localhost";
const CAPACITOR_HTTP_DEV_ORIGIN = "http://localhost";

export function resolveServerPort(rawPort: string | undefined): number {
  if (rawPort === undefined) {
    return DEFAULT_PORT;
  }
  const trimmed = rawPort.trim();
  if (trimmed === "") {
    return DEFAULT_PORT;
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(
      `Configurazione PORT non valida: "${rawPort}". È richiesto un numero intero TCP compreso tra 1 e 65535.`
    );
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(
      `Configurazione PORT fuori intervallo TCP valido (1-65535): "${rawPort}".`
    );
  }
  return parsed;
}

export interface ResolveCorsAllowlistOptions {
  allowHttpLocalhost?: boolean;
  rawAdditionalOrigins?: string;
}

export function resolveCorsAllowlist(
  options?: ResolveCorsAllowlistOptions
): Set<string> {
  const allowlist = new Set<string>([CAPACITOR_HTTPS_ORIGIN]);

  const allowHttpLocalhost =
    options?.allowHttpLocalhost ?? process.env.AURA_ALLOW_HTTP_LOCALHOST === "true";
  if (allowHttpLocalhost) {
    allowlist.add(CAPACITOR_HTTP_DEV_ORIGIN);
  }

  const rawAdditional =
    options?.rawAdditionalOrigins ?? process.env.AURA_CORS_ALLOWED_ORIGINS;
  if (rawAdditional !== undefined && rawAdditional.trim() !== "") {
    const entries = rawAdditional.split(",");
    for (const entry of entries) {
      const candidate = entry.trim();
      if (!candidate || candidate.includes("*")) {
        throw new Error(
          `Configurazione AURA_CORS_ALLOWED_ORIGINS non valida: "${entry}". Specifica origini HTTPS esplicite separate da virgola senza wildcard.`
        );
      }

      let parsed: URL;
      try {
        parsed = new URL(candidate);
      } catch {
        throw new Error(
          `Configurazione AURA_CORS_ALLOWED_ORIGINS non valida: "${candidate}" non è un URL valido.`
        );
      }

      if (parsed.protocol !== "https:") {
        throw new Error(
          `Configurazione AURA_CORS_ALLOWED_ORIGINS non sicura: "${candidate}". Sono consentite esclusivamente origini HTTPS.`
        );
      }

      if (
        parsed.username ||
        parsed.password ||
        parsed.search ||
        parsed.hash ||
        (parsed.pathname !== "/" && parsed.pathname !== "")
      ) {
        throw new Error(
          `Configurazione AURA_CORS_ALLOWED_ORIGINS non valida: "${candidate}". Inserisci solo schema, host ed eventuale porta (es. https://app.example.com).`
        );
      }

      allowlist.add(parsed.origin);
    }
  }

  return allowlist;
}

function isSameOriginRequest(req: express.Request, originHeader: string): boolean {
  const rawHost = req.headers.host;
  if (typeof rawHost !== "string" || !rawHost.trim()) {
    return false;
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }
  const forwardedProtoHeader = req.headers["x-forwarded-proto"];
  const forwardedProto =
    typeof forwardedProtoHeader === "string"
      ? forwardedProtoHeader.split(",")[0]?.trim().toLowerCase()
      : undefined;
  const requestProtocol =
    forwardedProto === "https" || req.secure ? "https:" : "http:";

  return parsedOrigin.protocol === requestProtocol && parsedOrigin.host === rawHost.trim();
}

export function createCorsMiddleware(
  allowedOrigins: Set<string>
): express.RequestHandler {
  return (req, res, next) => {
    const rawOrigin = req.headers.origin;
    const origin = typeof rawOrigin === "string" ? rawOrigin.trim() : "";

    if (!origin) {
      if (req.method === "OPTIONS") {
        res.setHeader("Allow", "GET, POST, OPTIONS");
        return res.status(204).end();
      }
      return next();
    }

    res.setHeader("Vary", "Origin");

    if (allowedOrigins.has(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Accept, Authorization");
      res.setHeader("Access-Control-Max-Age", "86400");

      if (req.method === "OPTIONS") {
        return res.status(204).end();
      }
      return next();
    }

    if (isSameOriginRequest(req, origin)) {
      if (req.method === "OPTIONS") {
        res.setHeader("Allow", "GET, POST, OPTIONS");
        return res.status(204).end();
      }
      return next();
    }

    const payload: AuraErrorResponse = {
      error: "Origine CORS non autorizzata.",
      code: "INVALID_REQUEST",
    };
    return res.status(403).json(payload);
  };
}

export interface AuraServerDeps {
  analyzeMessageEmotionFn?: typeof analyzeMessageEmotion;
  generateAuraReplyStreamFn?: typeof generateAuraReplyStream;
  generateAuraReplyFn?: typeof generateAuraReply;
  getApiKeyFn?: () => string | undefined;
  verifyFirebaseIdTokenFn?: (token: string) => Promise<FirebaseIdentity>;
}

export interface CreateAuraAppOptions {
  isProduction?: boolean;
  allowedOrigins?: Set<string>;
  sseHeartbeatMs?: number;
  requireAuth?: boolean;
  deps?: AuraServerDeps;
}

export async function createAuraApp(
  options?: CreateAuraAppOptions
): Promise<express.Express> {
  const isProduction = options?.isProduction ?? process.env.NODE_ENV === "production";
  const allowedOrigins = options?.allowedOrigins ?? resolveCorsAllowlist();
  const sseHeartbeatMs = options?.sseHeartbeatMs ?? DEFAULT_SSE_HEARTBEAT_MS;
  const analyzeEmotionFn = options?.deps?.analyzeMessageEmotionFn ?? analyzeMessageEmotion;
  const generateReplyStreamFn =
    options?.deps?.generateAuraReplyStreamFn ?? generateAuraReplyStream;
  const generateReplyFn = options?.deps?.generateAuraReplyFn ?? generateAuraReply;
  const getApiKeyFn =
    options?.deps?.getApiKeyFn ?? (() => process.env.GEMINI_API_KEY?.trim());

  const app = express();

  app.use(express.json({ limit: "64kb" }));

  app.use((err: unknown, _req: express.Request, res: express.Response, next: express.NextFunction) => {
    if (err && typeof err === "object" && "type" in err && (err as { type?: string }).type === "entity.parse.failed") {
      const payload: AuraErrorResponse = {
        error: "Il corpo JSON della richiesta non è valido.",
        code: "INVALID_REQUEST",
      };
      return res.status(400).json(payload);
    }
    return next(err);
  });

  app.use("/api", createCorsMiddleware(allowedOrigins));

  app.get("/api/health", (_req, res) => {
    res.json({
      ok: true,
      geminiConfigured: Boolean(getApiKeyFn()),
      model: getAuraModelName(),
    });
  });

  // Health resta pubblico. Le altre API possono richiedere Firebase Auth
  // tramite AURA_REQUIRE_AUTH=true dopo il completamento del rollout client.
  app.use(
    "/api",
    createFirebaseAuthMiddleware({
      required: options?.requireAuth ?? process.env.AURA_REQUIRE_AUTH === "true",
      verifyToken: options?.deps?.verifyFirebaseIdTokenFn,
    })
  );

  app.use(createCognitiveRouter());

  app.post("/api/chat", async (req, res) => {
    const startedAt = Date.now();
    const validation = validateChatRequest(req.body);
    if (!validation.ok) {
      const payload: AuraErrorResponse = {
        error: validation.error,
        code: "INVALID_REQUEST",
      };
      return res.status(400).json(payload);
    }

    const { message, history, context } = validation.data;

    // Controllo di sicurezza preventivo PRIMA di inviare la richiesta a Gemini
    const safety = evaluatePreModelSafety(message);
    if (safety.crisisDetected && safety.reply) {
      const responsePayload: AuraChatResponse = {
        reply: safety.reply,
        crisisDetected: true,
        meta: {
          model: "safety-guardrail",
          source: "safety-guardrail",
          latencyMs: Date.now() - startedAt,
        },
      };
      return res.status(200).json(responsePayload);
    }

    const apiKey = getApiKeyFn();
    if (!apiKey) {
      const payload: AuraErrorResponse = {
        error:
          "Servizio AI non configurato: imposta la variabile server GEMINI_API_KEY nel pannello Settings > Secrets.",
        code: "MISSING_API_KEY",
      };
      return res.status(503).json(payload);
    }

    const wantsStream = Boolean(req.headers.accept?.includes("text/event-stream"));
    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    if (wantsStream) {
      res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      res.setHeader("X-Accel-Buffering", "no");
      res.flushHeaders?.();

      const keepalive = setInterval(() => {
        if (!res.writableEnded) {
          res.write(": keepalive\n\n");
        }
      }, sseHeartbeatMs);

      try {
        const emotionResult = await analyzeEmotionFn({
          apiKey,
          message,
          history,
          context,
          signal: abortController.signal,
        });
        const analysis = emotionResult.analysis ?? undefined;
        if (analysis && !res.writableEnded) {
          res.write(`event: analysis\ndata: ${JSON.stringify(analysis)}\n\n`);
        }

        const enrichedContext = analysis
          ? { ...context, emotionalAnalysis: analysis }
          : context;

        const result = await generateReplyStreamFn({
          apiKey,
          message,
          history,
          context: enrichedContext,
          signal: abortController.signal,
          onChunk: (chunkText, accumulatedText) => {
            if (!res.writableEnded) {
              res.write(
                `event: chunk\ndata: ${JSON.stringify({
                  chunk: chunkText,
                  accumulated: accumulatedText,
                })}\n\n`
              );
            }
          },
        });

        const responsePayload: AuraChatResponse = {
          reply: result.reply,
          crisisDetected: false,
          meta: {
            model: result.model,
            source: "gemini",
            latencyMs: Date.now() - startedAt,
          },
          emotionalAnalysis: analysis,
        };
        if (!res.writableEnded) {
          res.write(`event: done\ndata: ${JSON.stringify(responsePayload)}\n\n`);
          res.end();
        }
      } catch (error) {
        if (!abortController.signal.aborted && !res.writableEnded) {
          const mapped = mapGeminiError(error);
          const errName = error instanceof Error ? error.name : typeof error;
          const errStatus = (error as { status?: unknown })?.status;
          const errMsg = error instanceof Error ? error.message.slice(0, 200) : String(error ?? "").slice(0, 200);
          console.error("[AURA /api/chat] Gemini stream failed:", mapped.code, { errName, errStatus, errMsg });
          const payload: AuraErrorResponse = {
            error: mapped.message,
            code: mapped.code,
          };
          res.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
          res.end();
        }
      } finally {
        clearInterval(keepalive);
      }
      return;
    }

    try {
      const emotionResult = await analyzeEmotionFn({
        apiKey,
        message,
        history,
        context,
        signal: abortController.signal,
      });
      const analysis = emotionResult.analysis ?? undefined;
      const enrichedContext = analysis
        ? { ...context, emotionalAnalysis: analysis }
        : context;

      const result = await generateReplyFn({
        apiKey,
        message,
        history,
        context: enrichedContext,
        signal: abortController.signal,
      });

      const responsePayload: AuraChatResponse = {
        reply: result.reply,
        crisisDetected: false,
        meta: {
          model: result.model,
          source: "gemini",
          latencyMs: Date.now() - startedAt,
        },
        emotionalAnalysis: analysis,
      };
      return res.status(200).json(responsePayload);
    } catch (error) {
      if (abortController.signal.aborted && res.writableEnded) {
        return;
      }
      const mapped = mapGeminiError(error);
      const errName = error instanceof Error ? error.name : typeof error;
      const errStatus = (error as { status?: unknown })?.status;
      const errMsg = error instanceof Error ? error.message.slice(0, 200) : String(error ?? "").slice(0, 200);
      console.error("[AURA /api/chat] Gemini call failed:", mapped.code, { errName, errStatus, errMsg });
      const payload: AuraErrorResponse = {
        error: mapped.message,
        code: mapped.code,
      };
      return res.status(mapped.status).json(payload);
    }
  });

  app.post("/api/missions/generate", async (req, res) => {
    const validation = validateMissionGenerateRequest(req.body);
    if (!validation.ok) {
      const payload: AuraErrorResponse = {
        error: validation.error,
        code: "INVALID_REQUEST",
      };
      return res.status(400).json(payload);
    }

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const result = await generateAdaptiveMissions({
      context: validation.data,
      apiKey: getApiKeyFn(),
      useGemini: validation.data.useGemini,
      signal: abortController.signal,
    });

    return res.status(200).json(result);
  });

  app.post("/api/growth/insights", async (req, res) => {
    const validation = validateGrowthInsightsRequest(req.body);
    if (!validation.ok) {
      const payload: AuraErrorResponse = {
        error: validation.error,
        code: "INVALID_REQUEST",
      };
      return res.status(400).json(payload);
    }

    const abortController = new AbortController();
    res.on("close", () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    });

    const result = await generatePersonalInsights({
      context: validation.data,
      apiKey: getApiKeyFn(),
      useGemini: validation.data.useGemini,
      signal: abortController.signal,
    });

    return res.status(200).json(result);
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import("vite");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(__dirname, "dist");
    app.use(express.static(distDir));
    app.get("*path", (_req, res) => {
      res.sendFile(path.join(distDir, "index.html"));
    });
  }

  return app;
}

export async function startServer() {
  const port = resolveServerPort(process.env.PORT);
  const allowedOrigins = resolveCorsAllowlist();
  const app = await createAuraApp({ allowedOrigins });

  return new Promise<ReturnType<express.Express["listen"]>>((resolve) => {
    const server = app.listen(port, "0.0.0.0", () => {
      console.log(`AURA server listening on http://0.0.0.0:${port}`);
      resolve(server);
    });
  });
}

function isDirectServerExecution(): boolean {
  const rawEntry = process.argv[1];
  if (!rawEntry) return false;
  try {
    const entryPath = fs.realpathSync(path.resolve(rawEntry));
    const currentPath = fs.realpathSync(fileURLToPath(import.meta.url));
    return entryPath === currentPath;
  } catch {
    return false;
  }
}

if (isDirectServerExecution()) {
  startServer().catch((err) => {
    console.error("Failed to start AURA server:", err);
    process.exit(1);
  });
}
