# Aria — Aura Skincare AI Voice Agent

**Live App:** [https://data-straw-aria-voice-agent.vercel.app/](https://data-straw-aria-voice-agent.vercel.app/)  
**Repository:** [https://github.com/vishalsahanipvppcoe/DataStraw_aria-voice-agent](https://github.com/vishalsahanipvppcoe/DataStraw_aria-voice-agent)

Aria is a browser-based customer support voice agent for **Aura Skincare**. One shared Aria agent handles any caller without a login screen, answers questions in English, Hindi, or Hinglish, verifies order details before sharing data or cancelling orders, escalates damaged-item cases, and gives Aura's support manager live voice controls, call history, and a manager dashboard.

---

## Implemented Features

- **Hands-free voice calls (`Aria Call`):** Continuous Chrome `SpeechRecognition` and `SpeechSynthesis` loop with clear `Listening`, `Thinking`, `Speaking`, and `Resuming mic` states, a `500 ms` settle buffer with overlap-aware trailing-interim merging, `10 s` silence check-in followed by `10 s` polite hangup, response latency readout, barge-in handling, and a **Voice + Text** message box sharing the same conversation.
- **Voice Control Panel (Manager Controls):**
  - **Speed** (`0.7x`–`1.3x` in `0.1x` steps, default `1.1x`), **Tone** (`Friendly`, `Formal`, `Empathetic`), and **Reply length** (`Short`, `Detailed`) update live from Aria's next reply.
  - **Approved female voices** with mic-safe **Preview** buttons (`Google हिन्दी` for Hindi/Hinglish; `Microsoft Heera` or an approved English female voice for English).
  - **Language** (`Auto-detect`, `English`, `Hindi`, `Hinglish` — `Applies from next call` for initial mic locale) plus a mid-call **Mic (`EN / Hinglish (en-IN)` ↔ `Hindi (hi-IN)`)** toggle.
  - **Custom instructions** (up to 300 characters; always lower priority than Aura Skincare policies).
  - Persists automatically in `localStorage` with **Reset to defaults**.
- **Brand Rules & Tool Calling (`get_order_details`, `cancel_order`, `transfer_to_human`):** Enforces shipping, COD, return, damage, cancellation, discount, medical, and off-topic rules in shared TypeScript, with English and Hindi spoken-number parsing.
- **Call Records & History (`Call History`):** Stores up to 50 structured JSON records and timestamped transcripts in `localStorage` across page reloads (`Ctrl + R`), deriving verified order IDs, cancellations, tools used, and handoffs from server events.
- **Manager Dashboard (`Manager Dashboard` — Section 4 Option A):** Summarizes `Voice Calls Handled`, `Share Resolved`, `Top Call Reasons`, separated `Failed starts` and `Typed chats`, and clickable `Calls Needing Follow-Up` items that open the exact call in `Call History`.
- **Testing Helpers:** `Demo Orders (6)` card with sample phone digits and `Reset demo data`, plus a standalone `Speech Diagnostics` tab.

---

## Why I Picked Option A (Manager Dashboard)

Aura's support manager already controls how Aria speaks in the Voice Control Panel and opens individual calls in Call History. Adding the **Manager Dashboard** turns those saved server-verified call records into one overview screen—resolution rate, top reasons people call, separate failed/typed counts, and clickable follow-up items—without needing a database or extra logins.

---

## Technology Stack & Request Flow

```mermaid
flowchart LR
  Mic["Chrome SpeechRecognition (en-IN / hi-IN)"] --> Loop["VoiceConversationController & RecognitionSupervisor"]
  UI["React UI (CallPanel + ControlPanel)"] --> Loop
  Loop -->|"POST /api/chat + HMAC sessionToken"| API["Vercel Serverless (/api/chat)"]
  API -->|"Tools + Section 5 Prompt"| Gemini["Gemini (3.1 Flash-Lite + 1.2s backup race to 3.5 Flash-Lite)"]
  API -->|"Verify & Enforce Rules"| Shared["shared/ TypeScript (orders, orderTools, spokenNumbers, localizedReplies)"]
  API -->|"Reply + Server Events + Token"| Loop
  Loop -->|"SpeechSynthesis (Female Allowlist)"| Speaker["Customer Speaker"]
  UI <--> Store[("Browser localStorage: Orders, Settings, 50 Call Records")]
  Store --> Dash["Call History & Manager Dashboard"]
```

- **Frontend:** React 19, TypeScript, Vite (`npm run build` runs `tsc -b && vite build`).
- **Backend:** Vercel Serverless Functions (`api/chat.ts`, `api/status.ts`, `api/orders-health.ts`) using `GEMINI_API_KEY` strictly on the server.
- **AI Models:** Primary `gemini-3.1-flash-lite` with a `1,200 ms` delayed parallel backup race (`BACKUP_HEDGE_DELAY_MS`) and failover to `gemini-3.5-flash-lite` inside an `8.5 s` server budget.
- **Speech & Browser Storage:** Chrome Web Speech API + `localStorage`.
- **Testing & Lint:** Node `node --test` (runs TypeScript test files natively on Node >= `22.18.0`), `oxlint`, and `tsc --noEmit`.

---

## Voice, Language & Verification Details

### Voice & Language Routing
- **Mic startup locale:** `English` and `Auto-detect` start recognition in `en-IN`; `Hindi` and `Hinglish` start in `hi-IN`.
- **Mid-call switching:** In `Auto-detect`, once Aria detects a Hindi or Hinglish turn (including conservative Devanagari-English lexical cues when Chrome transcribes Hinglish in Devanagari), the mic switches to `hi-IN` automatically when returning to `Listening`. Callers can also flip `en-IN` ↔ `hi-IN` anytime using the **Mic** toggle.
- **Explicit Hinglish mode:** Always replies in Hinglish even when Chrome `hi-IN` transcribes words in Devanagari script.
- **Utterance buffering (`src/call/voiceLoop.ts`):** Normal completed utterances flush after `500 ms` (`UTTERANCE_SETTLE_MS`), while active trailing interim speech holds briefly inside bounded limits (`6,000 ms` `UTTERANCE_MAX_WAIT_MS`, `2,500 ms` `STALLED_INTERIM_MS`) and merges boundary overlaps instead of splitting sentences mid-phrase.

### Order Verification, Cancellation Safety & Business Rules
All policies live in `shared/orders.ts`, `shared/orderTools.ts`, and `api/_lib/chatHandler.ts`:
- **Verify first (`get_order_details`):** No customer or order details are returned until `orderId` and the last 4 phone digits match (supporting spoken digits like `"one zero three"`, `"double one seven seven"`, and Hindi number words). Verified orders are stored in an HMAC-signed `sessionToken` tied to `callSessionId`. Remembering an unverified order ID across turns never treats it as verified.
- **Safe cancellation (`cancel_order`):** Only `Processing` orders (`ORD-103`) can be cancelled, and only after Aria repeats the order and gets an explicit affirmative reply on the next turn (`"haan, mat karo"` cancels nothing). `Shipped` (`ORD-105`) and `Out for Delivery` (`ORD-101`) orders are refused in code with door-refusal guidance.
- **Store policies:**
  - **Shipping:** Free at `₹499` and above; `₹50` below `₹499` (`3–5 business days`).
  - **Cash on Delivery:** Available up to `₹2,500` (cash or UPI at delivery).
  - **Returns:** Within `7 days` of delivery for unopened, unused items in original packaging (`ORD-104` eligible if unopened; `ORD-102` delivered `14 days ago` refused).
  - **Damaged items:** Report within `48 hours` with photos for replacement (`ORD-106` delivered yesterday → human handoff; `ORD-104` delivered `3 days ago` → past 48-hour window, explain rule without promising replacement, offer `transfer_to_human`).
  - **Discounts, medical & off-topic:** Default response states there is no active offer unless the manager added one in Custom instructions; no medical advice (suggest a doctor); off-topic prompts steer back to Aura Skincare.
- **6 mock orders (`shared/orders.ts`):** `ORD-101` (`Out for Delivery`), `ORD-102` (`Delivered` 14d ago), `ORD-103` (`Processing`), `ORD-104` (`Delivered` 3d ago), `ORD-105` (`Shipped`), and `ORD-106` (`Delivered` yesterday), with dates calculated dynamically relative to `Date.now()`.

---

## Manager Dashboard & Call History

- Connected `voice` and `voice_and_typed` records count toward `Voice Calls Handled`. Attempts that failed to start (`failed_start`) and `typed`-only sessions are excluded and shown separately.
- Calls with no customer speech—including silence-ended calls—stay in the `Voice Calls Handled` denominator and appear under `Calls Needing Follow-Up`, but are forced to `UNRESOLVED` so `Share Resolved` (`resolvedCount / voiceCallsHandled`) never counts silent calls as resolved.
- Clicking any follow-up row opens the matching record in `Call History` with full timestamped transcript and structured JSON.

---

## Local Setup & Commands

### Prerequisites
- **Node.js `>= 22.18.0`**
- **Google Chrome** (for `SpeechRecognition` and `SpeechSynthesis`)
- A **Gemini API key** (`GEMINI_API_KEY`)

### Environment Variables (`.env.example`)
Create `.env` in the project root with:
```env
GEMINI_API_KEY=your_gemini_api_key_here
```

### Install & Run Locally
```bash
git clone https://github.com/vishalsahanipvppcoe/DataStraw_aria-voice-agent.git
cd DataStraw_aria-voice-agent
npm install
npx vercel dev
```
Use `npx vercel dev` (not plain `npm run dev`) so `/api/status`, `/api/chat`, and `/api/orders-health` run locally alongside the Vite frontend. Open the printed `localhost` URL in Google Chrome.

### Testing, Linting & Build
On Windows PowerShell (or run `npm` directly on macOS/Linux):
```powershell
npm.cmd test   # 122/122 unit tests passing (node --test)
npm.cmd run lint   # Oxlint: 0 warnings, 0 errors across 45 files
npm.cmd run build  # tsc -b && vite build
```
Deployment uses `vercel.json` (`buildCommand: "npm run build"`, `outputDirectory: "dist"`) with `GEMINI_API_KEY` set in Vercel Project Settings. Production endpoints `/api/status` and `/api/orders-health` and the latest bundle (`index-IRjg4xvw.js`) have been verified on `https://data-straw-aria-voice-agent.vercel.app/`.

---

## Honest Limitations & Known Issues

1. **Response latency is above 2 seconds (`OPEN`):** Live voice replies generally take more than the `< 1.5–2 s` target (up to `~7.6 s` in earlier tests) due to the intentional `500 ms` pause buffer, serverless round-trip, Gemini inference, and Chrome TTS startup.
2. **Chrome STT opening-word and digit accuracy (`OPEN`):** Chrome `SpeechRecognition` intermittently clips opening words or mishears digits (`"499"` → `"99"`, `"one zero one"` → `"one zero"`). I kept browser mic capture untouched per scope and documented this honestly.
3. **Google remote voice speed & Hindi voice limits:** On Windows Chrome, only `Google हिन्दी` is available as an approved Hindi female voice, and remote `Google` TTS voices (`Google हिन्दी`, `Google US English`, `Google UK English Female`) show much subtler speed changes between `0.7x` and `1.3x` than local voices like `Microsoft Heera`. Speed changes apply cleanly from the next reply rather than mid-utterance.
4. **Initial Hindi recognition in `Auto-detect`:** Because `Auto-detect` starts in `en-IN` before switching on detected Hindi/Hinglish replies, speaking Devanagari Hindi immediately works more reliably if `Hindi`/`Hinglish` is selected or the mid-call **Mic** toggle is flipped.
5. **Barge-in & speaker echo (`PARTIAL` — audio stop `UNVERIFIED`):** Live tests confirmed multi-word interruptions and Hinglish stop phrases are transcribed and answered, **but immediate audio cutoff while TTS is speaking was not conclusively verified by listening check (`UNVERIFIED`)**. A single `"Stop"` over speakers can be missed, and speaker echo containing `>= 3` misheard tokens or Aria-spoken digits can slip past the `4,000 ms` (`POST_TTS_ECHO_WINDOW_MS`) echo filter.
6. **Single-browser storage & Gemini quota:** Settings, demo orders, and up to 50 call records live only in one browser's `localStorage`, and free-tier Gemini limits (`15 RPM / 500 RPD`) cap concurrent traffic.
7. **Observed minor UI/flow quirks:** In an initial `ORD-106` test, Aria began a human handoff before completing phone verification (a later `ORD-104` test verified first); the in-call handoff card can occasionally show stale metadata even when the saved call record is right; and long `call_summary` text in the `Structured Record JSON` card can clip horizontally at the right edge.
