# Engineering Decisions — Aria (Aura Skincare Voice Agent)

## 1. Who Uses Aria
- **Customers:** Call in Chrome with no login to check orders, cancel, ask about returns or damaged items, or clarify policies in English, Hindi, or Hinglish.
- **Support manager:** Adjusts speed, tone, length, voice, language, and custom instructions live, and checks call history plus the Manager Dashboard.

## 2. Three Choices Made (and What I Rejected)

1. **Browser speech (`SpeechRecognition` + `SpeechSynthesis`) instead of Vapi, Retell, or Gemini Live**
   I chose Chrome's built-in speech APIs paired with stateless Vercel serverless turns (`/api/chat` on `gemini-3.1-flash-lite` with a `1,200 ms` parallel backup race to `gemini-3.5-flash-lite`). Paid platforms and streaming WebSockets cost credits or remove direct speed and voice control. Trade-offs: Chrome-only, one STT locale at a time (`en-IN` vs `hi-IN`), latency above 2 seconds, and I had to write my own utterance buffering (`500 ms` settle + overlap merge) and echo filtering (`4,000 ms` post-TTS window + cross-script matching).

2. **AI suggests; application code enforces rules**
   Gemini interprets intent and proposes tool calls (`get_order_details`, `cancel_order`, `transfer_to_human`), while shared TypeScript enforces every rule on the server: `get_order_details` verifies order ID + last 4 phone digits and signs an HMAC `sessionToken`; `cancel_order` checks prior confirmation and `status === "Processing"`; damage handoffs ask once for verification before escalating; and reply guards block unverified cancellations, return promises, or invented discounts. Prompts alone cannot be trusted for cancellations or data privacy.

3. **`localStorage` + Section 4 Option A (Manager Dashboard) instead of a backend database**
   Orders (6 records seeded relative to `Date.now()`), voice settings, and up to 50 call records live in browser `localStorage`, while `/api/chat` carries signed state across turns. Option A summarizes `Voice Calls Handled` (excluding failed starts and typed-only chats), forces silence-only calls to `UNRESOLVED` so they stay in the denominator without inflating `Share Resolved`, and links follow-ups to Call History. Trade-off: calls stay in one browser and cannot be shared across managers.

## 3. One Mistake Caught in Practice
When I asked Aria *"डिस्काउंट कैसे मिलता है?"* during a live call, she wrongly called `transfer_to_human` with an unsupported-policy (`OUT_OF_POLICY`) card even though Section 5 covers discounts. I updated the policy prompt, added `isDiscountPolicyQuestion` and `containsInventedDiscountClaim` in `shared/orderTools.ts`, mapped Hindi/Hinglish discount words to `POLICY_INQUIRY` in call records, blocked `OUT_OF_POLICY` transfers on discount queries in `api/_lib/chatHandler.ts`, and added a regression test for that exact question in `tests/chat.test.ts`. Lesson: passing unit tests do not catch prompt behavior until tested in live conversations.

## 4. What Breaks First With 50 Simultaneous Calls
With 50 callers speaking about once every 15 seconds (~200 turns/min, plus backup calls), **the shared free-tier Gemini API quota (`15 RPM`, `500 RPD`) breaks first**—speech runs in each caller's own browser, while all callers share one `GEMINI_API_KEY`. In-memory per-instance rate limiting (`12 req / 60 s`) and single-browser `localStorage` also fail across scaled serverless instances. Planned production fix order (not implemented): (1) upgrade to a higher-quota Gemini plan, (2) handle deterministic replies (e.g. yes/no cancellation turns) without extra LLM calls, and (3) move orders, call records, and rate/token state to Postgres behind manager auth.
