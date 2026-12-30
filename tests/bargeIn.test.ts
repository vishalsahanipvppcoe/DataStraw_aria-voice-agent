import test from 'node:test';
import assert from 'node:assert/strict';
import {
  interruption,
  isPostTtsTailEcho,
  tokenizeBargeInWords,
} from '../src/speech/bargeInFilter.ts';
import {
  RecognitionSupervisor,
  VoiceConversationController,
  type RecognitionInstanceLike,
} from '../src/call/voiceLoop.ts';

test('interruption strips Aria words first and triggers on stop words or 3+ fresh words', () => {
  const reply =
    'Standard delivery for our Aura Skincare orders typically takes three to five business days.';

  // Pure echo and short non-stop noise return null
  assert.strictEqual(interruption('standard delivery for aura skincare', reply), null);
  assert.strictEqual(interruption('uh hmm', reply), null);
  assert.strictEqual(interruption('hello', "Hello! I'm Aria from Aura Skincare support."), null);
  assert.strictEqual(interruption('aria', "Hello! I'm Aria from Aura Skincare support."), null);

  // Stop words interrupt in 1 word (even if prefixed by Aria's echoed words)
  assert.strictEqual(interruption('stop', reply), 'stop');
  assert.strictEqual(interruption('three to five business days Stop', reply), 'stop');
  assert.strictEqual(interruption('Ruko', reply), 'ruko');
  assert.strictEqual(interruption('रुको!', reply), 'रुको');
  assert.strictEqual(interruption('रुकिए', reply), 'रुकिए');
  assert.strictEqual(interruption('बस', reply), 'बस');

  // Cue word literally spoken by Aria is stripped unless customer adds new stop/fresh words
  assert.strictEqual(interruption('please wait a second', 'Please wait a second while I check.'), null);

  // 3+ fresh words interrupt cleanly and return from the first fresh word onwards
  assert.strictEqual(
    interruption('business days Wait, what is the shipping charge?', reply),
    'wait what is the shipping charge',
  );
  assert.strictEqual(
    interruption('three to five please cancel order 103', reply),
    'please cancel order 103',
  );

  // Tag artifacts like </S> are stripped before counting words
  assert.deepStrictEqual(tokenizeBargeInWords('And I just stopped </S>'), [
    'and',
    'i',
    'just',
    'stopped',
  ]);
});

test('isPostTtsTailEcho drops garbled tail echo with </S> while never dropping yes, no, or digits', () => {
  const justSpoken = 'I am listening and I can stop right there. How would you like me to help you?';

  assert.strictEqual(isPostTtsTailEcho('Yes', justSpoken), false);
  assert.strictEqual(isPostTtsTailEcho('No', justSpoken), false);
  assert.strictEqual(isPostTtsTailEcho('yes please', justSpoken), false);
  assert.strictEqual(isPostTtsTailEcho('1177', justSpoken), false);
  assert.strictEqual(isPostTtsTailEcho('order 103', justSpoken), false);

  // Garbled Chrome speaker tail from live test (18:46:45)
  assert.strictEqual(isPostTtsTailEcho('And I just stopped right there </S>', justSpoken), true);
  assert.strictEqual(isPostTtsTailEcho('please how would you', justSpoken), true);
});

test('VoiceConversationController keeps one recognition instance across Thinking -> Speaking and preserves interrupting words + following chunks', async () => {
  let latestHandlers: {
    onStart: () => void;
    onSpeechEnd: () => void;
    onFinalTranscript: (transcript: string) => void;
    onInterimTranscript: (transcript: string) => void;
    onError: (errorCode: string) => void;
    onEnd: () => void;
  } | null = null;
  let createCount = 0;
  let ttsCancelCount = 0;
  let holdReplyEnd: (() => void) | null = null;
  const postedMessages: string[] = [];

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 5,
    settleMs: 15,
    maxWaitMs: 60,
    createRecognition: (h) => {
      createCount += 1;
      latestHandlers = h;
      const inst: RecognitionInstanceLike = {
        start: () => h.onStart(),
        stop: () => h.onEnd(),
        abort: () => undefined,
      };
      return inst;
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
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (chunkText, handlers) => {
          handlers.onStart();
          if (chunkText.includes('Hello!')) {
            handlers.onEnd();
          } else {
            holdReplyEnd = handlers.onEnd;
          }
        },
        cancel: () => {
          ttsCancelCount += 1;
        },
      },
    }),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { message: string };
      postedMessages.push(body.message);
      if (postedMessages.length === 1) {
        return Response.json({
          ok: true,
          reply:
            'Standard delivery for our Aura Skincare orders typically takes three to five business days.',
          model: 'gemini-3.1-flash-lite',
          fallbackUsed: false,
          serverLatencyMs: 40,
        });
      }
      return Response.json({
        ok: true,
        reply: 'Shipping is free on orders of 499 rupees and above.',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 35,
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
  const initialCount = createCount;

  // Turn 1 goes Thinking -> Speaking WITHOUT destroying/recreating the recognition instance
  await controller.handleFinalTranscript('Delivery time?', 100);
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(createCount, initialCount);
  assert.strictEqual(supervisor.isSpeakingForBargeIn(), true);

  // Echo during Speaking does NOT interrupt
  latestHandlers!.onInterimTranscript('three to five business days');
  assert.strictEqual(ttsCancelCount, 0);

  // Interim interruption strips echoed prefix, cancels TTS immediately, and preserves following words
  latestHandlers!.onInterimTranscript('business days Wait');
  assert.strictEqual(ttsCancelCount, 1);
  assert.strictEqual(supervisor.isSpeakingForBargeIn(), false);

  latestHandlers!.onFinalTranscript('business days Wait');
  latestHandlers!.onFinalTranscript('what is the shipping charge');
  await new Promise((r) => setTimeout(r, 40));

  assert.strictEqual(postedMessages.length, 2);
  assert.strictEqual(postedMessages[1], 'wait what is the shipping charge');

  if (holdReplyEnd) {
    (holdReplyEnd as () => void)();
  }
  controller.endSession();
});

test('RecognitionSupervisor ignores stale events from superseded recognition instances', async () => {
  const capturedHandlers: Array<{
    onStart: () => void;
    onFinalTranscript: (transcript: string) => void;
    onError: (code: string) => void;
    onEnd: () => void;
  }> = [];
  const finals: string[] = [];

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 5,
    settleMs: 10,
    createRecognition: (h) => {
      capturedHandlers.push(h);
      return {
        start: () => h.onStart(),
        stop: () => undefined, // simulate delayed async onend on old instance
        abort: () => undefined,
      };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: (text) => finals.push(text),
    onInterimTranscript: () => undefined,
    onMicStatus: () => undefined,
  });

  supervisor.startCallListening();
  assert.strictEqual(capturedHandlers.length, 1);

  // Switch language creates a second instance while old instance has not emitted onEnd yet
  supervisor.switchRecognitionLanguage();
  assert.strictEqual(capturedHandlers.length, 2);
  assert.strictEqual(supervisor.isRecognitionRunning(), true);

  // Late events from superseded instance #1 must be ignored completely
  capturedHandlers[0].onFinalTranscript('stale text');
  capturedHandlers[0].onEnd();
  await new Promise((r) => setTimeout(r, 25));

  assert.strictEqual(finals.length, 0);
  assert.strictEqual(supervisor.isRecognitionRunning(), true);
  supervisor.stopAll();
});
