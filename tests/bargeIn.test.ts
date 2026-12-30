import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BARGE_IN_CUE_WORDS,
  evaluateBargeInCandidate,
  isLikelyAriaEcho,
  isPostTtsTailEcho,
  tokenizeBargeInWords,
} from '../src/speech/bargeInFilter.ts';
import {
  RecognitionSupervisor,
  VoiceConversationController,
  type RecognitionInstanceLike,
} from '../src/call/voiceLoop.ts';

test('bargeInFilter accepts one-word interrupt cues across English, Hinglish, and Hindi while excluding hello and aria', () => {
  const ariaGreeting = "Hello! I'm Aria from Aura Skincare support. How can I help you today?";

  assert.strictEqual(BARGE_IN_CUE_WORDS.has('hello'), false);
  assert.strictEqual(BARGE_IN_CUE_WORDS.has('aria'), false);

  for (const cue of ['Stop', 'Wait', 'Ruko', 'बस', 'रुको!']) {
    const decision = evaluateBargeInCandidate(cue, ariaGreeting);
    assert.strictEqual(decision.shouldInterrupt, true, `Expected cue "${cue}" to interrupt`);
    assert.strictEqual(decision.reason, 'cue_word');
  }

  // Tokenization keeps Devanagari matras and order IDs intact
  assert.deepStrictEqual(tokenizeBargeInWords('रुको! Wait, check ORD-101.'), [
    'रुको',
    'wait',
    'check',
    'ord-101',
  ]);

  // "hello" and "aria" alone do NOT trigger cue barge-in
  assert.strictEqual(evaluateBargeInCandidate('hello', 'Some neutral reply').shouldInterrupt, false);
  assert.strictEqual(evaluateBargeInCandidate('aria', 'Some neutral reply').shouldInterrupt, false);
});

test('bargeInFilter applies echo check to cue words and rejects brief noise without blocking genuine speech', () => {
  const ariaWaitReply = 'Please wait a second while I check your Aura Skincare order ORD-103.';

  // Cue word literally present in Aria's active utterance is suppressed as possible echo
  const singleWaitEcho = evaluateBargeInCandidate('wait', ariaWaitReply);
  assert.strictEqual(singleWaitEcho.shouldInterrupt, false);
  assert.strictEqual(singleWaitEcho.reason, 'echo_rejected');

  // Genuine user interruption containing "Wait" + new words/order ID is NOT suppressed
  const waitWithOrder = evaluateBargeInCandidate('Wait, check ORD-101', ariaWaitReply);
  assert.strictEqual(waitWithOrder.shouldInterrupt, true);

  // Genuine speech repeating a common word ("order", "check") interrupts cleanly
  const checkOrder = evaluateBargeInCandidate('Check my order ORD-105', ariaWaitReply);
  assert.strictEqual(checkOrder.shouldInterrupt, true);

  // Brief noise / single stray tokens rejected
  for (const noise of ['', '...', 'uh', 'hmm', 'um eh', 'ok']) {
    const decision = evaluateBargeInCandidate(noise, ariaWaitReply);
    assert.strictEqual(decision.shouldInterrupt, false, `Expected noise "${noise}" to be rejected`);
  }

  // Speaker echo fragments (including 1 garbled word like Task 1.5 "accord") rejected
  assert.strictEqual(isLikelyAriaEcho('Aura Skincare order', ariaWaitReply).isEcho, true);
  assert.strictEqual(
    isLikelyAriaEcho('your order accord', 'Let me check your order ORD-103.').isEcho,
    true,
  );

  // Stop-words-only fallback rejects multi-word non-cue speech while keeping cue words
  assert.strictEqual(
    evaluateBargeInCandidate('Cancel my order', ariaWaitReply, 'stop_words_only').shouldInterrupt,
    false,
  );
  assert.strictEqual(
    evaluateBargeInCandidate('Ruko', ariaWaitReply, 'stop_words_only').shouldInterrupt,
    true,
  );
});

test('isPostTtsTailEcho drops multi-word speaker tail echoes while keeping 1-word yes/no answers', () => {
  const ariaPrompt = 'Should I cancel ORD-103 for you? Please say yes or no.';

  assert.strictEqual(isPostTtsTailEcho('Yes', ariaPrompt), false);
  assert.strictEqual(isPostTtsTailEcho('no', ariaPrompt), false);
  assert.strictEqual(isPostTtsTailEcho('1177', ariaPrompt), false);
  assert.strictEqual(isPostTtsTailEcho('please say yes or', ariaPrompt), true);
});

test('VoiceConversationController interrupts TTS on genuine barge-in, rejects noise/echo, and preserves interrupting words for next turn', async () => {
  let latestHandlers: {
    onStart: () => void;
    onSpeechEnd: () => void;
    onFinalTranscript: (transcript: string) => void;
    onInterimTranscript: (transcript: string) => void;
    onError: (errorCode: string) => void;
    onEnd: () => void;
  } | null = null;

  let ttsCancelCount = 0;
  let holdSecondReplyCallback: (() => void) | null = null;
  const postedUserMessages: string[] = [];
  const statuses: string[] = [];

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 5,
    settleMs: 15,
    maxWaitMs: 60,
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
            // Greeting completes immediately
            handlers.onEnd();
          } else {
            // First reply stays Speaking until customer interrupts or test completes it
            holdSecondReplyCallback = handlers.onEnd;
          }
        },
        cancel: () => {
          ttsCancelCount += 1;
        },
      },
    }),
    fetchImpl: async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { message: string };
      postedUserMessages.push(body.message);
      if (postedUserMessages.length === 1) {
        return Response.json({
          ok: true,
          reply: 'Aura Skincare offers free shipping on orders above 499 rupees across India.',
          model: 'gemini-3.1-flash-lite',
          fallbackUsed: false,
          serverLatencyMs: 60,
        });
      }
      return Response.json({
        ok: true,
        reply: 'Please share the last 4 digits of your phone number for ORD-101.',
        model: 'gemini-3.1-flash-lite',
        fallbackUsed: false,
        serverLatencyMs: 55,
      });
    },
    onStatusChange: (s) => {
      statuses.push(s);
    },
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 20));
  assert.strictEqual(supervisor.isRecognitionRunning(), true);

  // Trigger Turn 1 reply and leave it in Speaking
  await controller.handleFinalTranscript('What is shipping policy?', 100);
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(supervisor.isSpeakingForBargeIn(), true);

  // 1) Brief noise ("uh") and speaker echo ("Aura Skincare offers free") must NOT cancel TTS
  latestHandlers!.onInterimTranscript('uh');
  latestHandlers!.onFinalTranscript('uh');
  latestHandlers!.onInterimTranscript('Aura Skincare offers free');
  latestHandlers!.onFinalTranscript('Aura Skincare offers free');
  await new Promise((r) => setTimeout(r, 25));
  assert.strictEqual(ttsCancelCount, 0);
  assert.strictEqual(supervisor.isSpeakingForBargeIn(), true);
  assert.strictEqual(postedUserMessages.length, 1);

  // 2) Genuine interruption ("Wait, check ORD-101") MUST cancel TTS immediately and preserve words for next turn
  latestHandlers!.onInterimTranscript('Wait, check ORD-101');
  assert.strictEqual(ttsCancelCount, 1);
  assert.strictEqual(supervisor.isSpeakingForBargeIn(), false);
  assert.strictEqual(statuses.at(-1), 'Listening');

  latestHandlers!.onFinalTranscript('Wait, check ORD-101');
  await new Promise((r) => setTimeout(r, 40));

  assert.strictEqual(postedUserMessages.length, 2);
  assert.strictEqual(postedUserMessages[1], 'Wait, check ORD-101');
  if (holdSecondReplyCallback) {
    (holdSecondReplyCallback as () => void)();
  }
  controller.endSession();
});
