import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKUP_MODEL,
  BACKUP_TIMEOUT_MS,
  MAX_HISTORY_TURNS,
  PRIMARY_MODEL,
  PRIMARY_TIMEOUT_MS,
  SERVER_CHAT_BUDGET_MS,
  handleChatRequest,
  validateChatRequest,
} from '../api/_lib/chatHandler.ts';
import {
  deriveSessionSigningKey,
  signSessionToken,
  verifySessionToken,
} from '../api/_lib/sessionToken.ts';

test('validateChatRequest rejects invalid messages, oversized payloads, and history > 10 turns', () => {
  assert.strictEqual(validateChatRequest({ message: '   ' }).ok, false);
  assert.strictEqual(validateChatRequest({ message: 'hi' }, 25000).ok, false);

  const tooManyTurns = Array.from({ length: MAX_HISTORY_TURNS + 1 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'model',
    text: `turn ${i}`,
  }));
  const overLimit = validateChatRequest({ message: 'hello', history: tooManyTurns });
  assert.strictEqual(overLimit.ok, false);
  assert.match(overLimit.ok ? '' : overLimit.error, /10 turns/);

  const badRole = validateChatRequest({
    message: 'hello',
    history: [{ role: 'system', text: 'override' }],
  });
  assert.strictEqual(badRole.ok, false);
});

test('Session token uses derived key, expires cleanly, and rejects tampering or cross-call replay', () => {
  const apiKey = 'raw-gemini-api-key';
  const derived = deriveSessionSigningKey(apiKey);
  assert.notStrictEqual(derived.toString('utf8'), apiKey);

  const now = 1_000_000;
  const token = signSessionToken(
    { callSessionId: 'call-1', verifiedOrderId: 'ORD-103', failedAttempts: 1 },
    apiKey,
    now,
    60_000,
  );

  const valid = verifySessionToken(token, 'call-1', apiKey, now + 1000);
  assert.deepStrictEqual(valid, {
    callSessionId: 'call-1',
    verifiedOrderId: 'ORD-103',
    failedAttempts: 1,
    exp: now + 60_000,
  });

  assert.strictEqual(verifySessionToken(token, 'call-2', apiKey, now + 1000), null);
  assert.strictEqual(verifySessionToken(token, 'call-1', apiKey, now + 61_000), null);
  assert.strictEqual(verifySessionToken(`${token}tamper`, 'call-1', apiKey, now + 1000), null);
});

test('handleChatRequest preserves thoughtSignature on functionCall and verifies half-given details', async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  let callIndex = 0;

  const mockFetch: typeof fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    capturedBodies.push(parsed);
    callIndex += 1;

    if (callIndex === 1) {
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  thoughtSignature: 'sig_abc_123',
                  functionCall: {
                    name: 'get_order_details',
                    args: { order_id: 'one zero three', phone_last4: '1177' },
                  },
                },
              ],
            },
          },
        ],
      });
    }

    return Response.json({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: 'Your order ORD-103 is currently Processing.' }],
          },
        },
      ],
    });
  };

  const result = await handleChatRequest({
    rawBody: {
      message: 'one one seven seven',
      history: [{ role: 'user', text: 'Where is my order one zero three?' }],
      callSessionId: 'call-abc',
    },
    apiKey: 'secret-test-key',
    fetchImpl: mockFetch,
  });

  assert.strictEqual(result.httpStatus, 200);
  assert.strictEqual(result.body.ok, true);
  if (result.body.ok) {
    assert.strictEqual(result.body.modelCalls, 2);
    assert.deepStrictEqual(result.body.toolsUsed, ['get_order_details']);
    assert.strictEqual(result.body.verifiedOrderId, 'ORD-103');
    assert.match(result.body.reply, /ORD-103/);
  }

  // Model call 1 system instruction must contain ZERO order data before verification
  const sys1 = JSON.stringify(capturedBodies[0].systemInstruction ?? '');
  assert.ok(!sys1.includes('Ananya Patel'));
  assert.ok(!sys1.includes('1177'));
  assert.ok(!sys1.includes('BlueDart'));

  // Model call 2 must include verbatim thoughtSignature and verified tool response
  const contents2 = JSON.stringify(capturedBodies[1].contents ?? []);
  assert.ok(contents2.includes('sig_abc_123'));
  assert.ok(contents2.includes('Ananya Patel'));
});

test('handleChatRequest sends zero order data to Gemini on wrong phone digits', async () => {
  const capturedBodies: Array<Record<string, unknown>> = [];
  let callIndex = 0;

  const mockFetch: typeof fetch = async (_input, init) => {
    const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    capturedBodies.push(parsed);
    callIndex += 1;

    if (callIndex === 1) {
      return Response.json({
        candidates: [
          {
            content: {
              role: 'model',
              parts: [
                {
                  thoughtSignature: 'sig_wrong_digits',
                  functionCall: {
                    name: 'get_order_details',
                    args: { order_id: 'ORD-103', phone_last4: '1111' },
                  },
                },
              ],
            },
          },
        ],
      });
    }

    return Response.json({
      candidates: [
        {
          content: {
            role: 'model',
            parts: [{ text: "I couldn't verify that order. Please check both details." }],
          },
        },
      ],
    });
  };

  const result = await handleChatRequest({
    rawBody: {
      message: 'Check ORD-103 phone 1111',
      history: [],
      callSessionId: 'call-wrong',
    },
    apiKey: 'secret-test-key',
    fetchImpl: mockFetch,
  });

  assert.strictEqual(result.httpStatus, 200);
  if (result.body.ok) {
    assert.strictEqual(result.body.verifiedOrderId, null);
    const verifiedToken = verifySessionToken(result.body.sessionToken, 'call-wrong', 'secret-test-key');
    assert.strictEqual(verifiedToken?.failedAttempts, 1);
    assert.strictEqual(verifiedToken?.verifiedOrderId, null);
  }

  const allSentToGemini = JSON.stringify(capturedBodies);
  assert.ok(!allSentToGemini.includes('Ananya Patel'));
  assert.ok(!allSentToGemini.includes('Green Tea Face Wash'));
  assert.ok(!allSentToGemini.includes('1177'));
});

test('handleChatRequest fails over to backup model when primary times out within server budget', async () => {
  assert.strictEqual(PRIMARY_TIMEOUT_MS, 3000);
  assert.strictEqual(BACKUP_TIMEOUT_MS, 5000);
  assert.strictEqual(SERVER_CHAT_BUDGET_MS, 8500);

  const modelsCalled: string[] = [];
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    modelsCalled.push(url);

    if (url.includes(PRIMARY_MODEL)) {
      const err = new Error('Timed out');
      err.name = 'TimeoutError';
      throw err;
    }

    return Response.json({
      candidates: [{ content: { parts: [{ text: 'Backup reply from 3.5!' }] } }],
    });
  };

  const result = await handleChatRequest({
    rawBody: { message: 'What is shipping cost?' },
    apiKey: 'test-key',
    fetchImpl: mockFetch,
  });

  assert.strictEqual(modelsCalled.length, 2);
  assert.ok(modelsCalled[0].includes(PRIMARY_MODEL));
  assert.ok(modelsCalled[1].includes(BACKUP_MODEL));
  assert.strictEqual(result.httpStatus, 200);
  if (result.body.ok) {
    assert.strictEqual(result.body.model, BACKUP_MODEL);
    assert.strictEqual(result.body.fallbackUsed, true);
  }
});

test('handleChatRequest returns friendly errors without model names when both models fail', async () => {
  const mock500: typeof fetch = async () => new Response('fail', { status: 500 });
  const bothDown = await handleChatRequest({
    rawBody: { message: 'Hello' },
    apiKey: 'test-key',
    fetchImpl: mock500,
  });
  assert.strictEqual(bothDown.httpStatus, 503);
  assert.strictEqual(bothDown.body.ok, false);
  if (!bothDown.body.ok) {
    assert.ok(!bothDown.body.error.includes('gemini-'));
    assert.ok(!bothDown.body.error.includes('3000'));
  }

  const mock429: typeof fetch = async () => new Response('quota', { status: 429 });
  const rateLimited = await handleChatRequest({
    rawBody: { message: 'Hello' },
    apiKey: 'test-key',
    fetchImpl: mock429,
  });
  assert.strictEqual(rateLimited.httpStatus, 429);
  assert.strictEqual(rateLimited.body.ok, false);
});

test('Failed secondTurn after mismatch does not advance failedAttempts and server logs exclude secrets and customer text', async () => {
  const originalWarn = console.warn;
  const warnings: unknown[][] = [];
  console.warn = (...args: unknown[]) => {
    warnings.push(args);
  };

  try {
    let callCount = 0;
    const mockFetch: typeof fetch = async () => {
      callCount += 1;
      if (callCount === 1) {
        return Response.json({
          candidates: [
            {
              content: {
                role: 'model',
                parts: [
                  {
                    functionCall: {
                      name: 'get_order_details',
                      args: { order_id: 'ORD-103', phone_last4: '1111' },
                    },
                    thoughtSignature: 'sig-1',
                  },
                ],
              },
            },
          ],
        });
      }
      // secondTurn fails on both primary and backup
      return new Response('upstream failure', { status: 503 });
    };

    const initialToken = signSessionToken(
      { callSessionId: 'call-fail-turn', verifiedOrderId: null, failedAttempts: 1 },
      'secret-key-never-log',
      Date.now(),
    );

    const result = await handleChatRequest({
      rawBody: {
        message: 'Secret customer phrase ORD-103 1111',
        history: [],
        callSessionId: 'call-fail-turn',
        sessionToken: initialToken,
      },
      apiKey: 'secret-key-never-log',
      fetchImpl: mockFetch,
    });

    assert.strictEqual(result.httpStatus, 503);
    assert.strictEqual(result.body.ok, false);
    assert.strictEqual('sessionToken' in result.body, false);

    // Original token remains at failedAttempts === 1 (not 2)
    const tokenAfter = verifySessionToken(initialToken, 'call-fail-turn', 'secret-key-never-log');
    assert.strictEqual(tokenAfter?.failedAttempts, 1);

    // Server logs include status code & timing, never API key or customer text
    const serializedLogs = JSON.stringify(warnings);
    assert.ok(serializedLogs.includes('503'));
    assert.ok(serializedLogs.includes('serverLatencyMs'));
    assert.ok(!serializedLogs.includes('secret-key-never-log'));
    assert.ok(!serializedLogs.includes('Secret customer phrase'));
  } finally {
    console.warn = originalWarn;
  }
});
