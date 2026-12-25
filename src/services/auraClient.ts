/// <reference types="vite/client" />
import { Capacitor } from "@capacitor/core";
import { getFirebaseIdToken } from "./authService";
import type {
  PersonalInsightsContext,
  PersonalInsightsResult,
} from "../growth/types";
import type {
  MissionGenerationContext,
  MissionGenerationResult,
} from "../missions/types";
import type {
  AuraChatRequest,
  AuraChatResponse,
  AuraErrorCode,
  AuraErrorResponse,
  EmotionalAnalysis,
} from "../types/aura";

const CLIENT_TIMEOUT_MS = 150_000;
const HEALTH_TIMEOUT_MS = 8_000;

export async function buildOptionalAuthorizationHeader(
  getToken: () => Promise<string | null> = getFirebaseIdToken
): Promise<Record<string, string>> {
  try {
    const token = await getToken();
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    throw new AuraClientError(
      "Non è stato possibile verificare la sessione Google. Accedi nuovamente e riprova.",
      401,
      "INVALID_REQUEST"
    );
  }
}

export type AuraClientErrorCode =
  | AuraErrorCode
  | "NETWORK_ERROR"
  | "BACKEND_NOT_CONFIGURED";

export type AuraBackendResolutionStatus =
  | "configured_https"
  | "same_origin_web"
  | "missing_backend_url"
  | "invalid_backend_url";

export interface AuraBackendResolution {
  status: AuraBackendResolutionStatus;
  baseUrl: string | null;
  isNative: boolean;
  error?: string;
}

export interface AuraBackendHealthResult {
  ok: boolean;
  configured: boolean;
  geminiConfigured: boolean;
  model?: string;
  error?: string;
  code?: AuraClientErrorCode;
}

export interface AuraRuntimeProbe {
  isNativePlatform?: boolean;
  protocol?: string;
  rawBaseUrl?: string;
}

export function isNativeCapacitorRuntime(runtime?: AuraRuntimeProbe): boolean {
  if (typeof runtime?.isNativePlatform === "boolean") {
    return runtime.isNativePlatform;
  }
  try {
    if (Capacitor.isNativePlatform()) {
      return true;
    }
  } catch {
    // Fallback se Capacitor non è inizializzato in ambienti SSR o test
  }
  const protocol =
    runtime?.protocol ??
    (typeof window !== "undefined" ? window.location?.protocol : undefined);
  return protocol === "capacitor:" || protocol === "file:";
}

function readConfiguredEnvBaseUrl(explicitRaw?: string): string {
  if (typeof explicitRaw === "string") {
    return explicitRaw.trim();
  }
  try {
    const raw: unknown = import.meta.env.VITE_AURA_API_BASE_URL;
    return typeof raw === "string" ? raw.trim() : "";
  } catch {
    return "";
  }
}

export function resolveAuraBackendBaseUrl(
  runtime?: AuraRuntimeProbe
): AuraBackendResolution {
  const isNative = isNativeCapacitorRuntime(runtime);
  const raw = readConfiguredEnvBaseUrl(runtime?.rawBaseUrl);

  if (!raw) {
    if (isNative) {
      return {
        status: "missing_backend_url",
        baseUrl: null,
        isNative: true,
        error:
          "Servizio AI online non configurato per Android: imposta un endpoint backend HTTPS reale (VITE_AURA_API_BASE_URL) in build. Tutte le funzioni locali restano attive.",
      };
    }
    return {
      status: "same_origin_web",
      baseUrl: "",
      isNative: false,
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      status: "invalid_backend_url",
      baseUrl: null,
      isNative,
      error:
        "URL backend AURA AI non valido. È richiesto un indirizzo HTTPS valido.",
    };
  }

  if (parsed.protocol !== "https:") {
    return {
      status: "invalid_backend_url",
      baseUrl: null,
      isNative,
      error:
        "Connessione non sicura bloccata: l'URL backend AURA AI deve utilizzare esclusivamente HTTPS.",
    };
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return {
      status: "invalid_backend_url",
      baseUrl: null,
      isNative,
      error:
        "URL backend AURA AI non valido: non sono ammesse credenziali, query o frammenti nell'URL base.",
    };
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, "");
  const normalizedBaseUrl = `${parsed.origin}${normalizedPath}`;
  return {
    status: "configured_https",
    baseUrl: normalizedBaseUrl,
    isNative,
  };
}

export function buildAuraEndpointUrl(
  endpointPath: `/${string}`,
  runtime?: AuraRuntimeProbe
): string {
  const resolved = resolveAuraBackendBaseUrl(runtime);
  if (resolved.baseUrl === null) {
    throw new AuraClientError(
      resolved.error ||
        "Backend HTTPS AURA AI non configurato. Le funzionalità locali restano disponibili.",
      503,
      "BACKEND_NOT_CONFIGURED"
    );
  }
  return `${resolved.baseUrl}${endpointPath}`;
}

export class AuraClientError extends Error {
  status: number;
  code: AuraClientErrorCode;

  constructor(message: string, status: number, code: AuraClientErrorCode) {
    super(message);
    this.name = "AuraClientError";
    this.status = status;
    this.code = code;
  }
}

export interface SendAuraChatOptions {
  onChunk?: (accumulatedText: string) => void;
  onAnalysis?: (analysis: EmotionalAnalysis) => void;
  runtime?: AuraRuntimeProbe;
  /** Injectable token provider for deterministic tests; production uses Firebase by default. */
  getToken?: () => Promise<string | null>;
}

export function resolveAuraErrorStatus(
  code: AuraClientErrorCode | undefined,
  explicitStatus?: unknown,
  fallbackStatus = 502
): number {
  if (
    typeof explicitStatus === "number" &&
    Number.isInteger(explicitStatus) &&
    explicitStatus >= 400 &&
    explicitStatus <= 599
  ) {
    return explicitStatus;
  }
  switch (code) {
    case "INVALID_REQUEST":
      return 400;
    case "RATE_LIMIT":
      return 429;
    case "MISSING_API_KEY":
    case "BACKEND_NOT_CONFIGURED":
      return 503;
    case "TIMEOUT":
      return 504;
    case "INVALID_API_KEY":
    case "MODEL_NOT_FOUND":
    case "UPSTREAM_ERROR":
    default:
      return fallbackStatus;
  }
}

export async function checkAuraBackendHealth(
  options?: { runtime?: AuraRuntimeProbe; timeoutMs?: number }
): Promise<AuraBackendHealthResult> {
  const resolved = resolveAuraBackendBaseUrl(options?.runtime);
  if (resolved.baseUrl === null) {
    return {
      ok: false,
      configured: false,
      geminiConfigured: false,
      error: resolved.error,
      code: "BACKEND_NOT_CONFIGURED",
    };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(
    () => controller.abort(),
    options?.timeoutMs ?? HEALTH_TIMEOUT_MS
  );
  try {
    const response = await fetch(`${resolved.baseUrl}/api/health`, {
      method: "GET",
      headers: { Accept: "application/json" },
      signal: controller.signal,
    });
    if (!response.ok) {
      return {
        ok: false,
        configured: true,
        geminiConfigured: false,
        error: `Il backend ha risposto con stato ${response.status}.`,
        code: "UPSTREAM_ERROR",
      };
    }
    const payload = (await response.json()) as {
      ok?: boolean;
      geminiConfigured?: boolean;
      model?: string;
    };
    return {
      ok: Boolean(payload?.ok),
      configured: true,
      geminiConfigured: Boolean(payload?.geminiConfigured),
      model: typeof payload?.model === "string" ? payload.model : undefined,
    };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") {
      return {
        ok: false,
        configured: true,
        geminiConfigured: false,
        error: "Timeout durante la verifica del backend AURA AI (/api/health).",
        code: "TIMEOUT",
      };
    }
    return {
      ok: false,
      configured: true,
      geminiConfigured: false,
      error: "Backend AURA AI non raggiungibile. Verifica la connessione HTTPS.",
      code: "NETWORK_ERROR",
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function sendAuraChatMessage(
  payload: AuraChatRequest,
  options?: SendAuraChatOptions
): Promise<AuraChatResponse> {
  const chatUrl = buildAuraEndpointUrl("/api/chat", options?.runtime);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), CLIENT_TIMEOUT_MS);

  try {
    const authorizationHeader = await buildOptionalAuthorizationHeader(options?.getToken);
    const response = await fetch(chatUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream, application/json",
        ...authorizationHeader,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    const contentType = response.headers.get("content-type") || "";

    if (response.ok && contentType.includes("text/event-stream") && response.body) {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let finalPayload: AuraChatResponse | null = null;
      let streamDone = false;

      type ParsedSseEvent =
        | { type: "analysis"; analysis: EmotionalAnalysis }
        | { type: "chunk"; accumulated: string }
        | { type: "done"; payload: AuraChatResponse }
        | null;

      const parseSseEventBlock = (block: string): ParsedSseEvent => {
        const lines = block.split("\n");
        let eventName = "message";
        const dataLines: string[] = [];

        for (const line of lines) {
          if (line.startsWith(":")) continue;
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataLines.push(line.slice(5).trim());
          }
        }

        if (dataLines.length === 0) return null;
        const rawData = dataLines.join("\n");
        const parsed = JSON.parse(rawData) as Record<string, unknown>;

        if (eventName === "analysis" && typeof parsed.primaryEmotion === "string") {
          return { type: "analysis", analysis: parsed as unknown as EmotionalAnalysis };
        }
        if (eventName === "chunk" && typeof parsed.accumulated === "string") {
          return { type: "chunk", accumulated: parsed.accumulated };
        }
        if (eventName === "done") {
          return { type: "done", payload: parsed as unknown as AuraChatResponse };
        }
        if (eventName === "error") {
          const errData = parsed as Partial<AuraErrorResponse> & { status?: unknown };
          const code = errData.code || "UPSTREAM_ERROR";
          const status = resolveAuraErrorStatus(code, errData.status, 502);
          throw new AuraClientError(
            errData.error ||
              "Non è stato possibile ottenere una risposta da AURA AI. Riprova tra poco.",
            status,
            code
          );
        }
        return null;
      };

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) {
            streamDone = true;
            break;
          }
          buffer += decoder.decode(value, { stream: true }).replace(/\r\n/g, "\n");

          let boundaryIndex = buffer.indexOf("\n\n");
          while (boundaryIndex !== -1) {
            const eventBlock = buffer.slice(0, boundaryIndex);
            buffer = buffer.slice(boundaryIndex + 2);
            if (eventBlock.trim()) {
              const evt = parseSseEventBlock(eventBlock);
              if (evt?.type === "analysis") {
                options?.onAnalysis?.(evt.analysis);
              } else if (evt?.type === "chunk") {
                options?.onChunk?.(evt.accumulated);
              } else if (evt?.type === "done") {
                finalPayload = evt.payload;
              }
            }
            boundaryIndex = buffer.indexOf("\n\n");
          }
        }

        if (buffer.trim()) {
          const evt = parseSseEventBlock(buffer);
          if (evt?.type === "analysis") {
            options?.onAnalysis?.(evt.analysis);
          } else if (evt?.type === "chunk") {
            options?.onChunk?.(evt.accumulated);
          } else if (evt?.type === "done") {
            finalPayload = evt.payload;
          }
        }
      } finally {
        if (!streamDone) {
          await reader.cancel().catch(() => {});
        }
      }

      if (!finalPayload || typeof finalPayload.reply !== "string" || !finalPayload.reply.trim()) {
        throw new AuraClientError(
          "Risposta incompleta ricevuta dal server AI.",
          502,
          "UPSTREAM_ERROR"
        );
      }

      return finalPayload;
    }

    const isJson = contentType.includes("application/json");
    const data = isJson ? await response.json() : null;

    if (!response.ok) {
      const errData = (data ?? {}) as Partial<AuraErrorResponse> & { status?: unknown };
      const code = errData.code || "UPSTREAM_ERROR";
      const status = resolveAuraErrorStatus(
        code,
        errData.status ?? response.status,
        response.status || 502
      );
      throw new AuraClientError(
        errData.error ||
          "Non è stato possibile ottenere una risposta da AURA AI. Riprova tra poco.",
        status,
        code
      );
    }

    const chatData = data as Partial<AuraChatResponse> | null;
    if (!chatData || typeof chatData.reply !== "string" || !chatData.reply.trim()) {
      throw new AuraClientError(
        "Risposta vuota o non valida ricevuta dal server AI.",
        502,
        "UPSTREAM_ERROR"
      );
    }

    return chatData as AuraChatResponse;
  } catch (error) {
    if (error instanceof AuraClientError) {
      throw error;
    }
    if (error instanceof DOMException && error.name === "AbortError") {
      throw new AuraClientError(
        "La richiesta ha impiegato troppo tempo (timeout). Verifica la connessione e riprova.",
        504,
        "TIMEOUT"
      );
    }
    throw new AuraClientError(
      "Connessione al server AI non riuscita. Verifica che il servizio sia attivo e riprova.",
      0,
      "NETWORK_ERROR"
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function requestAdaptiveMissions(
  payload: MissionGenerationContext & { useGemini?: boolean },
  runtime?: AuraRuntimeProbe
): Promise<MissionGenerationResult> {
  const endpointUrl = buildAuraEndpointUrl("/api/missions/generate", runtime);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30_000);

  try {
    const authorizationHeader = await buildOptionalAuthorizationHeader();
    const response = await fetch(endpointUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authorizationHeader },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new AuraClientError(
        "Impossibile aggiornare le missioni in questo momento.",
        response.status,
        "UPSTREAM_ERROR"
      );
    }

    return (await response.json()) as MissionGenerationResult;
  } catch (error) {
    if (error instanceof AuraClientError) throw error;
    throw new AuraClientError(
      "Connessione non riuscita durante la generazione delle missioni.",
      0,
      "NETWORK_ERROR"
    );
  } finally {
    clearTimeout(timeoutId);
  }
}

export async function requestPersonalInsights(
  payload: PersonalInsightsContext & { useGemini?: boolean },
  runtime?: AuraRuntimeProbe
): Promise<PersonalInsightsResult> {
  const endpointUrl = buildAuraEndpointUrl("/api/growth/insights", runtime);
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 30_000);

  try {
    const authorizationHeader = await buildOptionalAuthorizationHeader();
    const response = await fetch(endpointUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...authorizationHeader },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new AuraClientError(
        "Impossibile generare le osservazioni personali in questo momento.",
        response.status,
        "UPSTREAM_ERROR"
      );
    }

    return (await response.json()) as PersonalInsightsResult;
  } catch (error) {
    if (error instanceof AuraClientError) throw error;
    throw new AuraClientError(
      "Connessione non riuscita durante l'analisi della crescita personale.",
      0,
      "NETWORK_ERROR"
    );
  } finally {
    clearTimeout(timeoutId);
  }
}
