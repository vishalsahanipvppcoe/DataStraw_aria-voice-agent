# Aria — Aura Skincare AI Voice Agent

**Live App:** [https://data-straw-aria-voice-agent.vercel.app/](https://data-straw-aria-voice-agent.vercel.app/)  
**Repository:** [https://github.com/vishalsahanipvppcoe/DataStraw_aria-voice-agent](https://github.com/vishalsahanipvppcoe/DataStraw_aria-voice-agent)

Aria is a browser-based customer support voice agent built for **Aura Skincare**. A single Aria instance handles any caller without customer login, answers product and policy questions in English, Hindi, or Hinglish, verifies customers before accessing or cancelling orders, prepares human handoffs, and gives Aura's support manager a live Voice Control Panel, Call History viewer, and Manager Dashboard.

---

## Features

- **Real-Time Voice Conversation (`Aria Call`):** Continuous hands-free voice loop with `Listening`, `Thinking`, `Speaking`, and `Resuming mic` status, overlap-aware utterance settle buffering (`500 ms` `UTTERANCE_SETTLE_MS`, `6,000 ms` cap, `2,500 ms` stalled-interim fallback), per-reply latency readout, silence check-in (`10 s`) + polite auto-hangup (`10 s`), continuous barge-in with post-TTS speaker-echo filtering (`4,000 ms` `POST_TTS_ECHO_WINDOW_MS`), plus an integrated **Voice + Text** message box.
- **Voice Control Panel (Manager Controls):**
  - Live **Speed** (`0.7x`–`1.3x` in `0.1x` steps, default `1.1x`), **Tone** (`Friendly`, `Formal`, `Empathetic`), and **Reply length** (`Short`, `Detailed`) applied from the very next reply.
  - **Female-only voices** with mic-safe voice previews and automatic routing (`Google हिन्दी` for Hindi/Hinglish; `Microsoft Heera` / approved female English voice for English).
  - **Language mode** (`Auto-detect` starting in `en-IN` and switching dynamically on detected Hindi/Hinglish replies, `English` in `en-IN`, and `Hindi`/`Hinglish` starting in `hi-IN` with conservative Devanagari-English lexical cues under `Auto-detect`) plus a mid-call **Mic (`EN / Hinglish (en-IN)` ↔ `Hindi (hi-IN)`)** toggle.
  - **Custom instructions** (capped at 300 chars; lower priority than official brand policies and server tool checks).
  - Automatic persistence in `localStorage` with **Reset to defaults**.
- **Brand Policy Guardrails & Tool Calling (`get_order_details`, `cancel_order`, `transfer_to_human`):**
  - Enforces Aura Skincare policies in shared TypeScript code: ₹499 free-shipping threshold (₹50 below, 3–5 business days), ₹2,500 COD cap, exact 7-day unopened return rule, exact 48-hour damaged-item photo & replacement escalation rule, `Processing`-only cancellation with explicit next-turn confirmation, no active discount unless explicitly configured in custom instructions, medical-advice refusal, and off-topic/unknown-question handling.
  - Supports spoken English and Hindi digit parsing (e.g. `"one zero three"`, `"double one seven seven"`, Devanagari digits) and retains remembered unverified order context across turns without treating it as verified.
- **Call Records & History (`Call History`):** Saves up to 50 structured JSON call records and timestamped transcripts in `localStorage` (surviving page refresh, tab switches, and `pagehide`), deriving `customer_verified`, `order_id`, `tools_used`, `handed_off_to_human`, and `resolution_status` from server events.
- **Section 4 — Option A: Manager Dashboard (`Manager Dashboard`):** Connected `voice` and `voice_and_typed` calls count toward `Voice Calls Handled` (excluding failed starts and typed-only chats, which are tracked separately). Calls with no customer utterance (including silence-only calls) remain in the `Voice Calls Handled` denominator and follow-up queue, but are forced to `UNRESOLVED` so they cannot inflate `Share Resolved` (`resolvedCount / voiceCallsHandled`). Clicking any item in `Calls Needing Follow-Up` opens that exact record in `Call History`.
- **Testing Helpers:** Interactive `Demo Orders (6)` panel with phone digits, `Reset demo data` button, and a standalone **Speech Diagnostics** tab for Chrome mic/voice inspection.

---

## Why Option A (Manager Dashboard) Was Chosen

Aura's support manager already sets how Aria speaks in the Voice Control Panel and reviews individual calls in Call History. Adding the **Manager Dashboard** turns those saved server-derived call records directly into actionable oversight—resolution rate, top customer contact reasons, separated failed starts/typed chats, and a clickable follow-up queue—without adding extra services, logins, or customer data outside the existing browser session.

---

## Architecture & Technology Stack

```mermaid
flowchart LR
  Mic["Customer Mic / Chrome SpeechRecognition"] --> Loop["VoiceConversationController & RecognitionSupervisor"]
  UI["React UI (CallPanel + ControlPanel)"] --> Loop
  Loop -->|"POST /api/chat + HMAC sessionToken"| API["Vercel Serverless (/api/chat)"]
  API -->|"Tools + Policy System Prompt"| Gemini["Gemini API (3.1 Flash-Lite -> 3.5 Flash-Lite)"]
  API -->|"HMAC Verify & Server Order Rules"| Shared["shared/ TypeScript Domain (orders, tools, spokenNumbers, replies)"]
  API -->|"Verified Reply + Events + Token"| Loop
  Loop -->|"SpeechSynthesis (Female Allowlist)"| Speaker["Customer Speaker"]
  UI <--> Store[("Browser localStorage: Orders, Settings, 50 Call Records")]
  Store --> Dash["Call History & Manager Dashboard"]
```

| Layer | Choice | Role |
|---|---|---|
| **Frontend** | React 19, TypeScript, Vite | Voice call loop, Control Panel, Demo Orders, Call History, Manager Dashboard |
| **Backend** | Vercel Serverless Functions (`api/chat.ts`, `api/status.ts`, `api/orders-health.ts`) | Keeps `GEMINI_API_KEY` server-side, signs per-call HMAC session tokens, executes order/policy rules |
| **AI Models** | Primary: `gemini-3.1-flash-lite`<br>Backup: `gemini-3.5-flash-lite` | Low-latency tool calling (`thinkingLevel: "MINIMAL"`) with delayed parallel backup race (`1,200 ms` `BACKUP_HEDGE_DELAY_MS`) and failover (`3s` primary, `5s` backup, `8.5s` server budget) |
| **Speech** | Chrome Web Speech API (`SpeechRecognition`, `SpeechSynthesis`) | Free zero-key browser STT (`en-IN` / `hi-IN`) and rate/voice-controlled female TTS |
| **Storage** | Browser `localStorage` | Persists demo order cancellations, voice settings, and up to 50 call records per browser |
| **Quality** | Node 24 `node --test`, `oxlint`, `tsc -b` | Native TypeScript unit tests, zero-warning lint, full client + API + test type-check |

---

## Local Setup & Environment Configuration

### Prerequisites
- **Node.js** `22.18.0` or newer (developed on `v24.22.0` with native TypeScript execution for tests)
- **Google Chrome** (required for `SpeechRecognition` and `SpeechSynthesis`)
- A **Gemini API key** from Google AI Studio (`GEMINI_API_KEY`)

### Setup Steps
1. Clone the repository and install dependencies:
   ```bash
   git clone https://github.com/vishalsahanipvppcoe/DataStraw_aria-voice-agent.git
   cd DataStraw_aria-voice-agent
   npm install
   ```
2. Create `.env` from `.env.example` and set only your Gemini key:
   ```env
   GEMINI_API_KEY=your_gemini_api_key_here
   ```
3. Start the full app **with Vercel serverless `/api/*` routes**:
   ```bash
   npx vercel dev
   ```
   > **Important:** Plain `npm run dev` starts only the Vite frontend and returns HTML for `/api/status` and `/api/chat`. Use `npx vercel dev` locally so serverless API functions run.
4. Open the local URL printed by Vercel in **Google Chrome**, allow microphone access, and click **Start Call**.

---

## API & Application Workflow

- **`GET /api/status` ([api/status.ts](api/status.ts)):** Verifies `GEMINI_API_KEY` is configured (`x-goog-api-key` header, never returned in JSON or URLs) and checks `v1beta/models` availability for both `gemini-3.1-flash-lite` and `gemini-3.5-flash-lite`.
- **`GET /api/orders-health` ([api/orders-health.ts](api/orders-health.ts)):** Confirms the shared TypeScript order catalog (`shared/orders.ts`) loads cleanly on Vercel with 6 seeded orders and exposes zero PII.
- **`POST /api/chat` ([api/chat.ts](api/chat.ts), [api/_lib/chatHandler.ts](api/_lib/chatHandler.ts)):**
  1. Validates payload limits (`MAX_MESSAGE_CHARS = 1000`, `MAX_HISTORY_TURNS = 10`, `MAX_REQUEST_BYTES = 24000`) and applies a best-effort per-session rate guard (`12 req / 60s`).
  2. Verifies the HMAC-signed `sessionToken` (derived via HKDF/HMAC separately from `GEMINI_API_KEY`, bound to `callSessionId`, 15-minute TTL).
  3. Runs Gemini with function declarations (`get_order_details`, `cancel_order`, `transfer_to_human`), forwarding `thoughtSignature` verbatim.
  4. Enforces all verification, `Processing`-only cancellation + next-turn confirmation, date/price policies, and anti-hallucination output guards in shared TypeScript before returning updated `sessionToken` and server event metadata.
- **Per-call usage caps ([src/call/voiceLoop.ts](src/call/voiceLoop.ts)):** Caps each voice session at `MAX_CALL_TURNS = 20` customer turns and `MAX_CALL_DURATION_MS = 10 min` with a localized polite closing message before auto-ending.

---

## Testing Instructions & Observed Results

Run automated verification locally:
```bash
npm test       # Runs Node built-in test runner across tests/*.test.ts
npm run lint   # Runs Oxlint across the repository
npm run build  # Type-checks app, api/, shared/, tests/ and bundles Vite dist/
```

*(On Windows PowerShell with script execution restrictions, run `npm.cmd test`, `npm.cmd run lint`, `npm.cmd run build`.)*

### Latest Verified Automated Checks
- **`npm test`:** **122/122 passed** (0 failed, 0 skipped) covering order seeding/date boundaries, spoken EN/HI digit normalization, Gemini failover/parallel hedge/timeouts/rate limits, HMAC session tokens, cancellation confirmation & negation rules, discount & return guardrails, handoffs, voice selection, overlap-aware utterance buffering, silence/limit timers, cross-script barge-in filtering, call record serialization, and Manager Dashboard metrics.
- **`npm run lint`:** **0 warnings, 0 errors** (`oxlint`, 45 files).
- **`npm run build`:** **`tsc -b && vite build` passed** cleanly (alongside `tsc --noEmit` across `tsconfig.api.json`, `tsconfig.app.json`, and `tsconfig.tests.json`).

### Deployment (Vercel)
Deploy by importing the repository in Vercel with root settings (`vercel.json`: `npm run build`, output `dist`) and adding **`GEMINI_API_KEY`** under Project Settings → Environment Variables. Production health checks (`/api/status`, `/api/orders-health`) and the live bundle are verified against the deployed build on `https://data-straw-aria-voice-agent.vercel.app/`.

---

## AI Notes Summary

Key debugging lessons learned during Chrome testing:
- Separated assignment PDF constraints (*no customer login, one shared Aria*) from project design choices (*no database / `localStorage`*, recorded in [docs/STACK.md](docs/STACK.md)).
- Caught and resolved Chrome Web Speech quirks across live Chrome tests: `Microsoft Heera`/`Ravi` emitting silent `onend` for Devanagari Hindi, immediate first-chunk submission + stale `onspeechend` timestamps inflating latency (`16s–78s`), dropped error turns missing from transcripts, and pausing recognition during `Thinking` breaking mid-reply interruption.
- Defaulted **Speech Diagnostics** to `Microsoft Heera (en-IN)` (`fix: default to a female voice in diagnostics`) after observing `Microsoft Ravi` was picked first in Windows Chrome's voice list.

---

## Known Limitations (Honest Disclosure)

1. **Chrome-Only Web Speech Dependency & Opening-Word STT Accuracy (`OPEN`):** Runs only in Google Chrome/Chromium with internet access (Chrome speech servers). Chrome STT can intermittently clip or misrecognize opening spoken words and digits (e.g., `"499"` → `"99"`, `"one zero one"` → `"one zero"`). Per the selected Option B scope, this browser STT limitation is left unchanged and documented honestly.
2. **`Auto-detect` Recognition vs Spoken Hindi:** Chrome `SpeechRecognition` listens in one locale at a time (`en-IN` vs `hi-IN`). `Auto-detect` starts in `en-IN` and switches to `hi-IN` after detected Hindi/Hinglish replies (`Hindi` and `Hinglish` modes start in `hi-IN`), while pure `en-IN` still struggles on initial spoken Devanagari Hindi until switched or toggled mid-call via **Mic (`EN / Hinglish` ↔ `Hindi`)**.
3. **Barge-in & Speaker Echo (`PARTIAL` — Immediate Audio Stop `UNVERIFIED`):** Live interruption tests confirmed Chrome recognizes spoken interruption phrases (both multi-word prompts like `"Wait, what is the shipping charge?"` and `"wait tell me only the tracking number"`, and Hinglish stop phrases) and Aria responds to the new request. However, **immediate cancellation of already-playing audio was not conclusively confirmed by listening check and remains `UNVERIFIED`**, a single short `"Stop"` over laptop speakers can be missed during active TTS playback, and high-overlap speaker echo containing multiple misheard words or Aria-spoken digits has been observed passing `bargeInFilter.ts` in live speaker calls.
4. **End-to-End Latency (`> 2 s`):** Live end-to-end voice replies measured in Chrome range above the `< 1.5 s–2 s` ideal target (including the intentional `500 ms` `UTTERANCE_SETTLE_MS` buffer + Vercel serverless + Gemini Flash-Lite inference + TTS startup).
5. **Single Hindi Female Voice on Windows Chrome:** Windows Chrome provides one approved Hindi female voice (`Google हिन्दी` remote), and local `en-IN` voices cannot speak Devanagari aloud.
6. **Single-Browser Storage & Stateless Limits:** Demo orders, manager settings, and up to 50 call records live in `localStorage` on one browser only (not synced across devices). Without a backend database, the `12 req / 60s` rate limiter and `MAX_FAILED_VERIFICATION_ATTEMPTS = 3` HMAC token state are best-effort per warm function instance / unexpired call token.
7. **Gemini Free-Tier Quotas:** Both `gemini-3.1-flash-lite` and `gemini-3.5-flash-lite` share Google AI Studio free-tier limits (`15 RPM / 250k TPM / 500 RPD`). Busy periods or exhaustion trigger HTTP `429` with a graceful prompt to repeat.
8. **Observed Live Edge Cases & Walkthrough Scope:** Automated verification covers `122/122` unit tests, and live Chrome sessions verified English/Hindi/Hinglish conversations, live `0.7x` → `1.3x` mid-call speed changes, silence check-in & auto-hangup, `ORD-101`–`ORD-106`, shipping ₹450/₹499, persistent Call History, and Manager Dashboard KPIs & navigation (`CALL-0034` persisted across `Ctrl + R`). Recorded observations still open in UI/conversation state: (a) in an initial `ORD-106` damaged-item test, Aria began human handoff before completing phone verification (a subsequent `ORD-104` test verified the order and 48-hour policy first), and the in-call `handoffCard` could retain stale order/verification display metadata on some turns even when the saved call record was accurate; (b) long `"call_summary"` lines can overflow/clip horizontally inside the `Structured Record JSON` card.
