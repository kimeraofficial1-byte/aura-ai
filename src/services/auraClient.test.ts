import test from "node:test";
import assert from "node:assert/strict";
import {
  AuraClientError,
  buildOptionalAuthorizationHeader,
} from "./auraClient";

test("authorization header: includes a Firebase bearer token when web or native session exists", async () => {
  const headers = await buildOptionalAuthorizationHeader(async () => "firebase-id-token");
  assert.deepEqual(headers, {
    Authorization: "Bearer firebase-id-token",
  });
});

test("authorization header: keeps anonymous requests valid when no session exists", async () => {
  const headers = await buildOptionalAuthorizationHeader(async () => null);
  assert.deepEqual(headers, {});
});

test("authorization header: fails closed when the session token cannot be retrieved", async () => {
  await assert.rejects(
    buildOptionalAuthorizationHeader(async () => {
      throw new Error("private auth failure");
    }),
    (error: unknown) =>
      error instanceof AuraClientError &&
      error.status === 401 &&
      error.message.includes("Accedi nuovamente")
  );
});
