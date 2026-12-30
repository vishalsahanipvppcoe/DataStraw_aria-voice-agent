import test from 'node:test';
import assert from 'node:assert/strict';
import {
  interruption,
  isPostTtsTailEcho,
  normalizeEchoStem,
  tokenizeBargeInWords,
} from '../src/speech/bargeInFilter.ts';
import {
  RecognitionSupervisor,
  VoiceConversationController,
  type RecognitionInstanceLike,
} from '../src/call/voiceLoop.ts';

test('interruption returns actual residual words (stripping mixed echo) and normalizes English endings', () => {
  const reply =
    'Standard delivery for our Aura Skincare orders typically takes three to five business days.';

  // Pure echo and short non-cue fragments return null
  assert.strictEqual(interruption('standard delivery for aura skincare', reply), null);
  assert.strictEqual(interruption('uh hmm', reply), null);
  assert.strictEqual(interruption('hello', "Hello! I'm Aria from Aura Skincare support."), null);
  assert.strictEqual(interruption('aria', "Hello! I'm Aria from Aura Skincare support."), null);

  // Inflected forms like stopped ~ stop & orders ~ order are normalized for echo comparison
  assert.strictEqual(normalizeEchoStem('stopped'), normalizeEchoStem('stop'));
  assert.strictEqual(normalizeEchoStem('orders'), normalizeEchoStem('order'));
  assert.strictEqual(
    interruption('And I just stopped right there </S>', 'I am listening and I can stop right there.'),
    null,
  );

  // Mixed Aria echo AFTER an interruption word is stripped (not kept via all.slice)
  assert.strictEqual(
    interruption('three to five Wait, check business days ORD-101', reply),
    'wait check ord 101',
  );

  // Genuine customer words following an interruption cue are preserved in order
  assert.strictEqual(
    interruption('three to five business days Wait, what is the shipping charge?', reply),
    'wait what is the shipping charge',
  );

  // Explicit 1-word and 2-word interruption phrases & Hindi cues
  for (const [heard, expected] of [
    ['stop', 'stop'],
    ['wait', 'wait'],
    ['please stop', 'please stop'],
    ['wait now', 'wait now'],
    ['hold on', 'hold on'],
    ['Ruko', 'ruko'],
    ['रुको!', 'रुको'],
    ['रुकिए', 'रुकिए'],
    ['बस', 'बस'],
  ] as const) {
    assert.strictEqual(interruption(heard, reply), expected, `Expected "${heard}" to interrupt`);
  }

  // Noise & filler safeguard prevents 3+ non-substantive words from triggering false barge-in
  assert.strictEqual(interruption('uh um eh', reply), null);
  assert.strictEqual(interruption('hello aria uh hmm', reply), null);
  assert.strictEqual(interruption('a b c', reply), null);

  // Genuine multi-word interruption with 3+ substantive fresh words works cleanly
  assert.strictEqual(
    interruption('three to five please cancel order 103', reply),
    'please cancel order 103',
  );

  // Tag artifacts like </S> are stripped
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
        stop: () => undefined,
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
