# AURA AI — Backend Security Design (Pre-implementation)

**Status:** Design gate; no runtime security behavior changed by this document.  
**Branch:** `aura/evolution/phase-0-audit`  
**Date:** 2026-12-25

## 1. Decision summary

AURA's current Express backend must be treated as an unauthenticated API. The application currently has no declared Firebase client SDK, Firebase Admin SDK, OIDC/JWT verification library, or other identity provider dependency in the reviewed branch's `package.json`; code search and the recursive repository tree also did not find Firebase Auth initialization, `getIdToken`, `onAuthStateChanged`, Firebase project configuration or Firestore rules. The user has now confirmed that AURA was developed from Google AI Studio. The known Firebase project is `pro-essence-slxdt`, with Google Authentication reported enabled in the AI Studio workflow/preview. However, that setup is not currently traceable to this GitHub source tree, so it must not be assumed to protect this Express API. The actual hosting gateway and any external access controls have not been verified.

**Do not implement token verification against an assumed Firebase project.** Before selecting the verifier, confirm the intended identity provider, project/tenant identifier, hosting environment, and whether the Android/web client is already registered. A client-supplied user ID, email, origin, or consent boolean must never establish identity or authorization.

## 2. Confirmed API surface

| Route | Method | Current behavior | Security requirement |
|---|---|---|---|
| `/api/health` | GET | Reports process/AI configuration | Keep minimal; avoid exposing secrets or internal config |
| `/api/cognitive/health` | GET | Reports cognitive subsystem health | Keep minimal; no personal data |
| `/api/cognitive/route` | POST | Accepts cognitive input, client consent flag and optional operational snapshot | Require verified identity if it can process user-specific context; server-side purpose-specific consent; strict schema and quotas |
| `/api/chat` | POST | Sends chat/history/context to Gemini; supports SSE | Require abuse controls; decide account/session model and data-handling disclosures; strict schema and quotas |
| `/api/missions/generate` | POST | Generates adaptive missions; remote path accepts request context | Current client flow should remain local-first; if retained, limit to non-personal/safety-only inputs or require verified consent |
| `/api/growth/insights` | POST | Returns neutral local insights after stripping personal context | Keep local-first; avoid accepting unnecessary personal data |

The server listens on `0.0.0.0`. That makes the process reachable on its network interfaces; actual internet exposure depends on hosting/network configuration and remains unverified.

## 3. Threat model

### Assets
- Conversation content and user-provided context.
- Emotional interpretations, check-ins, goals, plans, missions and memory.
- AI provider credentials and operational secrets.
- Consent state, revocation history and audit metadata.
- Availability and cost limits of the AI backend.

### Threats
1. Unauthenticated callers invoke AI endpoints, consume quota or submit abusive content.
2. A caller forges `consentEnabled: true` or supplies another user's identifier/context.
3. Cross-user access emerges if server persistence is added without a verified subject boundary.
4. Oversized, malformed or deeply nested payloads consume CPU/memory or bypass validation.
5. Logs accidentally retain conversation text, emotional data, tokens or secrets.
6. A compromised client replays requests after consent revocation.
7. Trusting arbitrary forwarded headers or IP addresses creates spoofable rate-limit identities.
8. A future deployment assumes CORS is access control; non-browser callers bypass browser CORS enforcement.

## 4. Required architecture before cloud personalization

### Identity
- Select one supported identity provider and explicitly configure the expected issuer, audience/project/tenant and allowed token type.
- Client obtains a short-lived provider-issued ID token over the official SDK/flow.
- Server verifies signature, issuer, audience, expiry and relevant claims using a maintained verifier.
- Server derives the subject exclusively from the verified token. Ignore user IDs supplied in request bodies.
- Reject missing, malformed, expired, wrong-audience and wrong-issuer tokens with 401.
- Never store raw ID tokens in logs or persistent application storage.

### Authorization and isolation
- Every user-owned resource is scoped to the verified subject.
- Server-side repository methods require a verified principal; no global mutable user state.
- Cross-user reads/writes must fail closed with 403/404.
- Do not introduce cloud persistence until ownership and deletion semantics are tested.

### Consent
- Separate purposes: AI memory, adaptive learning, optional cloud processing and any future research/analytics.
- A consent grant is a server-side record tied to the verified subject, purpose, policy version, timestamp and revocation state.
- A request body boolean is never proof of consent.
- Revocation invalidates subsequent processing immediately; queued work must re-check before use.
- If the consent service is unavailable, corrupted or ambiguous, deny the relevant processing.
- Local-only features remain usable without AI-memory consent wherever the feature's own data rules permit.

### Abuse and transport controls
- Apply bounded request sizes and strict per-route schemas.
- Add rate limiting at a trusted edge or shared store for multi-instance deployment; an in-memory limiter alone is not a production control.
- Do not trust `X-Forwarded-For` unless the exact trusted proxy topology is configured.
- Add security headers appropriate to the actual web/Capacitor deployment. Avoid a generic CSP that breaks the app's required origins.
- Restrict methods and CORS as defense-in-depth, not authentication.
- Return generic client errors; redact request bodies, tokens, prompts and personal data from logs.
- Add timeouts, concurrency caps and per-subject/provider cost budgets.

## 5. Implementation sequence

1. **Environment decision (blocking):** integrate the confirmed AI Studio/Firebase setup (`pro-essence-slxdt`, Google Authentication enabled in the AI Studio workflow/preview) into the GitHub repository. Confirm whether the preview's auth code/config must be brought into this repo, the Android app registration, hosting platform and trusted proxy topology. Do not silently substitute a different project.
2. Add a provider-specific server token verifier behind an injectable interface; unit-test valid and invalid claims.
3. Add authentication middleware to protected routes and a verified-principal type that cannot be constructed from request JSON.
4. Add per-subject authorization boundaries and negative cross-user tests.
5. Implement server-verifiable purpose-specific consent with grant, revoke, expiry/version and fail-closed tests.
6. Add shared/edge rate limits, route-specific quotas, security headers and redacted structured logs.
7. Add server TypeScript checking and API integration tests to CI.
8. Only after these gates pass, consider cloud persistence or user-specific AI processing.

## 6. Mandatory test matrix

- No token → 401 on every protected route.
- Malformed token → 401.
- Expired token → 401.
- Wrong issuer/audience/project → 401.
- Valid token → principal subject comes from verified claims.
- Request body containing a forged `uid`/email → ignored.
- User A requests User B resource → denied.
- Consent absent/false/revoked/corrupt/provider unavailable → personal processing denied.
- Client toggles `consentEnabled` to true → does not grant permission.
- Revocation during an asynchronous request → processing re-checks before downstream use.
- Burst requests exceed configured quota → 429 with bounded retry guidance.
- Logs contain no prompt text, emotional context, auth token or API key.
- Existing local-only mission generation continues without network access and without AI-memory consent.

## 7. Explicit non-goals for this patch

- No crisis classifier rewrite or claims of clinical risk detection.
- No automatic contact with emergency services or clinicians.
- No new cloud database or paid infrastructure by default.
- No Android signing keystore/password rotation without a release-continuity plan.
- No merge to `main` without explicit review and approval.
- No change to local memory/consent behavior merely to make server personalization easier.

## 8. Separate signing-workflow concern

The public workflow contains a fixed SHA-256 fingerprint of the Android keystore password. No plaintext password or private keystore was observed in the inspected workflow, but the fingerprint enables offline guessing attempts if the underlying password is weak or reused. This should be reviewed separately. Do not rotate the keystore or change signing identity casually; preserving update compatibility is essential.
