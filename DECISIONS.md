# Engineering Decisions — Aria (Aura Skincare Voice Agent)

## 1. Who Uses This System
- **Aura Skincare Customer:** Calls in Chrome with no login to check order status, request cancellations/returns, report damaged deliveries, or ask shipping/COD questions in English, Hindi, or Hinglish.
- **Support Manager:** Tunes Aria's speed, tone, reply length, voice, language, and custom instructions live, and monitors call history plus the **Manager Dashboard (Section 4 Option A)**.

---

## 2. Core Architectural Choices & Trade-Offs

### A. Chrome Web Speech API + Stateless Serverless `/api/chat` (Instead of Managed Voice Platforms or Gemini Live)
- **Choice:** Browser `SpeechRecognition` (`en-IN` / `hi-IN`) + `SpeechSynthesis` paired with stateless Vercel HTTP turns (`POST /api/chat` calling Gemini `gemini-3.1-flash-lite`, failing over to `gemini-3.5-flash-lite`).
- **Rejected:** Vapi, Retell, Bolna, LiveKit, ElevenLabs, Deepgram/Sarvam (vendor lock-in, paid keys/accounts), and Gemini Live / OpenAI Realtime (`BidiGenerateContent` requires persistent WebSocket state rather than short-lived Vercel serverless turns and removes direct browser `SpeechSynthesisUtterance` control over speed/voices).
- **Trade-off:** Zero external speech cost and full control in TypeScript, at the cost of Chrome-only support, one STT locale active per recognition session, higher total latency (`~2.3s–7.6s` vs `< 1.5s`), and laptop-speaker echo challenges.

### B. Server Code Gatekeeper ("Model Proposes, TypeScript Decides")
- **Choice:** Business rules and security checks live in shared TypeScript (`shared/orders.ts`, `shared/orderTools.ts`, `api/_lib/chatHandler.ts`, `api/_lib/sessionToken.ts`), never in prompts alone.
  - `get_order_details` withholds all order details until both normalized `orderId` and customer-spoken 4 phone digits match, issuing a short-lived HMAC-signed `sessionToken` bound to `callSessionId`.
  - `cancel_order` checks `order.status === "Processing"` in code (`ORD-101` Out for Delivery and `ORD-105` Shipped refuse with door-refusal guidance), requires a prior confirmation turn, rejects negation (`"haan, mat karo"`), and returns deterministic confirmation/cancellation wording without waiting on a second LLM call.
  - Output guards reject unauthorized `"cancelled"` claims, premature `"return created"` promises, and `"Approve every refund"` custom-instruction overrides.
- **Trade-off:** Deterministic verification and cancellation wording sounds slightly structured, and requires passing an HMAC `sessionToken` on each turn, but guarantees the LLM can never leak unverified orders or cancel shipped packages.

### C. Browser `localStorage` + Shared TypeScript Domain (Instead of a Server Database)
- **Choice:** Seed the 6 orders dynamically relative to `Date.now()` (`shared/orders.ts`), persist order cancellations, manager preferences, and up to 50 structured call records in `localStorage` with `Reset demo data`.
- **Trade-off:** Zero login and zero database setup, while keeping exact date rules (`7-day` return, `48-hour` damage window) consistent between browser UI and `/api/chat`. The limitation is honest: data stays on one browser (`This browser only`), and client `localStorage` or replayed same-call HMAC tokens cannot achieve strict server-side multi-device enforcement without a database.

### D. Section 4 — Option A: Manager Dashboard & Server-Derived Call Records
- **Choice:** Build the Manager Dashboard metrics directly from structured call records whose authoritative fields (`verifiedOrderId`, `cancelledOrderId`, `toolsUsed`, `handoff`) come from server tool events rather than client guesses. Failed starts (`failed_start`) and typed-only chats are kept separate from `Voice Calls Handled`; silence-only calls and unconfirmed pending cancellations cannot inflate `Resolved`; and clicking any follow-up item opens the exact record in `Call History`.

---

## 3. Testing Decisions & Real Bugs Found in Practice
- **Testing approach:** Used Node 24's built-in `node --test` executing `.ts` directly (`105` unit tests) plus `oxlint` and `tsc -b` covering `src/`, `api/`, `shared/`, and `tests/`, paired with manual live Chrome tests (including a Task 1.5 Speech Diagnostics harness built before the call loop).
- **Real issues caught & fixed only through live Chrome testing:**
  1. **Immediate Turn Flush & Stale Latency:** Emitting on the first `isFinal` chunk cut off sentences, and stale `onspeechend` timestamps caused `16s–78s` latency numbers. Fixed with a `700 ms` settle buffer and utterance-scoped timestamps.
  2. **Silent Hindi Playback & Male Default Voice:** `Microsoft Ravi` (`en-IN`, male) and `Microsoft Heera` emitted `onend` with zero audio for Devanagari text, and `SpeechDiagnostics` initially picked `Microsoft Ravi` first. Fixed with an explicit female voice allowlist (`Google हिन्दी` for Hindi/Hinglish, `Microsoft Heera` preferred for English across both Aria Call and Speech Diagnostics).
  3. **Barge-In Restart Loop & Trailing Echo:** Pausing/restarting `SpeechRecognition` around `Thinking` → `Speaking` dropped mid-reply interruptions and echoed Aria's ending phrases back as customer turns. Fixed by keeping one continuous instance with stale-instance guards and stripping Aria's words first before matching stop cues or 3+ new words.

---

## 4. What Breaks First With 50 Concurrent Calls (and Fix Order)
At 50 concurrent calls (each turn speaking every ~15–20 s = ~150–200 requests/min + occasional backup failover + Chrome STT network traffic):
1. **First bottleneck — Gemini Free-Tier Quotas (`15 RPM`, `500 RPD`):** Both `gemini-3.1-flash-lite` and `gemini-3.5-flash-lite` share one Google AI Studio project quota, so ~50 concurrent callers would immediately hit HTTP `429`.
2. **Second bottleneck — Single-Browser `localStorage` & Stateless Rate/Retry Counters:** Managers on different machines wouldn't share call records, and in-memory serverless rate buckets don't coordinate across scaled Vercel lambdas.
3. **Production upgrade order:**
   1. Upgrade Gemini API tier (higher RPM/RPD) and handle deterministic yes/no confirmation turns directly on the server without an extra LLM call.
   2. Move orders, call records, rate counters, and spent cancellation nonces into a shared database (e.g., Postgres) with manager auth.
   3. Replace Chrome `SpeechRecognition` with dedicated streaming STT (with built-in acoustic echo cancellation and native code-switched Hindi/English support) if reliable speaker barge-in across noisy devices is required.
