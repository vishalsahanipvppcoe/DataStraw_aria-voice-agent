import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BROWSER_CHAT_TIMEOUT_MS,
  FIXED_ERROR_SPEECH,
  MAX_COALESCED_TTS_CHARS,
  RecognitionSupervisor,
  UTTERANCE_MAX_WAIT_MS,
  UTTERANCE_SETTLE_MS,
  VoiceConversationController,
  capConversationHistory,
  coalesceSpeechChunks,
  computeWatchdogMs,
  extractTrailingOverlapResidual,
  isExplicitCustomerGoodbye,
  requestChatReply,
  resolveInitialSttLang,
  speakWithWatchdog,
  type RecognitionInstanceLike,
  type RecognitionSupervisorCallbacks,
  type TtsDriver,
} from '../src/call/voiceLoop.ts';
import {
  checkVoiceLanguageMismatch,
  getHindiVoiceNotice,
  selectFemaleVoiceForText,
} from '../src/speech/voiceSelector.ts';
import { buildStructuredCallRecord } from '../src/records/callRecordBuilder.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

test('selectFemaleVoiceForText uses explicit allowlist and blocks Devanagari on English voices', () => {
  const maleAndHeera = [
    { name: 'Microsoft Ravi - English (India)', lang: 'en-IN' },
    { name: 'Microsoft David - English (United States)', lang: 'en-US' },
    { name: 'Microsoft Heera - English (India)', lang: 'en-IN' },
  ];

  // English picks Heera, never Ravi/David
  const englishChoice = selectFemaleVoiceForText('Hello there', maleAndHeera);
  assert.strictEqual(englishChoice.canSpeak, true);
  assert.strictEqual(englishChoice.voice?.name, 'Microsoft Heera - English (India)');

  // Hindi Devanagari MUST NOT pick Heera when Google हिन्दी is absent
  const hindiWithoutHindiVoice = selectFemaleVoiceForText('नमस्ते, कैसे मदद करूँ?', maleAndHeera);
  assert.strictEqual(hindiWithoutHindiVoice.canSpeak, false);
  assert.strictEqual(hindiWithoutHindiVoice.voice, null);
  assert.match(hindiWithoutHindiVoice.warning ?? '', /No approved Hindi female voice/i);

  // With Google हिन्दी present, Hindi picks Google हिन्दी
  const withHindi = [...maleAndHeera, { name: 'Google हिन्दी', lang: 'hi-IN' }];
  const hindiChoice = selectFemaleVoiceForText('नमस्ते, कैसे मदद करूँ?', withHindi);
  assert.strictEqual(hindiChoice.canSpeak, true);
  assert.strictEqual(hindiChoice.voice?.name, 'Google हिन्दी');

  // When only unknown/male voices exist, refuses instead of picking unknown voice
  const unknownOnly = [{ name: 'Microsoft Ravi - English (India)', lang: 'en-IN' }];
  const blocked = selectFemaleVoiceForText('Hello', unknownOnly);
  assert.strictEqual(blocked.canSpeak, false);
  assert.strictEqual(blocked.voice, null);
});

test('capConversationHistory keeps at most the last 10 turns', () => {
  const turns = Array.from({ length: 14 }, (_, i) => ({
    role: (i % 2 === 0 ? 'user' : 'model') as 'user' | 'model',
    text: `msg-${i + 1}`,
  }));
  const capped = capConversationHistory(turns, 10);
  assert.strictEqual(capped.length, 10);
  assert.strictEqual(capped[0].text, 'msg-5');
  assert.strictEqual(capped[9].text, 'msg-14');
});

test('requestChatReply aborts on browser-side timeout (10500ms default) with friendly message', async () => {
  assert.strictEqual(BROWSER_CHAT_TIMEOUT_MS, 10500);

  const hangingFetch: typeof fetch = (_input, init) =>
    new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
      });
    });

  const outcome = await requestChatReply({
    message: 'Hello',
    history: [],
    timeoutMs: 25,
    fetchImpl: hangingFetch,
  });

  assert.strictEqual(outcome.ok, false);
  if (!outcome.ok) {
    assert.strictEqual(outcome.cancelled, undefined);
    assert.match(outcome.error, /too long/i);
    assert.ok(!outcome.error.includes('ms'));
  }
});

test('speakWithWatchdog recovers and finishes when Chrome onend never fires', async () => {
  let cancelledCount = 0;
  let completedInfo: { watchdogTriggered: boolean; cancelled: boolean } | null = null;

  const stuckDriver: TtsDriver = {
    speakChunk: (_text, handlers) => {
      handlers.onStart();
      // Deliberately never call handlers.onEnd() or handlers.onError()
    },
    cancel: () => {
      cancelledCount += 1;
    },
  };

  await new Promise<void>((resolve) => {
    speakWithWatchdog({
      text: 'This is a stuck utterance.',
      driver: stuckDriver,
      watchdogMsOverride: 30,
      onComplete: (info) => {
        completedInfo = info;
        resolve();
      },
    });
  });

  assert.deepStrictEqual(completedInfo, { watchdogTriggered: true, cancelled: false });
  assert.strictEqual(cancelledCount, 1);
});

test('RecognitionSupervisor ignores intentional TTS pauses in restart cap and resets on speech', async () => {
  let latestHandlers: {
    onStart: () => void;
    onFinalTranscript: (transcript: string) => void;
    onError: (code: string) => void;
    onEnd: () => void;
  } | null = null;
  let micStatusMsg: string | null = null;

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 5,
    maxRestarts: 2,
    settleMs: 500,
    createRecognition: (h) => {
      latestHandlers = h;
      const inst: RecognitionInstanceLike = {
        start: () => h.onStart(),
        stop: () => h.onEnd(),
        abort: () => undefined,
      };
      return inst;
    },
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: (msg) => {
      micStatusMsg = msg;
    },
  });

  supervisor.startCallListening();
  assert.strictEqual(supervisor.getRestartCount(), 0);

  // Intentional TTS pause -> stop -> onEnd must NOT increment restart count
  supervisor.pauseForTts();
  assert.strictEqual(supervisor.getRestartCount(), 0);
  supervisor.resumeAfterTts();

  // Unexpected onEnd increments restart count to 1
  latestHandlers!.onEnd();
  assert.strictEqual(supervisor.getRestartCount(), 1);
  await new Promise((r) => setTimeout(r, 15));

  // Successful speech resets restart count back to 0
  latestHandlers!.onFinalTranscript('Hello Aria');
  assert.strictEqual(supervisor.getRestartCount(), 0);

  // Exceeding cap (2) sets a clear error message
  latestHandlers!.onEnd();
  await new Promise((r) => setTimeout(r, 15));
  latestHandlers!.onEnd();
  await new Promise((r) => setTimeout(r, 15));
  latestHandlers!.onEnd();
  assert.match(micStatusMsg ?? '', /paused/i);
  supervisor.stopAll();
});

test('End Call cancels pending /api/chat request, stops mic, cancels TTS, and ignores late reply', async () => {
  const fetchGate = deferred<Response>();
  let aborted = false;
  let ttsSpokenCount = 0;
  let ttsCancelCount = 0;
  let recognitionAborted = false;
  let recognitionStopped = false;

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => {
        recognitionStopped = true;
        h.onEnd();
      },
      abort: () => {
        recognitionAborted = true;
      },
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getTtsDriverForText: () => ({
      rate: 1.0,
      warning: null,
      driver: {
        speakChunk: (_text, handlers) => {
          ttsSpokenCount += 1;
          handlers.onStart();
          handlers.onEnd();
        },
        cancel: () => {
          ttsCancelCount += 1;
        },
      },
    }),
    fetchImpl: (_input, init) => {
      init?.signal?.addEventListener('abort', () => {
        aborted = true;
      });
      return fetchGate.promise;
    },
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  // 1) End Call while actively listening aborts recognition directly
  controller.startSession();
  await new Promise((r) => setTimeout(r, 20));
  controller.endSession();
  assert.strictEqual(recognitionAborted, true);

  // 2) End Call while /api/chat is pending keeps single mic alive during Thinking, aborts fetch & mic on End Call
  recognitionAborted = false;
  controller.startSession();
  const spokenDuringGreeting = ttsSpokenCount;
  await new Promise((r) => setTimeout(r, 20));

  const turnPromise = controller.handleFinalTranscript('Hi Aria', 100);
  assert.strictEqual(recognitionStopped, false);
  controller.endSession();
  assert.strictEqual(aborted, true);
  assert.strictEqual(recognitionAborted, true);

  fetchGate.resolve(
    Response.json({
      ok: true,
      reply: 'Late reply that should never play',
      model: 'gemini-3.1-flash-lite',
      fallbackUsed: false,
      serverLatencyMs: 200,
    }),
  );
  await turnPromise;

  assert.strictEqual(ttsSpokenCount, spokenDuringGreeting);
  assert.strictEqual(controller.isActive(), false);
  assert.ok(ttsCancelCount >= 0);
});

test('End Call during Speaking cancels active TTS playback immediately', async () => {
  let ttsCancelled = false;

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    getTtsDriverForText: () => ({
      rate: 1.0,
      warning: null,
      driver: {
        speakChunk: (_text, handlers) => {
          handlers.onStart();
          // Intentionally stays speaking without calling onEnd
        },
        cancel: () => {
          ttsCancelled = true;
        },
      },
    }),
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  controller.endSession();
  assert.strictEqual(ttsCancelled, true);
  assert.strictEqual(controller.isActive(), false);
});

test('After a failed /api/chat reply, call remains active and resumes Listening for the next turn', async () => {
  let currentStatus: string = 'Idle';
  let lastError = null as string | null;
  let turnCount = 0;
  const spokenTexts: string[] = [];
  const seenSessionTokens: Array<string | undefined> = [];

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: (listening) => {
      if (listening) {
        currentStatus = 'Listening';
      }
    },
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getTtsDriverForText: () => ({
      rate: 1.0,
      warning: null,
      driver: {
        speakChunk: (text, handlers) => {
          spokenTexts.push(text);
          handlers.onStart();
          handlers.onEnd();
        },
        cancel: () => undefined,
      },
    }),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { sessionToken?: string };
      seenSessionTokens.push(body.sessionToken);
      turnCount += 1;
      if (turnCount === 1) {
        return Response.json(
          { ok: false, error: "Aria couldn't reach the AI service just now. Please try speaking again." },
          { status: 503 },
        );
      }
      return Response.json({
        ok: true,
        reply: 'I support Aura Skincare!',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 320,
        sessionToken: 'signed-token-turn-2',
      });
    },
    onStatusChange: (status) => {
      currentStatus = status;
    },
    onMessagesChange: () => undefined,
    onError: (err) => {
      lastError = err;
    },
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(currentStatus, 'Listening');

  // Turn 1 fails -> speaks FIXED_ERROR_SPEECH, stays active, and resumes Listening
  await controller.handleFinalTranscript('What brand?', 100);
  assert.match(lastError ?? '', /couldn't reach/i);
  assert.ok(spokenTexts.join(' ').includes(FIXED_ERROR_SPEECH));
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(controller.isActive(), true);
  assert.strictEqual(supervisor.isPausedForTts(), false);
  assert.strictEqual(currentStatus, 'Listening');

  // Turn 2 succeeds and saves sessionToken; End Call discards it
  await controller.handleFinalTranscript('What brand?', 200);
  assert.strictEqual(lastError, null);
  assert.strictEqual(controller.getSessionToken(), 'signed-token-turn-2');
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(controller.isActive(), true);
  assert.strictEqual(currentStatus, 'Listening');
  controller.endSession();
  assert.strictEqual(controller.getSessionToken(), null);
  assert.strictEqual(seenSessionTokens[0], undefined);
});

test('Utterance settle buffer combines paused chunks, ignores duplicate noise, and honors maxWaitMs', async () => {
  assert.strictEqual(UTTERANCE_SETTLE_MS, 500);
  assert.strictEqual(UTTERANCE_MAX_WAIT_MS, 6000);

  let latestHandlers: {
    onStart: () => void;
    onFinalTranscript: (transcript: string) => void;
    onInterimTranscript: (transcript: string) => void;
    onEnd: () => void;
  } | null = null;
  const flushed: string[] = [];

  const supervisor = new RecognitionSupervisor({
    settleMs: 40,
    maxWaitMs: 95,
    createRecognition: (h) => {
      latestHandlers = h;
      return { start: () => h.onStart(), stop: () => h.onEnd(), abort: () => undefined };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: (text) => flushed.push(text),
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  supervisor.startCallListening();

  // Two final chunks separated by 20 ms (< 40 ms settle) combine into one utterance
  latestHandlers!.onFinalTranscript('What skincare');
  await new Promise((r) => setTimeout(r, 20));
  latestHandlers!.onFinalTranscript('brand are you supporting');
  // Duplicate/empty interim noise must NOT keep resetting the settle timer
  latestHandlers!.onInterimTranscript('   ');
  await new Promise((r) => setTimeout(r, 55));

  assert.deepStrictEqual(flushed, ['What skincare brand are you supporting']);

  // Continuous new interim text cannot hang past maxWaitMs (95 ms)
  latestHandlers!.onFinalTranscript('Check my order');
  for (let i = 0; i < 6; i++) {
    await new Promise((r) => setTimeout(r, 20));
    latestHandlers!.onInterimTranscript(`extra noise word ${i}`);
  }
  assert.strictEqual(flushed.length, 2);
  assert.strictEqual(flushed[1], 'Check my order');
  supervisor.stopAll();
});

test('Restart during settle wait preserves buffered words and triggers no duplicate request', async () => {
  let latestHandlers: {
    onStart: () => void;
    onFinalTranscript: (transcript: string) => void;
    onEnd: () => void;
  } | null = null;
  let launchCount = 0;
  const flushed: string[] = [];

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 5,
    settleMs: 120,
    maxWaitMs: 500,
    createRecognition: (h) => {
      launchCount += 1;
      latestHandlers = h;
      return { start: () => h.onStart(), stop: () => h.onEnd(), abort: () => undefined };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: (text) => flushed.push(text),
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  supervisor.startCallListening();
  assert.strictEqual(launchCount, 1);

  latestHandlers!.onFinalTranscript('What skincare');
  await new Promise((r) => setTimeout(r, 15));

  // Recognition unexpectedly ends and restarts while settle timer is counting
  latestHandlers!.onEnd();
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(launchCount, 2);

  // Remaining words arrive on restarted instance
  latestHandlers!.onFinalTranscript('brand are you supporting');
  await new Promise((r) => setTimeout(r, 150));

  assert.deepStrictEqual(flushed, ['What skincare brand are you supporting']);
  supervisor.stopAll();
});

test('Stale onspeechend never inflates totalLatencyMs and settle wait is included in latency', async () => {
  let now = 1000;
  let latestHandlers: {
    onStart: () => void;
    onSpeechEnd: () => void;
    onFinalTranscript: (transcript: string) => void;
    onInterimTranscript: (transcript: string) => void;
    onEnd: () => void;
  } | null = null;
  const latencies: Array<{ serverLatencyMs: number; totalLatencyMs: number }> = [];

  const supervisor = new RecognitionSupervisor({
    settleMs: 50,
    maxWaitMs: 500,
    nowMs: () => now,
    createRecognition: (h) => {
      latestHandlers = h;
      return { start: () => h.onStart(), stop: () => h.onEnd(), abort: () => undefined };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: (text, speechEndAt) => {
      void controller.handleFinalTranscript(text, speechEndAt);
    },
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    nowMs: () => now,
    getTtsDriverForText: () => ({
      rate: 1.0,
      warning: null,
      driver: {
        speakChunk: (_text, handlers) => {
          now += 20; // TTS startup time
          handlers.onStart();
          handlers.onEnd();
        },
        cancel: () => undefined,
      },
    }),
    fetchImpl: async () => {
      now += 120; // Simulated server round-trip
      return Response.json({
        ok: true,
        reply: 'Aura Skincare!',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 120,
      });
    },
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: (info) => {
      latencies.push({
        serverLatencyMs: info.serverLatencyMs,
        totalLatencyMs: info.totalLatencyMs,
      });
    },
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));

  // Earlier stale speech/sound end during silence 78 seconds ago must be ignored
  latestHandlers!.onSpeechEnd();
  now += 78000;
  latestHandlers!.onEnd();
  await new Promise((r) => setTimeout(r, 250));

  // Customer actually speaks now at now=79000
  latestHandlers!.onInterimTranscript('What skincare brand');
  now += 50; // during settle wait, simulated clock advances by settleMs (50ms)
  latestHandlers!.onFinalTranscript('What skincare brand');
  await new Promise((r) => setTimeout(r, 80));

  assert.strictEqual(latencies.length, 1);
  // Includes settle wait (50) + server (120) + TTS (20) = 190ms, NOT 78,000+ ms!
  assert.strictEqual(latencies[0].totalLatencyMs, 190);
  assert.strictEqual(latencies[0].serverLatencyMs, 120);
  controller.endSession();
});

test('End Call during settle wait discards buffered speech and never calls /api/chat', async () => {
  let latestHandlers: {
    onStart: () => void;
    onFinalTranscript: (transcript: string) => void;
    onEnd: () => void;
  } | null = null;
  let fetchCalled = false;

  const supervisor = new RecognitionSupervisor({
    settleMs: 40,
    createRecognition: (h) => {
      latestHandlers = h;
      return { start: () => h.onStart(), stop: () => h.onEnd(), abort: () => undefined };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: (text, speechEndAt) => {
      void controller.handleFinalTranscript(text, speechEndAt);
    },
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getTtsDriverForText: () => ({
      rate: 1.0,
      warning: null,
      driver: {
        speakChunk: (_text, handlers) => {
          handlers.onStart();
          handlers.onEnd();
        },
        cancel: () => undefined,
      },
    }),
    fetchImpl: async () => {
      fetchCalled = true;
      return Response.json({
        ok: true,
        reply: 'Should never send',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 50,
      });
    },
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));

  latestHandlers!.onFinalTranscript('Hello');
  controller.endSession();
  await new Promise((r) => setTimeout(r, 60));

  assert.strictEqual(fetchCalled, false);
});

test('Failed turn saves short friendly error in transcript format, preserves sessionToken, and keeps entry after next turn', async () => {
  let latestMessages: Array<{
    speaker: 'customer' | 'aria';
    kind?: 'greeting' | 'reply' | 'error';
    text: string;
  }> = [];
  let lastError = null as string | null;
  let turnNumber = 0;
  const sentHistories: Array<Array<{ role: string; text: string }>> = [];
  const sentTokens: Array<string | null | undefined> = [];

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getTtsDriverForText: () => ({
      rate: 1.0,
      warning: null,
      // No approved voice on turn 2 simulates missing-voice edge case too
      driver:
        turnNumber === 2
          ? null
          : {
              speakChunk: (_text, handlers) => {
                handlers.onStart();
                handlers.onEnd();
              },
              cancel: () => undefined,
            },
    }),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        history?: Array<{ role: string; text: string }>;
        sessionToken?: string;
      };
      sentHistories.push(body.history ?? []);
      sentTokens.push(body.sessionToken);
      turnNumber += 1;

      if (turnNumber === 1) {
        return Response.json({
          ok: true,
          reply: 'Please share your order ID and last 4 phone digits.',
          model: 'gemini-3.1-flash-lite',
          fallbackUsed: false,
          serverLatencyMs: 250,
          sessionToken: 'token-after-turn-1',
        });
      }
      if (turnNumber === 2) {
        return new Response('Bad Gateway', { status: 502, headers: { 'Content-Type': 'application/json' } });
      }
      return Response.json({
        ok: true,
        reply: 'Thank you, I will check that now.',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 210,
        sessionToken: 'token-after-turn-3',
      });
    },
    onStatusChange: () => undefined,
    onMessagesChange: (msgs) => {
      latestMessages = msgs;
    },
    onError: (err) => {
      lastError = err;
    },
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));

  // Turn 1 succeeds and establishes sessionToken
  await controller.handleFinalTranscript('Where is my order?', 100);
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(controller.getSessionToken(), 'token-after-turn-1');

  // Turn 2 fails (HTTP 502 without JSON body) and has no TTS driver
  await controller.handleFinalTranscript('ORD-103 digits 1177', 200);
  await new Promise((r) => setTimeout(r, 15));

  assert.strictEqual(controller.getSessionToken(), 'token-after-turn-1');
  const capturedError = lastError ?? '';
  assert.ok(capturedError.length > 0);
  assert.ok(!capturedError.includes('502'));

  const errorEntry = latestMessages.find((m) => m.kind === 'error');
  assert.ok(errorEntry);
  assert.strictEqual(errorEntry.speaker, 'aria');
  assert.ok(!errorEntry.text.includes('502'));
  assert.ok(!errorEntry.text.includes('gemini-'));

  // Turn 3 clears top chatError banner, sends unchanged token-after-turn-1, omits failed turn from Gemini history,
  // and keeps the error entry visibly preserved in the call transcript
  await controller.handleFinalTranscript('ORD-103 digits 1177', 300);
  await new Promise((r) => setTimeout(r, 15));

  assert.strictEqual(lastError, null);
  assert.strictEqual(sentTokens[2], 'token-after-turn-1');
  assert.strictEqual(
    sentHistories[2].some((t) => t.text.includes("couldn't complete")),
    false,
  );
  assert.strictEqual(latestMessages.filter((m) => m.kind === 'error').length, 1);
  controller.endSession();
});

test('VoiceConversationController persists cancelledOrderId, sends locallyCancelledOrderIds, and Reset discards sessionToken', async () => {
  const cancelledIdsReceived: string[] = [];
  let localCancelled: string[] = [];
  const postedBodies: Array<Record<string, unknown>> = [];

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getTtsDriverForText: () => ({
      rate: 1.0,
      warning: null,
      driver: {
        speakChunk: (_text, handlers) => {
          handlers.onStart();
          handlers.onEnd();
        },
        cancel: () => undefined,
      },
    }),
    getLocallyCancelledOrderIds: () => localCancelled,
    onOrderCancelled: (orderId) => {
      cancelledIdsReceived.push(orderId);
      localCancelled = [...new Set([...localCancelled, orderId])];
    },
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      postedBodies.push(body);
      return Response.json({
        ok: true,
        reply: 'Done. Your order ORD-103 for Green Tea Face Wash + Toner has been cancelled.',
        model: 'server-rule',
        fallbackUsed: false,
        serverLatencyMs: 5,
        modelCalls: 0,
        toolsUsed: ['cancel_order'],
        verifiedOrderId: 'ORD-103',
        cancelledOrderId: 'ORD-103',
        sessionToken: 'signed-after-cancel',
      });
    },
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));

  await controller.handleFinalTranscript('Yes, cancel it', 100);
  await new Promise((r) => setTimeout(r, 15));

  assert.deepStrictEqual(cancelledIdsReceived, ['ORD-103']);
  assert.strictEqual(controller.getSessionToken(), 'signed-after-cancel');

  // Subsequent turn includes locallyCancelledOrderIds
  await controller.handleFinalTranscript('Check ORD-103 again', 200);
  assert.deepStrictEqual(postedBodies[1].locallyCancelledOrderIds, ['ORD-103']);

  // Reset demo data action clears sessionToken immediately
  controller.clearSessionToken();
  assert.strictEqual(controller.getSessionToken(), null);
  controller.endSession();
});

test('VoiceConversationController captures structured handoff record for call records and clears on new call', async () => {
  let latestMetaHandoff: unknown = null;
  const handoffPayload = {
    handedOffAt: '2026-12-30T10:30:00.000Z',
    reasonCode: 'CUSTOMER_REQUESTED_HUMAN',
    reasonLabel: 'Customer requested a human agent',
    verified: false,
    customerName: 'Unverified caller',
    orderId: null,
    summary: 'Unverified caller asked to speak directly with a human support agent.',
  };

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getTtsDriverForText: () => ({
      rate: 1.0,
      warning: null,
      driver: {
        speakChunk: (_text, handlers) => {
          handlers.onStart();
          handlers.onEnd();
        },
        cancel: () => undefined,
      },
    }),
    fetchImpl: async () =>
      Response.json({
        ok: true,
        reply: "I'm connecting you to a human support agent now.",
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 120,
        modelCalls: 1,
        toolsUsed: ['transfer_to_human'],
        verifiedOrderId: null,
        handoff: handoffPayload,
        sessionToken: 'token-after-handoff',
      }),
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
    onSessionMetaChange: (meta) => {
      latestMetaHandoff = meta.handoff;
    },
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));

  await controller.handleFinalTranscript('Transfer me to a human', 100);
  await new Promise((r) => setTimeout(r, 15));

  assert.deepStrictEqual(controller.getHandoff(), handoffPayload);
  assert.deepStrictEqual(latestMetaHandoff, handoffPayload);

  // Remains readable after endSession for call record saving, and clears on next startSession
  controller.endSession();
  assert.deepStrictEqual(controller.getHandoff(), handoffPayload);
  controller.startSession();
  assert.strictEqual(controller.getHandoff(), null);
  controller.endSession();
});

test('Live mid-call speed and tone changes take effect from Aria very next reply', async () => {
  const seenPayloads: Array<Record<string, unknown>> = [];
  const spokenRates: number[] = [];
  let liveSettings = {
    speed: 1.1,
    tone: 'Friendly' as 'Friendly' | 'Formal' | 'Empathetic',
    preferredVoiceName: '',
    language: 'Auto-detect' as const,
    replyLength: 'Short' as const,
    customInstructions: '',
  };

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getVoiceSettings: () => liveSettings,
    getTtsDriverForText: () => {
      const rateAtSpeak = liveSettings.speed;
      spokenRates.push(rateAtSpeak);
      return {
        rate: rateAtSpeak,
        warning: null,
        driver: {
          speakChunk: (_text, handlers) => {
            handlers.onStart();
            handlers.onEnd();
          },
          cancel: () => undefined,
        },
      };
    },
    fetchImpl: async (_input, init) => {
      seenPayloads.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
      return Response.json({
        ok: true,
        reply: 'Shipping is free on orders above 499.',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 80,
      });
    },
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));
  await controller.handleFinalTranscript('Shipping policy?', 100);
  await new Promise((r) => setTimeout(r, 15));

  // Mutate speed and tone in the middle of the active call
  liveSettings = { ...liveSettings, speed: 0.7, tone: 'Formal' };

  await controller.handleFinalTranscript('Repeat that formally', 200);
  await new Promise((r) => setTimeout(r, 15));

  assert.deepStrictEqual(seenPayloads[0].voiceSettings, {
    tone: 'Friendly',
    replyLength: 'Short',
    language: 'Auto-detect',
    customInstructions: '',
  });
  assert.deepStrictEqual(seenPayloads[1].voiceSettings, {
    tone: 'Formal',
    replyLength: 'Short',
    language: 'Auto-detect',
    customInstructions: '',
  });
  // Greeting (1.1), Turn 1 (1.1), Turn 2 (0.7)
  assert.deepStrictEqual(spokenRates, [1.1, 1.1, 0.7]);
  controller.endSession();
});

test('computeWatchdogMs scales cleanly at 0.7x, preferredVoiceName honors approved voices, and playVoicePreview pauses active mic', async () => {
  // Long sentence (~220 chars) at 0.7x must NOT be cut off at old 25s cap
  const longSentence = 'A'.repeat(220);
  const watchdog07 = computeWatchdogMs(longSentence, 0.7);
  assert.ok(watchdog07 > 55000, `Expected > 55000ms at 0.7x, got ${watchdog07}`);

  const voices = [
    { name: 'Microsoft Heera - English (India)', lang: 'en-IN' },
    { name: 'Google हिन्दी', lang: 'hi-IN' },
  ];
  assert.match(getHindiVoiceNotice(voices) ?? '', /Only 1 approved Hindi female voice/i);
  const chosenGoogle = selectFemaleVoiceForText('Hello there', voices, 'Google हिन्दी');
  assert.strictEqual(chosenGoogle.voice?.name, 'Google हिन्दी');
  // Devanagari still refuses Heera even if preferredVoiceName is Heera
  const hindiSafe = selectFemaleVoiceForText('नमस्ते', voices, 'Microsoft Heera - English (India)');
  assert.strictEqual(hindiSafe.voice?.name, 'Google हिन्दी');

  // Voice preview during active call pauses supervisor before speaking and resumes after finish
  let pausedDuringSpeak = false;
  let previewEndHandler: (() => void) | null = null;
  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (_t, h) => {
          h.onStart();
          h.onEnd();
        },
        cancel: () => undefined,
      },
    }),
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(supervisor.isPausedForTts(), false);

  const startedPreview = controller.playVoicePreview(
    'Hello preview',
    {
      speakChunk: (_text, handlers) => {
        pausedDuringSpeak = supervisor.isPausedForTts();
        handlers.onStart();
        previewEndHandler = handlers.onEnd;
      },
      cancel: () => undefined,
    },
    1.1,
  );
  assert.strictEqual(startedPreview, true);
  assert.strictEqual(pausedDuringSpeak, true);

  previewEndHandler!();
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(supervisor.isPausedForTts(), false);
  controller.endSession();
});

test('Voice selector defaults Google हिन्दी for Hindi/Hinglish, female English for English, warns on mismatch, and coalesces short TTS chunks', async () => {
  const voices = [
    { name: 'Microsoft Heera - English (India)', lang: 'en-IN' },
    { name: 'Google हिन्दी', lang: 'hi-IN' },
  ];

  // Auto default (no manual voice): Hindi & Hinglish -> Google हिन्दी; English -> Microsoft Heera
  const defaultEnglish = selectFemaleVoiceForText(
    'Your shipping is free above 499.',
    voices,
    '',
    'Auto-detect',
  );
  assert.strictEqual(defaultEnglish.voice?.name, 'Microsoft Heera - English (India)');
  assert.strictEqual(defaultEnglish.warning, null);

  const defaultHinglish = selectFemaleVoiceForText(
    'Aapka order ORD-103 abhi Processing mein hai.',
    voices,
    '',
    'Auto-detect',
  );
  assert.strictEqual(defaultHinglish.voice?.name, 'Google हिन्दी');
  assert.strictEqual(defaultHinglish.warning, null);

  const defaultHindi = selectFemaleVoiceForText('आपका ऑर्डर रद्द कर दिया गया है।', voices, '', 'Hindi');
  assert.strictEqual(defaultHindi.voice?.name, 'Google हिन्दी');
  assert.strictEqual(defaultHindi.warning, null);

  // Manual choice preserved with mismatch warnings when needed
  const manualHeeraHinglish = selectFemaleVoiceForText(
    'Aapka order cancel ho sakta hai.',
    voices,
    'Microsoft Heera - English (India)',
    'Hinglish',
  );
  assert.strictEqual(manualHeeraHinglish.voice?.name, 'Microsoft Heera - English (India)');
  assert.match(manualHeeraHinglish.warning ?? '', /Google हिन्दी/);

  const manualGoogleEnglish = selectFemaleVoiceForText(
    'Hello, how can I help you today?',
    voices,
    'Google हिन्दी',
    'English',
  );
  assert.strictEqual(manualGoogleEnglish.voice?.name, 'Google हिन्दी');
  assert.match(manualGoogleEnglish.warning ?? '', /Hindi voice/);

  assert.match(
    checkVoiceLanguageMismatch({ name: 'Microsoft Heera', lang: 'en-IN' }, 'Hinglish') ?? '',
    /Google हिन्दी/,
  );

  // Coalescing joins short 2-sentence replies <= 130 chars while keeping long replies split cleanly
  assert.strictEqual(MAX_COALESCED_TTS_CHARS, 130);
  const shortMerged = coalesceSpeechChunks([
    'Haan, main sun sakti hoon!',
    'Bataiye, kya madad kar sakti hoon?',
  ]);
  assert.strictEqual(shortMerged.length, 1);

  const longSplit = coalesceSpeechChunks([
    'This is a long first sentence with detailed shipping rules for Aura Skincare orders under 499.',
    'And this is a second detailed sentence explaining return and damage reporting policy windows cleanly.',
  ]);
  assert.strictEqual(longSplit.length, 2);

  // speakWithWatchdog sends short 2-sentence reply as 1 single utterance
  const spokenChunks: string[] = [];
  await new Promise<void>((resolve) => {
    speakWithWatchdog({
      text: 'Hello Priya! Your order is on the way.',
      driver: {
        speakChunk: (c, h) => {
          spokenChunks.push(c);
          h.onStart();
          h.onEnd();
        },
        cancel: () => undefined,
      },
      onComplete: () => resolve(),
    });
  });
  assert.strictEqual(spokenChunks.length, 1);

  // switchRecognitionLanguage restarts cleanly without consuming consecutiveRestarts
  let launchCount = 0;
  const switchSupervisor = new RecognitionSupervisor({
    createRecognition: (h) => {
      launchCount += 1;
      return { start: () => h.onStart(), stop: () => h.onEnd(), abort: () => undefined };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });
  switchSupervisor.startCallListening();
  assert.strictEqual(launchCount, 1);
  switchSupervisor.switchRecognitionLanguage();
  assert.strictEqual(launchCount, 2);
  assert.strictEqual(switchSupervisor.getRestartCount(), 0);
  switchSupervisor.stopAll();
});

test('VoiceConversationController.exportCallSnapshot captures server events and failsafe error turns accurately', async () => {
  let step = 0;
  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getVoiceSettings: () => ({
      speed: 1.1,
      tone: 'Empathetic',
      preferredVoiceName: '',
      language: 'Auto-detect',
      replyLength: 'Short',
      customInstructions: '',
    }),
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (_t, h) => {
          h.onStart();
          h.onEnd();
        },
        cancel: () => undefined,
      },
    }),
    fetchImpl: async () => {
      step += 1;
      if (step === 1) {
        return Response.json(
          { ok: false, error: "Aria couldn't reach the AI service just now. Please try speaking again." },
          { status: 503 },
        );
      }
      return Response.json({
        ok: true,
        reply: 'Done. Your order ORD-103 for Green Tea Face Wash + Toner has been cancelled.',
        model: 'server-rule',
        fallbackUsed: false,
        serverLatencyMs: 12,
        modelCalls: 0,
        toolsUsed: ['get_order_details', 'cancel_order'],
        verifiedOrderId: 'ORD-103',
        cancelledOrderId: 'ORD-103',
        detectedLanguage: 'Hinglish',
        sessionToken: 'tok-5',
      });
    },
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));
  await controller.handleFinalTranscript('Check ORD-103', 100);
  await new Promise((r) => setTimeout(r, 15));
  await controller.handleFinalTranscript('Yes, cancel ORD-103 1177', 200);
  await new Promise((r) => setTimeout(r, 15));

  const snapshot = controller.exportCallSnapshot();
  assert.strictEqual(snapshot.verifiedOrderId, 'ORD-103');
  assert.strictEqual(snapshot.cancelledOrderId, 'ORD-103');
  assert.deepStrictEqual(snapshot.toolsUsed, ['get_order_details', 'cancel_order']);
  assert.strictEqual(snapshot.language, 'Hinglish');
  assert.strictEqual(snapshot.serverEvents.length, 2);
  assert.strictEqual(snapshot.serverEvents[0].ok, false);
  assert.strictEqual(snapshot.serverEvents[1].ok, true);
  assert.ok(snapshot.transcript.some((m) => m.kind === 'error'));
  controller.endSession();
});

test('VoiceConversationController.sendTypedMessage works before Start Call (text-only) and mid-voice-call sharing transcript & tokens', async () => {
  let micLaunchCount = 0;
  let ttsSpokenCount = 0;
  let ttsCancelledCount = 0;
  let holdVoiceEnd: (() => void) | null = null;
  const seenTokens: Array<string | undefined> = [];

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => {
      micLaunchCount += 1;
      return {
        start: () => h.onStart(),
        stop: () => h.onEnd(),
        abort: () => undefined,
      };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (text, handlers) => {
          ttsSpokenCount += 1;
          handlers.onStart();
          if (text.includes('Processing')) {
            holdVoiceEnd = handlers.onEnd;
          } else {
            handlers.onEnd();
          }
        },
        cancel: () => {
          ttsCancelledCount += 1;
        },
      },
    }),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        message: string;
        sessionToken?: string;
      };
      seenTokens.push(body.sessionToken);
      if (body.message.includes('ORD-103')) {
        return Response.json({
          ok: true,
          reply: 'ORD-103 is Processing.',
          model: 'gemini-3.1-flash-lite',
          fallbackUsed: false,
          serverLatencyMs: 25,
          toolsUsed: ['get_order_details'],
          verifiedOrderId: 'ORD-103',
          sessionToken: 'tok-typed-1',
        });
      }
      return Response.json({
        ok: true,
        reply: 'Shipping is free above 499 rupees.',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 30,
        sessionToken: 'tok-typed-2',
      });
    },
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  // 1) Pre-call typed message starts silent text session without opening mic or speaking TTS
  const sentBeforeCall = await controller.sendTypedMessage('Check ORD-103 1177');
  assert.strictEqual(sentBeforeCall, true);
  assert.strictEqual(controller.isTextSessionActive(), true);
  assert.strictEqual(controller.isVoiceEnabled(), false);
  assert.strictEqual(micLaunchCount, 0);
  assert.strictEqual(ttsSpokenCount, 0);
  assert.strictEqual(controller.exportCallSnapshot().verifiedOrderId, 'ORD-103');
  assert.strictEqual(controller.exportCallSnapshot().channel, 'typed');
  controller.endSession();

  // 2) Typing mid-voice-call cancels active TTS, shares session token, and speaks reply
  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));
  await controller.handleFinalTranscript('Check ORD-103 1177', 100);
  assert.strictEqual(supervisor.isSpeakingForBargeIn(), true);

  const sentMidCall = await controller.sendTypedMessage('What is shipping fee?');
  assert.strictEqual(sentMidCall, true);
  assert.strictEqual(ttsCancelledCount, 1);
  assert.strictEqual(seenTokens[2], 'tok-typed-1');
  if (holdVoiceEnd) {
    (holdVoiceEnd as () => void)();
  }
  assert.strictEqual(controller.exportCallSnapshot().channel, 'voice_and_typed');
  controller.endSession();
});

test('Silence timer runs only while Listening, ignores no-speech mic restarts, speaks one check-in then ends politely saving once', async () => {
  let latestHandlers: {
    onStart: () => void;
    onError: (code: string) => void;
    onEnd: () => void;
    onInterimTranscript: (t: string) => void;
    onFinalTranscript: (t: string) => void;
  } | null = null;
  let micPausedError: string | null = null;
  let autoEndCallCount = 0;
  let holdTtsEnd: (() => void) | null = null;
  const spokenTexts: string[] = [];
  const savedCallIds: string[] = [];

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 2,
    settleMs: 10,
    createRecognition: (h) => {
      latestHandlers = h;
      return {
        start: () => h.onStart(),
        stop: () => h.onEnd(),
        abort: () => undefined,
      };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: (text, speechEndAt) => {
      void controller.handleFinalTranscript(text, speechEndAt);
    },
    onInterimTranscript: () => undefined,
    onMicStatus: (msg, isFatal) => {
      if (isFatal) {
        micPausedError = msg;
      }
    },
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    silenceCheckInMs: 140,
    silenceHangupMs: 140,
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (text, handlers) => {
          spokenTexts.push(text);
          handlers.onStart();
          if (text.includes('Shipping info')) {
            holdTtsEnd = handlers.onEnd;
          } else {
            handlers.onEnd();
          }
        },
        cancel: () => undefined,
      },
    }),
    fetchImpl: async () => {
      // Slow Thinking turn longer than 140ms silenceCheckInMs
      await new Promise((r) => setTimeout(r, 170));
      return Response.json({
        ok: true,
        reply: 'Shipping info takes 3 to 5 business days.',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 170,
      });
    },
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
    onAutoEndCall: () => {
      autoEndCallCount += 1;
      if (controller.isActive()) {
        savedCallIds.push(`CALL-${savedCallIds.length + 1}`);
        controller.endSession();
      }
    },
  });

  // 1) Long Thinking (>170ms) and long Speaking (>170ms) MUST NOT trigger silence check-in
  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));
  const turnPromise = controller.handleFinalTranscript('Shipping?', 100);
  await new Promise((r) => setTimeout(r, 185));
  await turnPromise;
  // Still Speaking (held > 170ms) -> zero silence check-in fired
  await new Promise((r) => setTimeout(r, 170));
  assert.strictEqual(spokenTexts.some((t) => /still with me/i.test(t)), false);
  (holdTtsEnd as (() => void) | null)?.();
  await new Promise((r) => setTimeout(r, 15));

  // 2) Routine Chrome no-speech mic restarts (>5 restarts!) must NOT reset silence timer or pause mic
  for (let i = 0; i < 6; i += 1) {
    latestHandlers!.onError('no-speech');
    latestHandlers!.onEnd();
    await new Promise((r) => setTimeout(r, 18));
  }
  assert.strictEqual(micPausedError, null);
  assert.strictEqual(supervisor.isRecognitionRunning(), true);

  // Check-in fires right around the original 140ms mark (already ~108ms elapsed during restarts -> wait 70ms)
  await new Promise((r) => setTimeout(r, 70));
  const checkInCountAfterFirstSilence = spokenTexts.filter((t) => /still with me/i.test(t)).length;
  assert.strictEqual(checkInCountAfterFirstSilence, 1);
  assert.strictEqual(autoEndCallCount, 0);

  // Customer speech resets check-in cycle cleanly (no hangup)
  latestHandlers!.onInterimTranscript('Wait I have a question');
  await new Promise((r) => setTimeout(r, 80));
  assert.strictEqual(autoEndCallCount, 0);

  // End manually and confirm fresh session auto-ends after 2 silences & saves strictly once
  controller.endSession();

  spokenTexts.length = 0;
  autoEndCallCount = 0;
  savedCallIds.length = 0;

  controller.startSession();
  await new Promise((r) => setTimeout(r, 380));

  assert.strictEqual(spokenTexts.filter((t) => /still with me/i.test(t)).length, 1);
  assert.strictEqual(spokenTexts.filter((t) => /close this call/i.test(t)).length, 1);
  assert.strictEqual(autoEndCallCount, 1);
  assert.strictEqual(savedCallIds.length, 1);
  assert.strictEqual(controller.isActive(), false);
  assert.strictEqual(controller.exportCallSnapshot().endedBySilence, true);
});

test('Call turn and duration caps wrap up politely without calling Gemini beyond limit', async () => {
  let apiCalls = 0;
  let autoEndCount = 0;
  const spoken: string[] = [];

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    maxTurnsPerCall: 2,
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (text, h) => {
          spoken.push(text);
          h.onStart();
          h.onEnd();
        },
        cancel: () => undefined,
      },
    }),
    fetchImpl: async () => {
      apiCalls += 1;
      return Response.json({
        ok: true,
        reply: `Reply ${apiCalls}.`,
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 25,
      });
    },
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
    onAutoEndCall: () => {
      autoEndCount += 1;
      controller.endSession();
    },
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 10));
  await controller.handleFinalTranscript('Turn 1 question', 100);
  await new Promise((r) => setTimeout(r, 10));
  await controller.handleFinalTranscript('Turn 2 question', 200);
  await new Promise((r) => setTimeout(r, 10));
  await controller.handleFinalTranscript('Turn 3 over limit', 300);
  await new Promise((r) => setTimeout(r, 20));

  assert.strictEqual(apiCalls, 2);
  assert.strictEqual(autoEndCount, 1);
  assert.strictEqual(controller.isActive(), false);
  assert.ok(spoken.some((text) => /maximum length/i.test(text)));

  // Duration cap also ends cleanly when no turn is in flight
  autoEndCount = 0;
  spoken.length = 0;
  const timedController = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    maxCallDurationMs: 60,
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (text, h) => {
          spoken.push(text);
          h.onStart();
          h.onEnd();
        },
        cancel: () => undefined,
      },
    }),
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
    onAutoEndCall: () => {
      autoEndCount += 1;
      timedController.endSession();
    },
  });
  timedController.startSession();
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(autoEndCount, 1);
  assert.strictEqual(timedController.isActive(), false);
  assert.ok(spoken.some((text) => /maximum length/i.test(text)));
});

test('handleBargeIn resets endedBySilence flag and repeated endSession calls are idempotent', async () => {
  let latestHandlers: Parameters<RecognitionSupervisorCallbacks['createRecognition']>[0] | null = null;
  let holdGoodbye: (() => void) | null = null;
  let autoEndCount = 0;

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => {
      latestHandlers = h;
      return {
        start: () => h.onStart(),
        stop: () => h.onEnd(),
        abort: () => undefined,
      };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    silenceCheckInMs: 35,
    silenceHangupMs: 35,
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (text, h) => {
          h.onStart();
          if (/close this call/i.test(text)) {
            holdGoodbye = h.onEnd;
          } else {
            h.onEnd();
          }
        },
        cancel: () => undefined,
      },
    }),
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
    onAutoEndCall: () => {
      autoEndCount += 1;
    },
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 100));
  assert.strictEqual(typeof holdGoodbye, 'function');
  // Customer speaks right as goodbye is speaking -> barge-in clears endedBySilence!
  latestHandlers!.onInterimTranscript('Wait I am still here');
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(controller.exportCallSnapshot().endedBySilence, false);
  assert.strictEqual(autoEndCount, 0);

  // Repeated manual endSession calls are clean and idempotent
  controller.endSession();
  controller.endSession();
  assert.strictEqual(controller.isActive(), false);
  assert.strictEqual(autoEndCount, 0);
});

test('Explicit customer goodbye waits for full spoken farewell before auto-ending and saving once', async () => {
  assert.strictEqual(isExplicitCustomerGoodbye('Thanks, bye!'), true);
  assert.strictEqual(isExplicitCustomerGoodbye('I want to buy a serum'), false);
  assert.strictEqual(isExplicitCustomerGoodbye('Wait bye I have a question?'), false);
  assert.strictEqual(isExplicitCustomerGoodbye('Bye, cancel my order ORD-103'), false);

  let holdFarewellEnd: (() => void) | null = null;
  let endedCount = 0;

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    silenceCheckInMs: 40,
    silenceHangupMs: 40,
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (text, h) => {
          h.onStart();
          if (text.includes('Thank you for calling Aura Skincare')) {
            holdFarewellEnd = h.onEnd;
          } else {
            h.onEnd();
          }
        },
        cancel: () => undefined,
      },
    }),
    fetchImpl: async () =>
      Response.json({
        ok: true,
        reply: 'Thank you for calling Aura Skincare. Have a wonderful day!',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 30,
      }),
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
    onAutoEndCall: () => {
      endedCount += 1;
      controller.endSession();
    },
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));
  await controller.handleFinalTranscript('Thank you, bye!', 100);

  // Must NOT cut off or end while farewell TTS is still speaking
  assert.strictEqual(endedCount, 0);
  assert.strictEqual(controller.isActive(), true);
  assert.strictEqual(typeof holdFarewellEnd, 'function');

  // Finish spoken farewell -> ends automatically once with endedBySilence=false
  (holdFarewellEnd as (() => void) | null)?.();
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(endedCount, 1);
  assert.strictEqual(controller.isActive(), false);
  const snap = controller.exportCallSnapshot();
  assert.strictEqual(snap.endedBySilence, false);
  assert.strictEqual(snap.transcript.some((m) => m.speaker === 'customer' && m.text === 'Thank you, bye!'), true);
});

test('CALL-0004 silent call blocks delayed speaker echo (>900ms), keeps silence timer clean, and preserves real speech', async () => {
  let latestHandlers: Parameters<RecognitionSupervisorCallbacks['createRecognition']>[0] | null = null;
  let fakeNow = 1_000;
  let apiCalls = 0;
  let autoEndCount = 0;
  let holdSpeakingEnd: (() => void) | null = null;
  const postedMessages: string[] = [];

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 5,
    settleMs: 10,
    maxWaitMs: 30,
    nowMs: () => fakeNow,
    createRecognition: (h) => {
      latestHandlers = h;
      return {
        start: () => h.onStart(),
        stop: () => h.onEnd(),
        abort: () => undefined,
      };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: (text, speechEndAt) => {
      void controller.handleFinalTranscript(text, speechEndAt);
    },
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    silenceCheckInMs: 120,
    silenceHangupMs: 120,
    nowMs: () => fakeNow,
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (text, h) => {
          h.onStart();
          if (text.includes('anything specific')) {
            holdSpeakingEnd = h.onEnd;
          } else {
            h.onEnd();
          }
        },
        cancel: () => undefined,
      },
    }),
    fetchImpl: async (_input, init) => {
      apiCalls += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as { message: string };
      postedMessages.push(body.message);
      return Response.json({
        ok: true,
        reply: "Is there anything specific you'd like to check on today?",
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 20,
      });
    },
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
    onAutoEndCall: () => {
      autoEndCount += 1;
      controller.endSession();
    },
  });

  // Scenario A: completely silent caller with delayed speaker echo after greeting & stray 1-word artifact
  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));

  // Stray 1-word noise + delayed speaker echo 1,500ms after greeting ended (well past old 900ms window!)
  fakeNow += 1_500;
  latestHandlers!.onInterimTranscript('uh');
  latestHandlers!.onFinalTranscript('uh');
  fakeNow += 400;
  latestHandlers!.onInterimTranscript('How did I help you today');
  latestHandlers!.onFinalTranscript('How did I help you today');

  // Wait for silence check-in + goodbye (240ms + headroom); fakeNow stays inside real wall clock
  await new Promise((r) => setTimeout(r, 340));
  assert.strictEqual(apiCalls, 0);
  assert.strictEqual(autoEndCount, 1);

  const silentSnap = controller.exportCallSnapshot();
  assert.strictEqual(silentSnap.endedBySilence, true);
  assert.strictEqual(
    silentSnap.transcript.filter((m) => m.speaker === 'customer').length,
    0,
  );
  const silentRecord = buildStructuredCallRecord({ existingRecords: [], source: silentSnap });
  assert.strictEqual(silentRecord.customer_intent, 'GENERAL_INQUIRY');
  assert.strictEqual(silentRecord.resolution_status, 'UNRESOLVED');
  assert.strictEqual(silentRecord.ended_by_silence, true);
  assert.match(silentRecord.call_summary, /Caller remained silent/i);

  // Scenario B: genuine customer speech inside 4000ms window + genuine mid-TTS barge-in still work!
  apiCalls = 0;
  autoEndCount = 0;
  fakeNow = 10_000;
  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));

  // Customer responds genuinely 1,500ms after greeting ends
  fakeNow += 1_500;
  latestHandlers!.onFinalTranscript('Can you check my order');
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(apiCalls, 1);
  assert.strictEqual(postedMessages[0], 'Can you check my order');
  assert.strictEqual(supervisor.isSpeakingForBargeIn(), true);

  // While Aria is still speaking "...anything specific...", garbled echo must NOT interrupt,
  // whereas a genuine customer interruption DOES cut her off and reach Gemini.
  latestHandlers!.onInterimTranscript('This is something specific');
  assert.strictEqual(supervisor.isSpeakingForBargeIn(), true);
  assert.strictEqual(typeof holdSpeakingEnd, 'function');

  latestHandlers!.onInterimTranscript('Wait what is the shipping charge');
  assert.strictEqual(supervisor.isSpeakingForBargeIn(), false);
  latestHandlers!.onFinalTranscript('Wait what is the shipping charge');
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(apiCalls, 2);
  assert.strictEqual(postedMessages[1], 'wait what is the shipping charge');
  controller.endSession();
});

test('Confirmed Issue #1 regression: unconfirmed interim partials after check-in cannot repeat silence check-in; final speech & barge-in do reset cleanly', async () => {
  let latestHandlers: Parameters<RecognitionSupervisorCallbacks['createRecognition']>[0] | null = null;
  const spoken: string[] = [];
  let autoEndCount = 0;

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 5,
    settleMs: 10,
    maxWaitMs: 30,
    createRecognition: (h) => {
      latestHandlers = h;
      return {
        start: () => h.onStart(),
        stop: () => h.onEnd(),
        abort: () => undefined,
      };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: (text, speechEndAt) => {
      void controller.handleFinalTranscript(text, speechEndAt);
    },
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    silenceCheckInMs: 45,
    silenceHangupMs: 45,
    getVoiceSettings: () => ({
      speed: 1.1,
      tone: 'Friendly',
      replyLength: 'Short',
      language: 'Hinglish',
      preferredVoiceName: '',
      customInstructions: '',
    }),
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (text, h) => {
          spoken.push(text);
          h.onStart();
          h.onEnd();
        },
        cancel: () => undefined,
      },
    }),
    fetchImpl: async () =>
      Response.json({
        ok: true,
        reply: 'Theek hai, main check karti hoon.',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 15,
      }),
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
    onAutoEndCall: () => {
      autoEndCount += 1;
      controller.endSession();
    },
  });

  // 1. Check-in fires once, then an unconfirmed transient interim fragment arrives with no final result ->
  //    must NOT repeat "Kya aap mujhe sun pa rahe hain?" again; proceeds once to goodbye!
  controller.startSession();
  await new Promise((r) => setTimeout(r, 65));
  assert.strictEqual(spoken.filter((t) => t.includes('Kya aap mujhe sun pa rahe hain?')).length, 1);

  latestHandlers!.onInterimTranscript('noise partial');
  await new Promise((r) => setTimeout(r, 65));
  assert.strictEqual(
    spoken.filter((t) => t.includes('Kya aap mujhe sun pa rahe hain?')).length,
    1,
    'Unconfirmed interim transcript must not cause repeated check-in prompts',
  );
  assert.strictEqual(spoken.filter((t) => t.includes('call band kar rahi hoon')).length, 1);
  assert.strictEqual(autoEndCount, 1);

  // 2. Confirmed customer final response ("7345") after check-in DOES reset silence lifecycle cleanly!
  spoken.length = 0;
  autoEndCount = 0;
  controller.startSession();
  await new Promise((r) => setTimeout(r, 65));
  assert.strictEqual(spoken.filter((t) => t.includes('Kya aap mujhe sun pa rahe hain?')).length, 1);

  latestHandlers!.onFinalTranscript('7345');
  await new Promise((r) => setTimeout(r, 40));
  assert.strictEqual(autoEndCount, 0);
  // After remaining silent again past check-in period, a fresh check-in (2nd cycle after real turn) fires
  await new Promise((r) => setTimeout(r, 60));
  assert.strictEqual(spoken.filter((t) => t.includes('Kya aap mujhe sun pa rahe hain?')).length, 2);
  controller.endSession();
});

test('Speed sweep 0.7x to 1.3x applies exact rate mid-call across every reply and preview without cutoff', async () => {
  let activeSpeed = 1.1;
  const recordedRates: Array<{ speedAtSpeak: number; previewRate?: number }> = [];

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getVoiceSettings: () => ({
      speed: activeSpeed,
      tone: 'Friendly',
      replyLength: 'Short',
      language: 'English',
      preferredVoiceName: '',
      customInstructions: '',
    }),
    getTtsDriverForText: () => {
      const captured = activeSpeed;
      return {
        rate: captured,
        warning: null,
        driver: {
          speakChunk: (_text, h) => {
            recordedRates.push({ speedAtSpeak: captured });
            h.onStart();
            h.onEnd();
          },
          cancel: () => undefined,
        },
      };
    },
    fetchImpl: async () =>
      Response.json({
        ok: true,
        reply: 'Shipping is free on orders above ₹499. Delivery takes 3–5 business days.',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 20,
      }),
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));

  for (const targetSpeed of [0.7, 0.9, 1.1, 1.3]) {
    activeSpeed = targetSpeed;
    await controller.handleFinalTranscript(`Check speed ${targetSpeed}`, 100);
    await new Promise((r) => setTimeout(r, 15));
  }

  assert.strictEqual(
    recordedRates.map((r) => r.speedAtSpeak).length,
    5,
  );
  assert.deepStrictEqual(
    recordedRates.map((r) => r.speedAtSpeak),
    [1.1, 0.7, 0.9, 1.1, 1.3],
  );
  assert.ok(computeWatchdogMs('A'.repeat(120), 0.7) > computeWatchdogMs('A'.repeat(120), 1.3));
  controller.endSession();
});

test('Auto-detect triggers onAutoDetectLanguageChange strictly when returning to Listening after Hindi reply', async () => {
  const autoLangEvents: string[] = [];

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => ({
      start: () => h.onStart(),
      stop: () => h.onEnd(),
      abort: () => undefined,
    }),
    onListeningChange: () => undefined,
    onFinalTranscript: () => undefined,
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  const controller = new VoiceConversationController({
    supervisor,
    resumeDelayMs: 5,
    getVoiceSettings: () => ({
      speed: 1.1,
      tone: 'Friendly',
      replyLength: 'Short',
      language: 'Auto-detect',
      preferredVoiceName: '',
      customInstructions: '',
    }),
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (_text, h) => {
          h.onStart();
          h.onEnd();
        },
        cancel: () => undefined,
      },
    }),
    fetchImpl: async () =>
      Response.json({
        ok: true,
        reply: 'आपका ऑर्डर प्रोसेसिंग में है।',
        detectedLanguage: 'Hindi',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 25,
      }),
    onAutoDetectLanguageChange: (lang) => {
      autoLangEvents.push(lang);
    },
    onStatusChange: () => undefined,
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));
  assert.deepStrictEqual(autoLangEvents, ['English']);

  await controller.handleFinalTranscript('मेरा ऑर्डर कहाँ है', 100);
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(autoLangEvents[autoLangEvents.length - 1], 'Hindi');
  controller.endSession();
});

test('Orphaned interim handling rejects noise and 2-word fragments, clears stale UI, recovers substantive speech without duplicates across restarts, and keeps final path intact', async () => {
  let latestHandlers: {
    onStart: () => void;
    onFinalTranscript: (transcript: string) => void;
    onInterimTranscript: (transcript: string) => void;
    onEnd: () => void;
  } | null = null;
  const flushed: string[] = [];
  const interimHistory: string[] = [];

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 5,
    settleMs: 15,
    maxWaitMs: 60,
    stalledInterimMs: 40,
    createRecognition: (h) => {
      latestHandlers = h;
      return {
        start: () => h.onStart(),
        stop: () => h.onEnd(),
        abort: () => undefined,
      };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: (text) => flushed.push(text),
    onInterimTranscript: (text) => interimHistory.push(text),
    onMicStatus: () => undefined,
  });

  supervisor.startCallListening();

  // 1. Single-word filler / noise interim -> NOT submitted, cleared cleanly on stalled timeout & onEnd
  latestHandlers!.onInterimTranscript('uh');
  await new Promise((r) => setTimeout(r, 55));
  assert.strictEqual(flushed.length, 0);
  assert.strictEqual(interimHistory[interimHistory.length - 1], '');

  // 2. Incomplete 2-word fragment "Mera order" -> NOT promoted when onEnd fires; UI display cleared cleanly
  latestHandlers!.onInterimTranscript('Mera order');
  latestHandlers!.onEnd();
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(flushed.length, 0);
  assert.strictEqual(interimHistory[interimHistory.length - 1], '');

  // 3. Substantive >= 3-word phrase promoted cleanly on premature onEnd, cleared from UI, and NOT duplicated across restart/late identical events
  latestHandlers!.onInterimTranscript('Where is my order 103');
  latestHandlers!.onEnd();
  await new Promise((r) => setTimeout(r, 30));
  assert.deepStrictEqual(flushed, ['Where is my order 103']);
  assert.strictEqual(interimHistory[interimHistory.length - 1], '');

  // Restarted instance repeating same phrase (either interim or delayed final before turn transition) must NOT duplicate
  latestHandlers!.onInterimTranscript('Where is my order 103');
  latestHandlers!.onEnd();
  latestHandlers!.onFinalTranscript('Where is my order 103');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepStrictEqual(flushed, ['Where is my order 103']);

  // Next turn (after setThinking cycle) normal finalized path works identically for both 2-word and full phrases
  supervisor.setThinking(true);
  supervisor.setThinking(false);
  latestHandlers!.onFinalTranscript('Mera order');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepStrictEqual(flushed, ['Where is my order 103', 'Mera order']);

  supervisor.stopAll();
});

test('resolveInitialSttLang starts Hinglish and Hindi in hi-IN while keeping English and Auto-detect in en-IN', () => {
  assert.strictEqual(resolveInitialSttLang('Hinglish'), 'hi-IN');
  assert.strictEqual(resolveInitialSttLang('Hindi'), 'hi-IN');
  assert.strictEqual(resolveInitialSttLang('English'), 'en-IN');
  assert.strictEqual(resolveInitialSttLang('Auto-detect'), 'en-IN');
});

test('extractTrailingOverlapResidual removes boundary overlap without stripping non-overlapping speech', () => {
  assert.strictEqual(
    extractTrailingOverlapResidual('Mera order', 'Mera order kaha hai'),
    'kaha hai',
  );
  assert.strictEqual(
    extractTrailingOverlapResidual('Mera order', 'order kaha hai?'),
    'kaha hai?',
  );
  assert.strictEqual(
    extractTrailingOverlapResidual('Mera order', 'Mera order'),
    '',
  );
  assert.strictEqual(
    extractTrailingOverlapResidual('Check my order', '105 please'),
    '105 please',
  );
});

test('Partial isFinal defers while trailing interim is active and merges overlap cleanly on settle or onEnd without duplicate submissions', async () => {
  let latestHandlers: {
    onStart: () => void;
    onFinalTranscript: (transcript: string) => void;
    onInterimTranscript: (transcript: string) => void;
    onEnd: () => void;
  } | null = null;
  const flushed: string[] = [];
  const interimHistory: string[] = [];

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 5,
    settleMs: 30,
    maxWaitMs: 300,
    stalledInterimMs: 100,
    createRecognition: (h) => {
      latestHandlers = h;
      return {
        start: () => h.onStart(),
        stop: () => h.onEnd(),
        abort: () => undefined,
      };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: (text) => flushed.push(text),
    onInterimTranscript: (text) => interimHistory.push(text),
    onMicStatus: () => undefined,
  });

  supervisor.startCallListening();

  // Case 1 (isFinal + trailing interim + late isFinal completion):
  // Chrome finalizes "Mera order" early while user is still finishing "kaha hai?"
  latestHandlers!.onFinalTranscript('Mera order');
  latestHandlers!.onInterimTranscript('Mera order kaha');
  // At 35 ms (> normal settleMs 30 ms), premature submission must be deferred because interim is active
  await new Promise((r) => setTimeout(r, 35));
  assert.strictEqual(flushed.length, 0);

  latestHandlers!.onFinalTranscript('kaha hai?');
  await new Promise((r) => setTimeout(r, 45));
  assert.deepStrictEqual(flushed, ['Mera order kaha hai?']);

  // Case 2 (isFinal + trailing cumulative interim + premature onEnd + restart duplicate suppression):
  supervisor.setThinking(true);
  supervisor.setThinking(false);
  latestHandlers!.onFinalTranscript('Mera order');
  latestHandlers!.onInterimTranscript('Mera order kaha hai');
  latestHandlers!.onEnd();

  // Wait past restart (5 ms) and verify restarted instance repeating full phrase does NOT duplicate
  await new Promise((r) => setTimeout(r, 15));
  latestHandlers!.onInterimTranscript('Mera order kaha hai');
  latestHandlers!.onFinalTranscript('kaha hai');
  await new Promise((r) => setTimeout(r, 45));
  assert.deepStrictEqual(flushed, ['Mera order kaha hai?', 'Mera order kaha hai']);
  assert.strictEqual(interimHistory[interimHistory.length - 1], '');

  // Case 3 (isFinal + trailing filler noise does not stall or pollute, and unfinalized substantive trailing merges on settle fallback):
  supervisor.setThinking(true);
  supervisor.setThinking(false);
  latestHandlers!.onFinalTranscript('Order 105');
  latestHandlers!.onInterimTranscript('uh');
  await new Promise((r) => setTimeout(r, 45));
  assert.deepStrictEqual(flushed, [
    'Mera order kaha hai?',
    'Mera order kaha hai',
    'Order 105',
  ]);

  supervisor.setThinking(true);
  supervisor.setThinking(false);
  latestHandlers!.onFinalTranscript('Mera order');
  latestHandlers!.onInterimTranscript('Mera order kab milega');
  await new Promise((r) => setTimeout(r, 70));
  assert.deepStrictEqual(flushed, [
    'Mera order kaha hai?',
    'Mera order kaha hai',
    'Order 105',
    'Mera order kab milega',
  ]);

  supervisor.stopAll();
});

test('Auto-detect switchRecognitionLanguage keeps post-TTS echo guard, post-barge-in echo is dropped, and typed session closes cleanly at max turns', async () => {
  let latestHandlers: {
    onStart: () => void;
    onError: (code: string) => void;
    onEnd: () => void;
    onInterimTranscript: (t: string, alts?: string[]) => void;
    onFinalTranscript: (t: string, alts?: string[]) => void;
  } | null = null;
  let now = 5_000;
  const flushed: string[] = [];

  const supervisor = new RecognitionSupervisor({
    createRecognition: (h) => {
      latestHandlers = h;
      return {
        start: () => h.onStart(),
        stop: () => h.onEnd(),
        abort: () => h.onEnd(),
      };
    },
    onListeningChange: () => {},
    onInterimTranscript: () => {},
    onFinalTranscript: (text) => flushed.push(text),
    onMicStatus: () => {},
    settleMs: 10,
    nowMs: () => now,
  });

  // 1. switchRecognitionLanguage right after TTS preserves 4s post-TTS echo filter
  supervisor.startCallListening({ startPaused: false });
  supervisor.beginSpeaking('Aura Skincare mein shipping free hai orders above 499 par.');
  supervisor.finishSpeakingNormally('Aura Skincare mein shipping free hai orders above 499 par.');
  supervisor.switchRecognitionLanguage();
  now += 200;
  latestHandlers!.onFinalTranscript('Aura Skincare mein shipping free hai');
  await new Promise((r) => setTimeout(r, 25));
  assert.deepStrictEqual(flushed, []);

  // 2. Trailing pure echo in onFinalTranscript after interim barge-in is dropped
  now += 5_000;
  supervisor.beginSpeaking('Your Vitamin C Serum is currently out for delivery with BlueDart.');
  latestHandlers!.onInterimTranscript('top', ['stop']);
  latestHandlers!.onFinalTranscript('currently out for delivery with BlueDart');
  await new Promise((r) => setTimeout(r, 25));
  assert.deepStrictEqual(flushed, []);
  supervisor.stopAll();

  // 3. Typed session reaching maxTurnsPerCall triggers onAutoEndCall instead of hanging
  let autoEnded = 0;
  const typedSupervisor = new RecognitionSupervisor({
    createRecognition: () => ({ start: () => {}, stop: () => {}, abort: () => {} }),
    onListeningChange: () => {},
    onInterimTranscript: () => {},
    onFinalTranscript: () => {},
    onMicStatus: () => {},
  });
  const controller = new VoiceConversationController({
    supervisor: typedSupervisor,
    getTtsDriverForText: () => ({ driver: null, rate: 1.1, warning: null }),
    fetchImpl: async () =>
      Response.json({
        ok: true,
        reply: 'Shipping is free above ₹499.',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 5,
        modelCalls: 1,
        toolLatencyMs: 0,
        toolsUsed: [],
        verifiedOrderId: null,
        cancelledOrderId: null,
        pendingCancelOrderId: null,
        handoff: null,
        detectedLanguage: 'English',
        sessionToken: 'tok-typed',
      }),
    maxTurnsPerCall: 1,
    onAutoEndCall: () => {
      autoEnded += 1;
    },
    onStatusChange: () => {},
    onMessagesChange: () => {},
    onError: () => {},
    onWarning: () => {},
    onLatencyUpdate: () => {},
    onSessionMetaChange: () => {},
  });

  controller.startSession({ voiceEnabled: false });
  await controller.handleFinalTranscript('Turn 1 question', 100);
  await controller.handleFinalTranscript('Turn 2 past cap', 200);
  assert.strictEqual(autoEnded, 1);
  controller.endSession();
});
