# AURA AI — Phase 0 Read-only Technical Audit

**Audit date:** 2026-12-25  
**Repository:** `kimeraofficial1-byte/aura-ai`  
**Baseline audited:** `main` at `e49fb72b0c5ed5413ee8cb768d923909b7c32812`  
**Implementation/review branch:** `aura/evolution/phase-0-audit`  
**Reviewed branch head:** `f1ad8b1f48348cc33859dd32e9ae9d244550a6`  
**Scope:** Static repository inspection, focused backend security verification, and review of the isolated Phase 1 mission-generation patch. The implementation branch is separate from `main`; no merge was performed.

## 1. Executive summary

AURA already contains substantial foundations for emotional analysis, conversational empathy, consent lifecycle, memory, adaptive missions, planning, personal growth, cognitive orchestration, metacognition, and controlled learning. The first isolated Phase 1 patch now routes mission generation through the local engine and has passed the repository CI workflow on the reviewed branch head. The backend identity/consent boundary remains a release blocker and has not been changed.

The current repository should still be treated as a development prototype, not a clinically validated product or emergency service.

## 2. Existing foundations identified

- Emotional analysis: 12 declared categories, confidence/uncertainty flags, evidence and stress-signal fields (`src/emotion/types.ts`, `src/emotion/analyzer.ts`).
- Empathy strategy and response guidance (`src/emotion/empathy.ts`, `server/auraAgent.ts`).
- Local memory store with consent checks, bounded retention, export/deletion paths and fail-closed behavior (`src/memory/storage.ts`).
- Separate AI-memory and learning consent lifecycle, access scopes, revocation and cleanup (`src/cognitive/consentLifecycleService.ts`).
- Learning guardrails and audit events (`src/cognitive/learningSafetyGuard.ts`).
- Adaptive mission catalogue and local ranking by energy, time, emotion, preferences, goals and existing mission status (`src/missions/engine.ts`).
- Goal management, progress history, reflections and local insights (`src/growth/engine.ts`).
- Planning and reasoning engines (`src/planning/planningEngine.ts`, `src/reasoning/reasoningEngine.ts`).
- Cognitive coordinator, orchestration, experience graph and authorization controls (`src/cognitive/cognitiveCoordinator.ts` and related modules).
- Android/Capacitor packaging and an Actions workflow that runs TypeScript checks, 60 Node test files, web build and Android APK packaging.

## 3. Findings and priorities

### P0 — Release-blocking safety and privacy review

0. **The repository is publicly readable and the Android workflow contains a fixed SHA-256 fingerprint of the signing-store password.** No plaintext password or private keystore was observed in the inspected workflow, but a public unsalted password hash can enable offline guessing if the password is weak or reused. Review password strength and exposure; consider removing the fixed fingerprint check and rotating signing credentials if there is any doubt. Do not rotate or replace the signing keystore without a planned release-continuity procedure.

1. **Confirmed: the Express API has no server-side authentication or authorization middleware in the reviewed server entry point.** `server.ts` registers JSON parsing and CORS, then mounts `/api/cognitive/*`, `/api/chat`, `/api/missions/generate` and `/api/growth/insights` without an identity-verification layer. The inspected `package.json` declares neither Firebase Client/Admin SDK nor another authentication SDK. No Firebase Admin token verification is present in the inspected route path. This is a confirmed code-level gap; deployment-level gateway protection, if any, has not been verified. CORS is not authentication: requests without an `Origin` header pass the CORS middleware, and same-origin/allowlisted browser origins do not establish user identity. Before public deployment or cloud persistence of personal data, add verified identity, per-user authorization/isolation, abuse controls, rate limits and monitoring to every applicable API route.
2. **Crisis handling is primarily regex-based.** `server/safety.ts` evaluates the current message using keyword patterns and returns a fixed response. This is a useful first gate, not a contextual risk assessment. It can miss indirect, ambiguous or evolving risk and can misread negation, quotation or hypothetical discussion. Do not market it as reliable crisis detection.
3. **Human handoff is not yet a verified care pathway.** Any future referral or escalation needs vetted providers, current emergency information, user consent, clear failure behavior, and professional/legal review. AURA must never imply that it monitors continuously or has contacted emergency services unless a real integration confirms that action.
4. **The cognitive endpoint trusts a client-supplied consent flag.** `server/cognitiveContext.ts` normalizes `raw.consentEnabled === true`, and `buildServerCognitiveContext` passes that value into the server context. `server/cognitiveRoutes.ts` then routes the request without checking a server-verifiable consent record or authenticated subject. This means the flag is a client assertion, not proof of consent. The client-side `ConsentLifecycleService` and local revocation safeguards are valuable for local behavior, but they do not establish server-side authorization or consent. Preserve local fail-closed behavior; do not treat a client boolean as permission for server processing. Implement purpose-specific, revocable, server-verifiable consent only alongside verified identity and user binding.

### P1 — Product correctness and personalization

1. **The remote mission endpoint remains intentionally generic.** `server/missionEngine.ts` excludes history and personal data from Gemini. The main App flow now bypasses remote generation for personalization and uses `refreshSessionMissions` locally; the remote endpoint should not be reintroduced into that path without a separate privacy review.
2. **Growth insights are neutralized server-side.** `server/growthEngine.ts` validates possible safety triggers, then clears goals, preferences, missions, check-ins and emotional trends before generating local insights. The result is privacy-preserving but cannot reflect the user's actual progress. The current App flow already generates local insights with consent checks; the remote endpoint should not be mistaken for personalized insight generation.
3. **The planning engine requires UX and lifecycle verification.** Inspect target-date defaults, vague-goal clarification, completion semantics, and plan status transitions against the UI. Existing code alone does not establish that the previously observed UI inconsistencies are fixed.
4. **Local mission refresh now has targeted regression coverage, but product-level behavior still needs device validation.** The helper preserves non-proposal mission states and replaces prior proposals. Verify that mission IDs, persistence, consent revocation during generation and the user-visible proposal lifecycle behave correctly on Android.

### P1 — Engineering and test reliability

1. `package.json` has no `test` script, although the Actions workflow runs tests directly with `npx tsx --test`.
2. `tsconfig.json` includes only `src`. The workflow's `npx tsc --noEmit` therefore does not type-check the server files unless a separate server tsconfig is added.
3. `npm run build` uses `tsc -b && vite build`; because the current tsconfig includes only `src`, server TypeScript coverage is not demonstrated by this command.
4. The README is stale: it describes a demo starter, references `npm run server` and port 8787, while the current package scripts expose `dev: tsx server.ts` and the server defaults to port 3000. Documentation should be reconciled after architecture and deployment are verified.
5. The repository has 60 `.test.ts` files and an Android Actions workflow. The latest workflow run on the reviewed branch head (`827d861651d4b092714ec467d45caf917f90d21b`) completed successfully, including TypeScript checks, unit/integration tests, Vite build, Android packaging, signing-integrity checks and Debug APK artifact upload. This verifies the configured pipeline, not production security or clinical safety.

### P2 — Product principles and future capability

1. Separate wellness exploration from clinical assessment. AURA should support people who are well, curious, stressed, or struggling without assigning labels or implying a diagnosis.
2. Make emotional interpretations tentative and explain uncertainty; allow the user to correct them.
3. Build user autonomy as a product outcome. Do not optimize for session length, compulsive return, streak pressure or emotional dependency.
4. Treat affective states and synaptic learning as computational models, not evidence of subjective feelings or consciousness.
5. Learning must remain bounded, consent-scoped, explainable, reversible and unable to modify its own safety rules or code.
6. Measure perceived usefulness, autonomy, safe access to human support, false-positive/false-negative rates and privacy outcomes—not just downloads or engagement.
7. Keep a genuinely useful free support path. Monetization must not exploit vulnerability or gate essential safety information.

## 4. Recommended implementation sequence

### Phase 1 — Stabilize the current experience
- **Completed on the isolated branch:** mission generation now uses local goals, permitted preferences, energy/mood context and mission history without sending those personal fields to Gemini.
- **Completed:** four regression tests cover refresh behavior, accepted-mission preservation, low-energy limits and local goal use without AI-memory consent.
- **Still required:** verify planning goal clarification, dates, progress and terminal statuses on-device.
- **Still required:** validate local mission persistence, revocation races and the user-visible proposal lifecycle on Android.

### Phase 2 — Privacy and backend foundation
- Define a threat model and API inventory.
- Add authentication and per-user authorization before any persistent cloud data.
- Design consent as a server-verifiable, revocable, purpose-specific grant; preserve fail-closed behavior until implemented.
- Add rate limiting, request validation, security headers, structured redacted logs, retention and deletion guarantees.
- Add a dedicated server TypeScript configuration and explicit test scripts.

### Phase 3 — Wellbeing experience
- Add an optional, non-diagnostic first-use orientation for wellbeing, self-understanding or simple stress relief.
- Use check-ins only when useful and voluntary; do not force questionnaires.
- Offer conversation without automatically prescribing tasks.
- Add user correction of emotional interpretations and low-pressure progress reflections.

### Phase 4 — Human Protection and clinical collaboration
- Co-design risk protocols with qualified clinicians.
- Validate safety behavior with synthetic scenarios and independent review before user pilots.
- Build verified referral and handoff integrations only with partners, consent, data minimization and tested operational workflows.
- Obtain legal/regulatory assessment before any medical-purpose claims or clinical deployment.

### Phase 5 — Validation and sustainable growth
- Conduct usability, accessibility, privacy and security testing.
- Run a professionally supervised pilot with predefined outcome and harm metrics.
- Establish transparent free/premium boundaries and sustainable institutional licensing options only after value is demonstrated.

## 5. Implementation status and next engineering task

### Phase 1 — Adaptive mission generation (implemented on the isolated branch)
- Added `src/missions/sessionGeneration.ts` to run the existing local adaptive engine with current goals, permitted preferences, energy/mood context and mission history.
- Updated `src/App.tsx` to generate personalized mission proposals locally; personal goals, preferences, emotional state and mission history are not sent to Gemini for mission generation.
- Existing proposal items are refreshed while accepted/other non-proposal mission states are preserved; the local engine receives history to reduce repeats.
- Added four regression tests in `src/missions/sessionGeneration.test.ts`.
- The remote safety-only check remains fail-closed for inputs classified as potentially critical; this patch does not replace or expand the crisis classifier.
- The patch is on `aura/evolution/phase-0-audit`, in draft PR #1. It is not merged; `main` remains unchanged.

### Next — Backend identity, authorization and consent architecture
1. Create a route inventory and threat model for all `/api/*` endpoints.
2. Select and implement a server-verifiable identity mechanism compatible with the intended hosting environment; verify tokens on the server and derive the user identity only from the verified token.
3. Add per-user authorization and data isolation before introducing cloud persistence or sending user-specific cognitive snapshots to services.
4. Replace client-asserted consent with purpose-specific server records tied to the verified user, including revocation and fail-closed behavior. Until then, do not rely on `consentEnabled` for server authorization.
5. Add bounded rate limits, security headers, strict request schemas, redacted logs and abuse monitoring. Do not add a cloud database or paid infrastructure merely to solve a problem that can remain local.
6. Add tests proving unauthenticated requests are rejected, user A cannot access user B's resources, consent cannot be forged by changing a request body, and revocation takes effect.

Do not change crisis handling, clinical claims, Android signing credentials or release continuity as part of this backend security patch.

## 6. Verification status

- Baseline `main` and implementation branch head were reviewed separately.
- Inspected `package.json`, `server.ts`, `server/cognitiveRoutes.ts`, `server/cognitiveContext.ts`, local consent lifecycle and memory storage.
- Confirmed the inspected Express route setup has no authentication middleware; deployment gateway protections remain unverified.
- Confirmed `consentEnabled` is accepted from the request body and propagated into the server cognitive context.
- Confirmed no direct Firebase Client/Admin SDK or authentication package is declared in the inspected `package.json`.
- Confirmed no rate-limiting or security-header middleware is registered in the inspected `server.ts`; no direct `express-rate-limit` or `helmet` dependency is declared.
- Latest CI run on implementation branch head `827d861651d4b092714ec467d45caf917f90d21b` passed all configured workflow steps and uploaded a Debug APK artifact. This is CI verification only; the APK has not been installed on a device and the app has not been deployed.
- The audit document was subsequently updated in a separate commit (`f1ad8b1f48348cc33859dd32e9ae9d244550a6`). Draft PR #1 remains open and unmerged; `main` has not been changed.
