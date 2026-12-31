import test from 'node:test';
import assert from 'node:assert/strict';
import {
  POST_TTS_ECHO_WINDOW_MS,
  interruption,
  isPostTtsNoiseOrSingleEchoToken,
  isPostTtsTailEcho,
  isPureStopCommand,
  matchSpeakingInterruption,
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

test('Stop-only utterances cancel TTS and return to Listening with no Gemini call, no reply, and untouched pending cancellation', async () => {
  for (const stopPhrase of ['stop', 'stop stop', 'wait', 'ruko', 'बस', 'रुको', 'रुको बस']) {
    assert.strictEqual(isPureStopCommand(stopPhrase), true, `Expected "${stopPhrase}" to be pure stop`);
  }
  assert.strictEqual(isPureStopCommand('Wait, what is the shipping charge?'), false);

  let latestHandlers: {
    onStart: () => void;
    onSpeechEnd: () => void;
    onFinalTranscript: (transcript: string) => void;
    onInterimTranscript: (transcript: string) => void;
    onError: (errorCode: string) => void;
    onEnd: () => void;
  } | null = null;
  let fetchCount = 0;
  let ttsCancelCount = 0;
  let ttsSpeakCount = 0;
  let latestStatus = 'Idle';
  const postedBodies: Array<{ message: string; sessionToken?: string }> = [];

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 5,
    settleMs: 15,
    maxWaitMs: 60,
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
    getTtsDriverForText: () => ({
      rate: 1.1,
      warning: null,
      driver: {
        speakChunk: (text, handlers) => {
          ttsSpeakCount += 1;
          handlers.onStart();
          if (text.includes('Hello!')) {
            handlers.onEnd();
          }
        },
        cancel: () => {
          ttsCancelCount += 1;
        },
      },
    }),
    fetchImpl: async (_input, init) => {
      fetchCount += 1;
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        message: string;
        sessionToken?: string;
      };
      postedBodies.push(body);
      if (fetchCount === 1) {
        return Response.json({
          ok: true,
          reply: 'Should I cancel ORD-103 for Green Tea Face Wash + Toner? Please confirm yes.',
          model: 'gemini-3.1-flash-lite',
          fallbackUsed: false,
          serverLatencyMs: 30,
          pendingCancelOrderId: 'ORD-103',
          sessionToken: 'pending-cancel-token-103',
        });
      }
      return Response.json({
        ok: true,
        reply: 'Done. Your order ORD-103 has been cancelled.',
        model: 'server-rule',
        fallbackUsed: false,
        serverLatencyMs: 12,
        cancelledOrderId: 'ORD-103',
        sessionToken: 'cancelled-token-103',
      });
    },
    onStatusChange: (status) => {
      latestStatus = status;
    },
    onMessagesChange: () => undefined,
    onError: () => undefined,
    onWarning: () => undefined,
    onLatencyUpdate: () => undefined,
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));

  // Turn 1 asks to confirm cancellation (sets pendingCancelOrderId sessionToken and enters Speaking)
  await controller.handleFinalTranscript('Cancel ORD-103', 100);
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(fetchCount, 1);
  assert.strictEqual(controller.getSessionToken(), 'pending-cancel-token-103');
  const speaksBeforeStop = ttsSpeakCount;

  // Customer interrupts with repeated stop words -> cancels speech, NO model call, NO reply, token intact
  latestHandlers!.onInterimTranscript('stop stop');
  latestHandlers!.onFinalTranscript('stop stop');
  await new Promise((r) => setTimeout(r, 35));

  assert.strictEqual(ttsCancelCount, 1);
  assert.strictEqual(fetchCount, 1);
  assert.strictEqual(ttsSpeakCount, speaksBeforeStop);
  assert.strictEqual(latestStatus, 'Listening');
  assert.strictEqual(controller.getSessionToken(), 'pending-cancel-token-103');

  // Calling stop directly during Listening also triggers zero model calls and keeps token intact
  await controller.handleFinalTranscript('रुको बस', 200);
  assert.strictEqual(fetchCount, 1);
  assert.strictEqual(latestStatus, 'Listening');
  assert.strictEqual(controller.getSessionToken(), 'pending-cancel-token-103');

  // Customer subsequently says "yes" -> original pendingCancelOrderId token is still preserved and passed to /api/chat
  await controller.handleFinalTranscript('yes', 300);
  assert.strictEqual(fetchCount, 2);
  assert.strictEqual(postedBodies[1].sessionToken, 'pending-cancel-token-103');
  controller.endSession();
});

test('Stop detection matches stopped & please stop, rejects top & stock, and restricts alternatives 2-3 to Aria Speaking only', async () => {
  const reply = 'Standard delivery for Aura Skincare takes three to five business days.';

  // 1. "stopped" and "please stop" cancel cleanly; "top" and "stock" do NOT
  assert.strictEqual(interruption('stopped', reply), 'stopped');
  assert.strictEqual(interruption('please stop', reply), 'please stop');
  assert.strictEqual(isPureStopCommand('stopped'), true);
  assert.strictEqual(isPureStopCommand('please stop'), true);

  assert.strictEqual(interruption('top', reply), null);
  assert.strictEqual(interruption('stock', reply), null);
  assert.strictEqual(isPureStopCommand('top'), false);
  assert.strictEqual(isPureStopCommand('stock'), false);

  // Alternatives only match stop commands while speaking (never general non-stop alt text)
  assert.strictEqual(matchSpeakingInterruption('top', ['stop'], reply), 'stop');
  assert.strictEqual(matchSpeakingInterruption('please top', ['please stop'], reply), 'please stop');
  assert.strictEqual(
    matchSpeakingInterruption('top', ['check my order 103'], reply),
    null,
  );

  // 2. End-to-end: alt[1] "stop" cancels while Speaking with top-1 "top" artifact dropped;
  // during normal Listening, alt[1] is NEVER used for turns or verification digits
  let latestHandlers: {
    onStart: () => void;
    onFinalTranscript: (transcript: string, alts?: readonly string[]) => void;
    onInterimTranscript: (transcript: string, alts?: readonly string[]) => void;
  } | null = null;
  let ttsCancelCount = 0;
  const postedMessages: string[] = [];

  const supervisor = new RecognitionSupervisor({
    restartDelayMs: 5,
    settleMs: 12,
    createRecognition: (h) => {
      latestHandlers = h;
      return { start: () => h.onStart(), stop: () => h.onEnd(), abort: () => undefined };
    },
    onListeningChange: () => undefined,
    onFinalTranscript: (t, ts) => {
      void controller.handleFinalTranscript(t, ts);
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
        speakChunk: (txt, h) => {
          h.onStart();
          if (txt.includes('Hello!')) {
            h.onEnd();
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
      return Response.json({
        ok: true,
        reply: 'Shipping is free above 499 rupees.',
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
  });

  controller.startSession();
  await new Promise((r) => setTimeout(r, 15));
  await controller.handleFinalTranscript('Delivery policy?', 100);
  await new Promise((r) => setTimeout(r, 15));
  assert.strictEqual(supervisor.isSpeakingForBargeIn(), true);

  // While Speaking: alt[0]="top" ignored on its own, alt[1]="stop" cancels TTS & drops trailing "top"
  latestHandlers!.onInterimTranscript('top', ['stop']);
  assert.strictEqual(ttsCancelCount, 1);
  assert.strictEqual(supervisor.isSpeakingForBargeIn(), false);
  latestHandlers!.onFinalTranscript('top', ['stop']);
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(postedMessages.length, 1);

  // While Listening (not Speaking): alternatives are completely ignored; only top-1 is used
  latestHandlers!.onFinalTranscript('1177', ['ORD-999']);
  await new Promise((r) => setTimeout(r, 30));
  assert.strictEqual(postedMessages.length, 2);
  assert.strictEqual(postedMessages[1], '1177');
  controller.endSession();
});

test('CALL-0004 regression: Aria echo phrases blocked during & post TTS while genuine speech still passes', () => {
  assert.strictEqual(POST_TTS_ECHO_WINDOW_MS, 4000);

  const greeting = "Hello! I'm Aria from Aura Skincare support. How can I help you today?";
  const specificReply = "Is there anything specific you'd like to check on today?";

  // 1. Both CALL-0004 echo transcripts must NOT trigger barge-in or pass post-TTS echo guard
  assert.strictEqual(interruption('How did I help you today', greeting), null);
  assert.strictEqual(isPostTtsTailEcho('How did I help you today', greeting), true);

  assert.strictEqual(interruption('This is something specific', specificReply), null);
  assert.strictEqual(isPostTtsTailEcho('This is something specific', specificReply), true);

  // Single-word echo/filler fragments should not reset silence timer inside guard window,
  // while single-word customer intent tokens like "cancel" are still accepted.
  assert.strictEqual(isPostTtsNoiseOrSingleEchoToken('today', greeting), true);
  assert.strictEqual(isPostTtsNoiseOrSingleEchoToken('uh', greeting), true);
  assert.strictEqual(isPostTtsNoiseOrSingleEchoToken('yes', greeting), false);
  assert.strictEqual(isPostTtsNoiseOrSingleEchoToken('stop', greeting), false);
  assert.strictEqual(isPostTtsNoiseOrSingleEchoToken('1177', greeting), false);
  assert.strictEqual(isPostTtsNoiseOrSingleEchoToken('cancel', greeting), false);

  // 2. Genuine customer speech within the 4000ms window and during Speaking must NEVER be dropped
  for (const genuine of [
    'Yes',
    'No',
    'Haan',
    'हाँ',
    'नहीं',
    '1177',
    'Order 103',
    'Where is my order',
    'Can you help me check my order',
    'What is your shipping policy',
    'Stop',
    'Please stop',
  ]) {
    assert.strictEqual(
      isPostTtsTailEcho(genuine, greeting),
      false,
      `Expected genuine post-TTS utterance "${genuine}" not to be treated as echo`,
    );
  }

  assert.strictEqual(
    interruption('How can I Wait what is the shipping charge', greeting),
    'wait what is the shipping charge',
  );
  // "Can" is stripped cleanly because "How can I..." appeared in Aria's greeting
  assert.strictEqual(
    interruption('Can you please check my order now', greeting),
    'please check my order now',
  );
});

test('Cross-script phonetic echo guard drops Devanagari echo of Roman Hinglish TTS while preserving real Hindi speech', () => {
  const hinglishAria = 'Maine aapka order check kar liya hai. Delivery teen din mein hogi.';

  // Chrome hi-IN STT hearing Aria's Roman Hinglish back as Devanagari echo is blocked
  assert.strictEqual(interruption('मैंने आपका ऑर्डर चेक कर लिया', hinglishAria), null);
  assert.strictEqual(isPostTtsTailEcho('मैंने आपका ऑर्डर चेक कर लिया', hinglishAria), true);

  // Genuine Hindi customer interruption (stop cue or fresh question) MUST still pass cleanly
  const interrupt = interruption('रुको मेरा ऑर्डर चेक करो', hinglishAria);
  assert.ok(interrupt !== null && interrupt.includes('रुको'));
  assert.strictEqual(isPostTtsTailEcho('मेरा ऑर्डर कहाँ है', hinglishAria), false);
  assert.strictEqual(isPostTtsTailEcho('हाँ कर दो', hinglishAria), false);
  assert.strictEqual(isPostTtsTailEcho('नहीं', hinglishAria), false);
});

test('Live-observed speaker echo regressions (phone number, 6:00 p.m., 3-word mishear) are blocked while customer digits and questions pass', () => {
  // 1. Devanagari "फोन नंबर" against Hinglish "phone number"
  const hinglishPrompt = 'Please apni order ID aur phone number ke last 4 digits bataiye.';
  assert.strictEqual(isPostTtsTailEcho('फोन नंबर', hinglishPrompt), true);
  assert.strictEqual(interruption('फोन नंबर', hinglishPrompt), null);

  // 2. Digit-bearing long echo ("6:00 p.m.") against Aria's "6 PM"
  const aria6Pm =
    "That's right, your order is expected to be delivered by 6 PM today. Is there anything else I can help you with?";
  const heard6Pm =
    "That's right your order is expected to be delivered by 6:00 p.m. Today is there anything else I can help you with";
  assert.strictEqual(isPostTtsTailEcho(heard6Pm, aria6Pm), true);
  assert.strictEqual(interruption(heard6Pm, aria6Pm), null);

  // 3. Long 19-word echo with 3 misheard non-domain words ("might", "change", "can")
  const ariaDigitsAsk =
    "I'd be happy to check that for you. Could you please provide the last four digits of your phone number?";
  const heardMisheardEcho =
    'Might be happy to change that for you can you please provide the last four digits of your phone number';
  assert.strictEqual(isPostTtsTailEcho(heardMisheardEcho, ariaDigitsAsk), true);
  assert.strictEqual(interruption(heardMisheardEcho, ariaDigitsAsk), null);

  // Genuine short & digit customer replies MUST still pass cleanly
  for (const valid of [
    '1177',
    'Order 103',
    'ORD 101',
    'My order is 103 and digits are 1177',
    'Where is my order 103',
  ]) {
    assert.strictEqual(isPostTtsTailEcho(valid, aria6Pm), false, `Expected "${valid}" to pass`);
  }
  assert.ok(
    interruption('Wait what is the shipping charge for order 103', aria6Pm) !== null,
  );
});
