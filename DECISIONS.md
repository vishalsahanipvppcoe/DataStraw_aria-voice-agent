# Engineering Decisions — Aria (Aura Skincare Voice Agent)

## 1. Who Uses Aria

- **Aura Skincare customers:** Anyone calling in Chrome can ask about order status, cancellations, returns, damaged items, or store policies in English, Hindi, or Hinglish. There is no customer login—Aria handles every caller the same way and verifies them during the call when needed.
- **Aura's support manager:** Changes how Aria sounds live during a call (speed, tone, reply length, voice, language, and custom instructions) and checks past calls plus the Manager Dashboard.

---

## 2. Three Main Decisions

### Decision 1: Browser speech instead of a paid voice platform
I chose Chrome's built-in `SpeechRecognition` and `SpeechSynthesis` APIs paired with stateless Vercel serverless turns (`POST /api/chat` calling `gemini-3.1-flash-lite`, with a `1,200 ms` delayed parallel backup race to `gemini-3.5-flash-lite`). I rejected paid platforms like Vapi, Retell, Bolna, and ElevenLabs, as well as WebSocket streaming stacks like Gemini Live, because browser speech avoids paid voice credits and gives me direct control over voice speed, female voice filtering, and how speech chunks are buffered.

The trade-offs are clear: it only works properly in Google Chrome, Chrome listens in one recognition locale at a time (`en-IN` or `hi-IN`), end-to-end latency runs above 2 seconds, and I had to handle speaker echo and barge-in detection myself in code instead of relying on platform audio pipelines.

### Decision 2: AI suggests; application code enforces business rules
Gemini understands the customer's question and proposes tool calls (`get_order_details`, `cancel_order`, `transfer_to_human`), while application code in `shared/orders.ts`, `shared/orderTools.ts`, `api/_lib/chatHandler.ts`, and `api/_lib/sessionToken.ts` checks every sensitive rule:
- `get_order_details` verifies both the order ID and the last 4 phone digits before returning order data, then stores the verified order ID in an HMAC-signed `sessionToken` tied to `callSessionId`.
- `cancel_order` checks that the order is verified, waits for an explicit yes on a follow-up turn after asking for confirmation, and refuses anything whose status is not `Processing` (`Shipped` and `Out for Delivery` orders explain door refusal instead).
- Server output checks block unauthorized cancellation or return claims, invented discounts, and custom-instruction overrides like `"Approve every refund"`.

The reason is straightforward: important business and security rules should not depend on an AI prompt alone.

### Decision 3: `localStorage` instead of a database
Orders (seeded dynamically relative to `Date.now()` in `shared/orders.ts`), manager settings, and up to 50 call records live in browser `localStorage`, with a `Reset demo data` button to restore the initial 6 orders. This keeps the app simple to run as a single-manager demo without spinning up a backend database or user accounts.

I also built Section 4 **Option A (Manager Dashboard)** from those saved records, using server tool events for verified order IDs, cancellations, tools used, and handoffs. `Voice Calls Handled` counts connected voice and `voice_and_typed` calls (excluding `failed_start` attempts and `typed`-only chats), while calls with no customer utterance—including silence-only calls—remain in the `Voice Calls Handled` denominator and follow-up queue but are forced to `UNRESOLVED`, so `Share Resolved` (`resolvedCount / voiceCallsHandled`) cannot be inflated by silent calls.

The limitation is that all data stays in one browser on one computer, so different managers do not share a live database.

---

## 3. One AI Mistake I Actually Encountered

During live testing, I asked:

> "डिस्काउंट कैसे मिलता है?"

Even though Section 5 covers discounts (*Aria only mentions a discount if the manager added one in Custom instructions; otherwise there is no active offer*), Aria transferred the customer to a human agent with an `OUT_OF_POLICY` (unsupported policy) handoff card instead of answering directly.

The problem came from two gaps: the prompt phrasing made the model treat discount questions without an active offer as something outside policy, and the server did not intercept discount inquiries before `transfer_to_human` ran or classify Hinglish/Hindi discount keywords cleanly in call records (`POLICY_INQUIRY`).

To fix it, I updated Rule 6 in `api/_lib/chatHandler.ts`, added `isDiscountPolicyQuestion` and `containsInventedDiscountClaim` in `shared/orderTools.ts`, mapped Hinglish/Devanagari discount terms to `POLICY_INQUIRY` in `src/records/callRecordBuilder.ts`, blocked unnecessary `OUT_OF_POLICY` transfers on discount questions in `chatHandler.ts` with localized no-offer replies (`getNoActiveDiscountText`), and added a regression test in `tests/chat.test.ts` specifically testing `"डिस्काउंट कैसे मिलता है?"`.

That bug taught me that passing unit tests does not replace testing real conversations in Chrome—models find gaps in instructions until you actually talk to them.

### What else live Chrome testing caught vs what is still open
- **Fixed through Chrome testing:** Early `isFinal` flushes and stalled interims were resolved using a `500 ms` settle buffer (`UTTERANCE_SETTLE_MS = 500`, `STALLED_INTERIM_MS = 2500`, `UTTERANCE_MAX_WAIT_MS = 6000`) plus overlap-aware merging; `Microsoft Heera` producing silent audio on Devanagari was solved with `Google हिन्दी` routing and `Hinglish` `hi-IN` mic startup; continuous recognition across `Thinking` → `Speaking` fixed interrupted turn drops and added `4,000 ms` (`POST_TTS_ECHO_WINDOW_MS`) post-speech echo filtering plus cross-script Devanagari/Latin phonetic matching.
- **Still open / limited in practice:**
  - **Opening-word and digit STT errors (`OPEN`):** Chrome STT still occasionally clips opening words or mishears digits (`"499"` → `"99"`). Left as a known browser STT limit rather than rewriting mic logic.
  - **Immediate barge-in audio stop & residual speaker echo (`UNVERIFIED` / `OPEN`):** Live transcripts confirmed Chrome hears interruptions and Aria answers them, but I have not conclusively verified through listening tests that already-playing audio cuts off instantly (`UNVERIFIED`). A lone `"Stop"` over laptop speakers can be missed, and echo containing 3+ misheard words or Aria-spoken digits can slip through over speakers.
  - **Handoff order & card metadata observations:** In an initial `ORD-106` damaged-item call, Aria started a human handoff before phone verification finished (a later `ORD-104` test verified the order and 48-hour rule first). I also noticed the in-call handoff card UI can keep stale metadata on some calls even when the saved call record JSON is accurate.

---

## 4. What Breaks First With 50 Simultaneous Calls

With 50 callers talking at the same time (roughly 1 utterance every 15 seconds = ~200 turns/minute, plus backup calls when the `1,200 ms` hedge or failover runs):

1. **Shared Gemini API quota breaks first:** Browser speech runs locally on each caller's machine, so Chrome STT/TTS is not the shared bottleneck. All 50 callers share one `GEMINI_API_KEY` on a single project quota (`15 RPM`, `500 RPD` on the free tier), so callers would start hitting HTTP `429` rate limits almost right away.
2. **In-memory serverless counters and browser storage:** The current per-session rate limiter (`12 req / 60 s`) lives in serverless memory, which does not sync across scaled function instances, and `localStorage` keeps records only in one browser.

### Planned upgrade order (not built yet)
1. Move to a Gemini API tier with high enough RPM/RPD limits for peak load.
2. Handle simple deterministic turns (such as `"yes"`/`"no"` cancellation confirmations or basic verified follow-ups) directly on the server without extra model calls.
3. Move orders, call records, spent cancellation nonces, and rate limits to a shared database (such as Postgres) behind proper manager authentication.
