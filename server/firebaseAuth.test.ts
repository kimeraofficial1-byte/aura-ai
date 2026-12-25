import test from "node:test";
import assert from "node:assert/strict";
import {
  generateKeyPairSync,
  sign as signJwt,
} from "node:crypto";
import {
  createFirebaseIdTokenVerifier,
  type FirebaseIdentity,
} from "./firebaseTokenVerifier";
import {
  createFirebaseAuthMiddleware,
  type AuraAuthenticatedRequest,
} from "./firebaseAuthMiddleware";
import type { Request, Response } from "express";

const PROJECT_ID = "aura-test-project";
const NOW = 1_800_000_000;
const KID = "aura-test-key";

const { privateKey, publicKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
});
const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

function encode(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function createToken(overrides: Record<string, unknown> = {}): string {
  const header = encode({ alg: "RS256", kid: KID, typ: "JWT" });
  const payload = encode({
    aud: PROJECT_ID,
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    sub: "firebase-user-123",
    user_id: "firebase-user-123",
    email: "person@example.test",
    email_verified: true,
    iat: NOW - 60,
    auth_time: NOW - 120,
    exp: NOW + 3_000,
    ...overrides,
  });
  const input = `${header}.${payload}`;
  const signature = signJwt("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  return `${input}.${signature}`;
}

function createVerifier() {
  let fetchCount = 0;
  const verifier = createFirebaseIdTokenVerifier({
    projectId: PROJECT_ID,
    nowSeconds: () => NOW,
    fetchFn: async () => {
      fetchCount += 1;
      return {
        ok: true,
        status: 200,
        headers: { get: () => "public, max-age=3600" },
        json: async () => ({ [KID]: publicKeyPem }),
      };
    },
  });
  return { verifier, getFetchCount: () => fetchCount };
}

test("Firebase ID token: verifica firma, progetto, issuer e identità", async () => {
  const { verifier, getFetchCount } = createVerifier();
  const identity = await verifier(createToken());
  assert.deepEqual(identity, {
    uid: "firebase-user-123",
    email: "person@example.test",
    emailVerified: true,
  } satisfies FirebaseIdentity);
  assert.equal(getFetchCount(), 1);
});

test("Firebase ID token: rifiuta audience di un altro progetto", async () => {
  const { verifier } = createVerifier();
  await assert.rejects(
    verifier(createToken({ aud: "another-project" })),
    /Token Firebase scaduto o non valido/
  );
});

test("Firebase ID token: rifiuta token scaduti e issued-at futuri", async () => {
  const { verifier } = createVerifier();
  await assert.rejects(verifier(createToken({ exp: NOW - 1 })), /Token Firebase scaduto/);
  await assert.rejects(verifier(createToken({ iat: NOW + 120 })), /Token Firebase scaduto/);
});

test("Firebase ID token: rifiuta firma alterata e chiave sconosciuta", async () => {
  const { verifier } = createVerifier();
  const valid = createToken();
  const parts = valid.split(".");
  const tamperedPayload = encode({
    aud: PROJECT_ID,
    iss: `https://securetoken.google.com/${PROJECT_ID}`,
    sub: "different-user",
    iat: NOW - 60,
    auth_time: NOW - 120,
    exp: NOW + 3_000,
  });
  await assert.rejects(verifier(`${parts[0]}.${tamperedPayload}.${parts[2]}`), /Firma token Firebase non valida/);

  const unknownKidHeader = encode({ alg: "RS256", kid: "unknown-key" });
  const input = `${unknownKidHeader}.${parts[1]}`;
  const signature = signJwt("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  await assert.rejects(verifier(`${input}.${signature}`), /Firma token Firebase non riconosciuta/);
});

test("Firebase middleware: modalità opzionale consente richieste senza token", async () => {
  let nextCalled = false;
  const middleware = createFirebaseAuthMiddleware({ required: false });
  const req = { header: () => undefined } as unknown as Request;
  const res = {} as Response;
  await middleware(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});

test("Firebase middleware: modalità obbligatoria rifiuta richieste anonime", async () => {
  let statusCode = 0;
  let payload: unknown;
  const res = {
    status(code: number) { statusCode = code; return this; },
    json(value: unknown) { payload = value; return this; },
  } as unknown as Response;
  const middleware = createFirebaseAuthMiddleware({ required: true });
  await middleware(
    { header: () => undefined } as unknown as Request,
    res,
    () => assert.fail("next() non deve essere chiamato")
  );
  assert.equal(statusCode, 401);
  assert.equal((payload as { code: string }).code, "AUTH_REQUIRED");
});

test("Firebase middleware: verifica il Bearer token e associa solo l'identità verificata", async () => {
  const expected: FirebaseIdentity = {
    uid: "firebase-user-123",
    email: "person@example.test",
    emailVerified: true,
  };
  let nextCalled = false;
  const req = {
    header: (name: string) => name === "authorization" ? "Bearer verified-token" : undefined,
  } as unknown as AuraAuthenticatedRequest;
  const res = {} as Response;
  const middleware = createFirebaseAuthMiddleware({
    verifyToken: async (token) => {
      assert.equal(token, "verified-token");
      return expected;
    },
  });
  await middleware(req, res, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
  assert.deepEqual(req.auraUser, expected);
});

test("Firebase middleware: rifiuta token non validi senza esporre dettagli interni", async () => {
  let statusCode = 0;
  let payload: unknown;
  const res = {
    status(code: number) { statusCode = code; return this; },
    json(value: unknown) { payload = value; return this; },
  } as unknown as Response;
  const middleware = createFirebaseAuthMiddleware({
    verifyToken: async () => { throw new Error("private verification detail"); },
  });
  await middleware(
    { header: () => "Bearer invalid-token" } as unknown as Request,
    res,
    () => assert.fail("next() non deve essere chiamato")
  );
  assert.equal(statusCode, 401);
  assert.deepEqual(payload, {
    error: "Sessione non valida o scaduta. Accedi nuovamente.",
    code: "AUTH_INVALID",
  });
});
