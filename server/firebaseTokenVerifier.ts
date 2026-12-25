import { createPublicKey, X509Certificate, verify as verifySignature } from "node:crypto";

const FIREBASE_CERTS_URL =
  "https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com";
const MAX_TOKEN_LENGTH = 8_192;
const DEFAULT_CERT_CACHE_MS = 5 * 60 * 1_000;
const CLOCK_SKEW_SECONDS = 60;

export interface FirebaseIdentity {
  uid: string;
  email: string | null;
  emailVerified: boolean;
}

export class FirebaseTokenVerificationError extends Error {
  constructor(
    message: string,
    readonly status: 401 | 503
  ) {
    super(message);
    this.name = "FirebaseTokenVerificationError";
  }
}

interface FirebaseCertificateResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  json(): Promise<unknown>;
}

export interface FirebaseTokenVerifierOptions {
  projectId: string;
  fetchFn?: (url: string) => Promise<FirebaseCertificateResponse>;
  nowSeconds?: () => number;
}

function decodeJsonSegment(segment: string): Record<string, unknown> {
  if (!/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw new FirebaseTokenVerificationError("Token Firebase non valido.", 401);
  }
  try {
    const value: unknown = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("JWT segment is not an object");
    }
    return value as Record<string, unknown>;
  } catch {
    throw new FirebaseTokenVerificationError("Token Firebase non valido.", 401);
  }
}

function readMaxAgeMs(cacheControl: string | null): number {
  const match = cacheControl?.match(/(?:^|,)\s*max-age=(\d+)/i);
  if (!match) return DEFAULT_CERT_CACHE_MS;
  const seconds = Number(match[1]);
  if (!Number.isSafeInteger(seconds) || seconds < 1) return DEFAULT_CERT_CACHE_MS;
  return Math.min(seconds * 1_000, 24 * 60 * 60 * 1_000);
}

export function createFirebaseIdTokenVerifier(
  options: FirebaseTokenVerifierOptions
): (token: string) => Promise<FirebaseIdentity> {
  const projectId = options.projectId.trim();
  if (!projectId) {
    throw new Error("FIREBASE_PROJECT_ID is required.");
  }

  const fetchFn =
    options.fetchFn ??
    (async (url: string) =>
      fetch(url, { signal: AbortSignal.timeout(5_000) }) as Promise<FirebaseCertificateResponse>);
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1_000));
  let certificateCache: {
    certificates: Record<string, string>;
    expiresAt: number;
  } | null = null;

  const loadCertificates = async (forceRefresh = false) => {
    const now = nowSeconds() * 1_000;
    if (!forceRefresh && certificateCache && certificateCache.expiresAt > now) {
      return certificateCache.certificates;
    }

    let response: FirebaseCertificateResponse;
    try {
      response = await fetchFn(FIREBASE_CERTS_URL);
    } catch {
      throw new FirebaseTokenVerificationError(
        "Verifica identità temporaneamente non disponibile.",
        503
      );
    }
    if (!response.ok) {
      throw new FirebaseTokenVerificationError(
        "Verifica identità temporaneamente non disponibile.",
        503
      );
    }

    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new FirebaseTokenVerificationError(
        "Risposta delle chiavi Firebase non valida.",
        503
      );
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw new FirebaseTokenVerificationError(
        "Risposta delle chiavi Firebase non valida.",
        503
      );
    }

    const certificates: Record<string, string> = {};
    for (const [kid, pem] of Object.entries(body)) {
      if (kid && typeof pem === "string" && pem.includes("-----BEGIN")) {
        certificates[kid] = pem;
      }
    }
    if (Object.keys(certificates).length === 0) {
      throw new FirebaseTokenVerificationError(
        "Chiavi pubbliche Firebase non disponibili.",
        503
      );
    }

    certificateCache = {
      certificates,
      expiresAt: now + readMaxAgeMs(response.headers.get("cache-control")),
    };
    return certificates;
  };

  return async (token: string): Promise<FirebaseIdentity> => {
    if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      throw new FirebaseTokenVerificationError("Token Firebase non valido.", 401);
    }
    const parts = token.split(".");
    if (parts.length !== 3 || parts.some((part) => !part)) {
      throw new FirebaseTokenVerificationError("Token Firebase non valido.", 401);
    }

    const header = decodeJsonSegment(parts[0]);
    const claims = decodeJsonSegment(parts[1]);
    if (header.alg !== "RS256" || typeof header.kid !== "string" || !header.kid) {
      throw new FirebaseTokenVerificationError("Intestazione token Firebase non valida.", 401);
    }

    let certificates = await loadCertificates();
    if (!certificates[header.kid]) {
      certificates = await loadCertificates(true);
    }
    const certificate = certificates[header.kid];
    if (!certificate) {
      throw new FirebaseTokenVerificationError("Firma token Firebase non riconosciuta.", 401);
    }

    let signatureValid = false;
    try {
      let publicKey;
      try {
        publicKey = new X509Certificate(certificate).publicKey;
      } catch {
        publicKey = createPublicKey(certificate);
      }
      signatureValid = verifySignature(
        "RSA-SHA256",
        Buffer.from(`${parts[0]}.${parts[1]}`),
        publicKey,
        Buffer.from(parts[2], "base64url")
      );
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) {
      throw new FirebaseTokenVerificationError("Firma token Firebase non valida.", 401);
    }

    const now = nowSeconds();
    const expectedIssuer = `https://securetoken.google.com/${projectId}`;
    if (
      claims.aud !== projectId ||
      claims.iss !== expectedIssuer ||
      typeof claims.sub !== "string" ||
      claims.sub.length < 1 ||
      claims.sub.length > 128 ||
      typeof claims.exp !== "number" ||
      typeof claims.iat !== "number" ||
      typeof claims.auth_time !== "number" ||
      claims.exp <= now ||
      claims.iat < 0 ||
      claims.auth_time < 0 ||
      claims.iat > now + CLOCK_SKEW_SECONDS ||
      claims.auth_time > now + CLOCK_SKEW_SECONDS ||
      claims.auth_time > claims.iat ||
      (typeof claims.user_id === "string" && claims.user_id !== claims.sub)
    ) {
      throw new FirebaseTokenVerificationError("Token Firebase scaduto o non valido per questo progetto.", 401);
    }

    return {
      uid: claims.sub,
      email: typeof claims.email === "string" ? claims.email : null,
      emailVerified: claims.email_verified === true,
    };
  };
}

let defaultVerifierProjectId = "";
let defaultVerifier: ((token: string) => Promise<FirebaseIdentity>) | null = null;

export function verifyFirebaseIdToken(token: string): Promise<FirebaseIdentity> {
  const projectId = process.env.FIREBASE_PROJECT_ID?.trim() || "";
  if (!projectId) {
    throw new FirebaseTokenVerificationError(
      "Il backend non è ancora configurato per verificare gli account Firebase.",
      503
    );
  }
  if (!defaultVerifier || defaultVerifierProjectId !== projectId) {
    defaultVerifierProjectId = projectId;
    defaultVerifier = createFirebaseIdTokenVerifier({ projectId });
  }
  return defaultVerifier(token);
}
