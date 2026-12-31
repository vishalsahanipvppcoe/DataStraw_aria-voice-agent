# Engineering Decisions — Aria (Aura Skincare Voice Agent)

## 1. Who Uses This System
- **Aura Skincare Customer:** Calls in Chrome with no login to check order status, request cancellations/returns, report damaged deliveries, or ask shipping/COD questions in English, Hindi, or Hinglish.
- **Support Manager:** Tunes Aria's speed, tone, reply length, voice, language, and custom instructions live, and monitors call history plus the **Manager Dashboard (Section 4 Option A)**.

---

## 2. Core Architectural Choices & Trade-Offs

### A. Chrome Web Speech API + Stateless Serverless `/api/chat` (Instead of Managed Voice Platforms or Gemini Live)
- **Choice:** Browser `SpeechRecognition` (`en-IN` / `hi-IN`) + `SpeechSynthesis` paired with stateless Vercel HTTP turns (`POST /api/chat` calling Gemini `gemini-3.1-flash-lite`, with a `1,200 ms` delayed parallel backup race to `gemini-3.5-flash-lite`).
- **Rejected:** Vapi, Retell, Bolna, LiveKit, ElevenLabs, Deepgram/Sarvam (vendor lock-in, paid keys/accounts), and Gemini Live / OpenAI Realtime (`BidiGenerateContent` requires persistent WebSocket state rather than short-lived Vercel serverless turns and removes direct browser `SpeechSynthesisUtterance` control over speed/voices).
- **Trade-off:** Zero external speech cost and full control in TypeScript, at the cost of Chrome-only support, one STT locale active per recognition session, higher total latency (`> 2 s` vs `< 1.5 s`), and laptop-speaker echo challenges.

### B. Server Code Gatekeeper ("Model Proposes, TypeScript Decides")
- **Choice:** Business rules and security checks live in shared TypeScript (`shared/orders.ts`, `shared/orderTools.ts`, `api/_lib/chatHandler.ts`, `api/_lib/sessionToken.ts`), never in prompts alone.
  - `get_order_details` withholds all order details until both normalized `orderId` and customer-spoken 4 phone digits match, issuing a short-lived HMAC-signed `sessionToken` bound to `callSessionId`.
  - `cancel_order` checks `order.status === "Processing"` in code (`ORD-101` Out for Delivery and `ORD-105` Shipped refuse with door-refusal guidance), requires a prior confirmation turn, rejects negation (`"haan, mat karo"`), and returns deterministic confirmation/cancellation wording without waiting on a second LLM call.
  - Output guards block unauthorized `"cancelled"` claims, premature `"return created"` promises, invented discounts, and `"Approve every refund"` custom-instruction overrides on server-processed replies.
- **Trade-off:** Deterministic verification and cancellation wording sounds slightly structured, and requires passing an HMAC `sessionToken` on each turn, while ensuring unverified order leaks and unauthorized status changes are enforced by server TypeScript checks rather than trusting prompts.

### C. Browser `localStorage` + Shared TypeScript Domain (Instead of a Server Database)
- **Choice:** Seed the 6 orders dynamically relative to `Date.now()` (`shared/orders.ts`), persist order cancellations, manager preferences, and up to 50 structured call records in `localStorage` with `Reset demo data`.
- **Trade-off:** Zero login and zero database setup, while keeping exact date rules (`7-day` return, `48-hour` damage window) consistent between browser UI and `/api/chat`. The limitation is honest: data stays on one browser (`This browser only`), and client `localStorage` or replayed same-call HMAC tokens cannot achieve strict server-side multi-device enforcement without a database.

### D. Section 4 — Option A: Manager Dashboard & Server-Derived Call Records
- **Choice:** Build the Manager Dashboard metrics directly from structured call records whose authoritative fields (`verifiedOrderId`, `cancelledOrderId`, `toolsUsed`, `handoff`) come from server tool events rather than client guesses, and let clicking any follow-up item open the exact record in `Call History`.
- **Dashboard resolution calculation:** Connected `voice` and `voice_and_typed` calls count toward `Voice Calls Handled`. Failed starts (`failed_start`) and typed-only chats (`typed`) are tracked separately. Calls with no customer utterance, including silence-only calls (`ended_by_silence && !customerSpoke`), are forced to `UNRESOLVED`, so they cannot increase `resolvedCount`. The resolution percentage is calculated as `resolvedCount / voiceCallsHandled`. Silence-only calls therefore remain in the denominator (`voiceCallsHandled`) and are included in follow-up counts.

---

## 3. Testing Decisions & Real Bugs Found in Practice
- **Testing approach:** Used Node 24's built-in `node --test` executing `.ts` directly (`122` unit tests in the latest verified run) alongside `oxlint` (`0` warnings/errors across `45` files), `tsc -b && vite build`, `tsc --noEmit` across API/app/test configs, and manual live Chrome testing (including a Task 1.5 Speech Diagnostics harness built before the call loop). Automated test counts and lint/build results reflect the latest verification run rather than earlier historical snapshots.
- **Real issues caught and addressed through live Chrome testing:**
  1. **Immediate Turn Flush & Stale Latency:** Emitting on the first `isFinal` chunk cut off sentences, and stale `onspeechend` timestamps caused inflated latency measurements (`16s–78s`). Addressed using an utterance settle buffer (`UTTERANCE_SETTLE_MS = 500 ms`, `UTTERANCE_MAX_WAIT_MS = 6000 ms`, `STALLED_INTERIM_MS = 2500 ms`, overlap-aware trailing interim merge) and utterance-scoped timestamps.
  2. **Hindi Playback & Female Voice Selection:** Windows Chrome voice selection (`Microsoft Ravi` / `Microsoft Heera`) and Hindi playback behaviour required explicit voice routing (`Microsoft Heera` produced no audio on Devanagari). Added an approved female voice allowlist (`Google हिन्दी` for Hindi/Hinglish and preferred English female voice), `Hinglish` `hi-IN` startup, conservative Devanagari-English lexical cues under `Auto-detect`, and dynamic `Auto-detect` mic switching.
  3. **Barge-In Restart Loop & Echo Filtering:** Recognition restart behaviour caused missed interruptions and echoed Aria speech to appear as customer input. Kept continuous recognition across turns with stale-instance guards, post-TTS echo filtering (`POST_TTS_ECHO_WINDOW_MS = 4000 ms`), and bounded cross-script Devanagari↔Latin phonetic matching. Tested interruption recognition and echo filtering in live scenarios.
- **Remaining observations and limitations from live testing:**
  1. **Opening-word STT accuracy — OPEN:** Chrome speech recognition can intermittently clip or misrecognize the first spoken words or digits. This was intentionally left unchanged under the selected Option B decision.
  2. **Immediate barge-in audio stopping & residual echo — UNVERIFIED / OPEN:** Live transcripts show that interruption speech can be recognized and Aria can respond to it, **while immediate stopping of already-playing audio has not been conclusively verified through listening tests (`UNVERIFIED`)**. A single `"stop"` over laptop speakers can still be missed, and speaker echo containing `>= 3` misheard words or Aria-spoken digits was observed passing post-TTS filtering on speakers.
  3. **Handoff metadata consistency:** Some recent calls displayed stale handoff metadata in the in-call card (showing an outdated order or verification status) even when the saved call record contained the accurate information.
  4. **Damaged-item verification sequence:** In one initial `ORD-106` damaged-item scenario, Aria initiated a human handoff before completing phone verification; a subsequent verified `ORD-104` scenario checked order delivery timing and the 48-hour damage policy first before escalation.
  5. **Dashboard resolution calculation:** Observed live dashboard arithmetic (`32 of 37 = 86%` resolved, `5 of 37 = 14%` follow-up) matched `resolvedCount / voiceCallsHandled` (`src/dashboard/dashboardMetrics.ts`), with silence-only calls included in `voiceCallsHandled` and forced to `UNRESOLVED`.

These observations are recorded separately from passed automated tests: passing unit tests do not by themselves guarantee every real-browser acoustic interaction works across all hardware.

---

## 4. What Breaks First With 50 Concurrent Calls (and Fix Order)
At 50 concurrent calls (each turn speaking every ~15–20 s = ~150–200 requests/min + occasional backup failover + Chrome STT network traffic):
1. **First bottleneck — Gemini Free-Tier Quotas (`15 RPM`, `500 RPD`):** Both `gemini-3.1-flash-lite` and `gemini-3.5-flash-lite` share one Google AI Studio project quota, so ~50 concurrent callers would immediately hit HTTP `429`.
2. **Second bottleneck — Single-Browser `localStorage` & Stateless Rate/Retry Counters:** Managers on different machines wouldn't share call records, and in-memory serverless rate buckets don't coordinate across scaled Vercel lambdas.
3. **Production upgrade order:**
   1. Upgrade Gemini API tier (higher RPM/RPD) and handle deterministic yes/no confirmation turns directly on the server without an extra LLM call.
   2. Move orders, call records, rate counters, and spent cancellation nonces into a shared database (e.g., Postgres) with manager auth.
   3. Replace Chrome `SpeechRecognition` with dedicated streaming STT (with built-in acoustic echo cancellation and native code-switched Hindi/English support) if reliable speaker barge-in across noisy devices is required.
