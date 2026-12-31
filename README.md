# Aria — Aura Skincare AI Voice Agent

**Live App:** [https://data-straw-aria-voice-agent.vercel.app/](https://data-straw-aria-voice-agent.vercel.app/)  
**Repository:** [https://github.com/vishalsahanipvppcoe/DataStraw_aria-voice-agent](https://github.com/vishalsahanipvppcoe/DataStraw_aria-voice-agent)

Aria is a browser voice support agent for **Aura Skincare**. One shared agent handles callers without login in English, Hindi, or Hinglish, while a support manager controls voice speed, tone, reply length, voice, language, and custom instructions live and reviews saved calls.

## Setup

Requires **Node.js `>= 22.18.0`**, **Google Chrome**, and a **Gemini API key** (`GEMINI_API_KEY`).

1. Install dependencies: `npm install`
2. Copy `.env.example` to `.env` and set `GEMINI_API_KEY` (server-only, never `VITE_`).
3. Run locally with API routes: `npx vercel dev` *(plain `npm run dev` serves only the frontend without `/api/*`)*.
4. Open the printed URL in Chrome, click **Start Call**, and allow microphone access.

Checks: `npm test` (`124/124` passing), `npm run lint` (`oxlint`: `0` warnings/errors, `45` files), `npm run build` (`tsc -b && vite build`). Deploy on Vercel using `vercel.json` with `GEMINI_API_KEY` configured in Project Settings (`/api/status` and `/api/orders-health` verified live).

## Architecture

```mermaid
flowchart LR
  Mic["Chrome Mic (SpeechRecognition)"] --> Loop["Voice Loop (src/call/voiceLoop.ts)"]
  Loop -->|"POST /api/chat + HMAC token"| API["Vercel Serverless (/api/chat)"]
  API -->|"Tools + Section 5 Prompt"| Gemini["Gemini (3.1 Flash-Lite + 1.2s backup 3.5)"]
  API -->|"Verify & Enforce Rules"| Rules["shared/ (orders, orderTools, spokenNumbers, replies)"]
  API -->|"Verified Reply + Events"| Loop
  Loop -->|"SpeechSynthesis (Female Voices)"| Speaker["Speaker"]
  Loop <--> Store[("localStorage: Orders, Settings, 50 Calls")]
  Store --> UI["Call History & Manager Dashboard"]
```

- **Server-enforced tools & rules (`api/_lib/chatHandler.ts`, `shared/`):** `get_order_details` verifies order ID + last 4 digits (with English/Hindi spoken-number parsing) and issues an HMAC `sessionToken`; `cancel_order` enforces `Processing`-only rules and prior-turn confirmation on the server; `transfer_to_human` asks once for verification on damaged items before checking 48-hour rules; reply guards block invented cancellations, returns, or unconfigured discounts.
- **Voice loop (`src/call/voiceLoop.ts`, `src/speech/`):** Hands-free turns with `500 ms` settle buffer + overlap merging, `10 s` silence check-in and polite hangup, female voice allowlist (`Google हिन्दी` for Hindi/Hinglish; `Microsoft Heera` / female EN voice), continuous barge-in, and `4,000 ms` post-TTS echo filtering.

| Area | Location |
|---|---|
| Call UI, controls, history & diagnostics | `src/components/` |
| Voice loop, echo filter & voice selection | `src/call/`, `src/speech/` |
| API routes, Gemini failover & HMAC sessions | `api/`, `api/_lib/` |
| Shared orders, policies & localization | `shared/` |
| Call records & dashboard metrics | `src/records/`, `src/dashboard/` |

## Section 4 — Option A: Manager Dashboard

Aura's support manager already tunes how Aria speaks and inspects individual transcripts. I chose the **Manager Dashboard** because turning saved, server-derived call records into `Voice Calls Handled`, `Share Resolved` (`resolvedCount / voiceCallsHandled`, forcing silence-only calls to `UNRESOLVED` in the denominator), `Top Call Reasons`, and clickable follow-ups helps managers act without adding databases or logins.

## Known Limitations

- **Response latency (`> 2 s`):** End-to-end Chrome replies exceed the `< 1.5–2 s` target (up to `~7.6 s` in earlier tests) due to the `500 ms` settle buffer, serverless round-trip, Gemini inference, and Chrome TTS startup.
- **Chrome speech & language quirks (`OPEN`):** Chrome `SpeechRecognition` intermittently clips opening words or mishears digits (`"499"` → `"99"`). `Auto-detect` starts in `en-IN` and switches on detected Hindi/Hinglish, so speaking Devanagari immediately works best with `Hindi`/`Hinglish` selected or the mid-call **Mic** toggle.
- **Voice & speed nuance:** Windows Chrome provides one approved Hindi female voice (`Google हिन्दी`), and remote Google TTS voices vary speed more subtly between `0.7x` and `1.3x` than local voices like `Microsoft Heera`.
- **Barge-in & speakers (`UNVERIFIED` audio cutoff):** Live tests confirmed Aria transcribes and answers interruptions, **but immediate cutoff of playing audio was not conclusively verified by listening check (`UNVERIFIED`)**. A lone `"Stop"` over speakers can still be missed; headphones are more reliable.
- **Single-browser state & free-tier quota:** Demo orders, settings, and up to 50 calls live only in one browser's `localStorage`, and `GEMINI_API_KEY` free-tier limits (`15 RPM / 500 RPD`) bound concurrent load.
