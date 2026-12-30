import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BACKUP_MODEL,
  BACKUP_TIMEOUT_MS,
  MAX_HISTORY_TURNS,
  PRIMARY_MODEL,
  PRIMARY_TIMEOUT_MS,
  handleChatRequest,
  validateChatRequest,
} from '../api/_lib/chat.mjs';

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

  const valid = validateChatRequest({
    message: 'Hi Aria',
    history: [{ role: 'user', text: 'Hello' }],
  });
  assert.strictEqual(valid.ok, true);
});

test('handleChatRequest sends x-goog-api-key header, thinkingConfig MINIMAL, and returns model ID', async () => {
  const secretKey = 'test-secret-key-never-return';
  let capturedUrl = '';
  let capturedHeader = '';
  let capturedBody: Record<string, unknown> = {};

  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    capturedHeader = new Headers(init?.headers).get('x-goog-api-key') ?? '';
    capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;

    return Response.json({
      candidates: [{ content: { parts: [{ text: 'Hello! How can I help with Aura Skincare?' }] } }],
    });
  };

  const result = await handleChatRequest({
    rawBody: { message: 'Hello Aria', history: [] },
    apiKey: secretKey,
    fetchImpl: mockFetch,
  });

  assert.strictEqual(result.httpStatus, 200);
  assert.strictEqual(result.body.ok, true);
  if (result.body.ok) {
    assert.strictEqual(result.body.model, PRIMARY_MODEL);
    assert.strictEqual(result.body.fallbackUsed, false);
    assert.match(result.body.reply, /Aura Skincare/);
  }
  assert.strictEqual(capturedHeader, secretKey);
  assert.ok(capturedUrl.includes(PRIMARY_MODEL));
  assert.ok(!capturedUrl.includes('key='));
  assert.ok(!JSON.stringify(result).includes(secretKey));

  const genConfig = capturedBody.generationConfig as {
    thinkingConfig?: { thinkingLevel?: string };
  };
  assert.strictEqual(genConfig?.thinkingConfig?.thinkingLevel, 'MINIMAL');
});

test('handleChatRequest fails over to backup model when primary times out', async () => {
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
  assert.strictEqual(result.body.ok, true);
  if (result.body.ok) {
    assert.strictEqual(result.body.model, BACKUP_MODEL);
    assert.strictEqual(result.body.fallbackUsed, true);
  }
});

test('handleChatRequest uses 3000/5000 ms timeouts and returns friendly errors without model names', async () => {
  assert.strictEqual(PRIMARY_TIMEOUT_MS, 3000);
  assert.strictEqual(BACKUP_TIMEOUT_MS, 5000);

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
    assert.ok(!bothDown.body.error.includes('5000'));
  }

  const mock429: typeof fetch = async () => new Response('quota', { status: 429 });
  const rateLimited = await handleChatRequest({
    rawBody: { message: 'Hello' },
    apiKey: 'test-key',
    fetchImpl: mock429,
  });
  assert.strictEqual(rateLimited.httpStatus, 429);
  assert.strictEqual(rateLimited.body.ok, false);
  if (!rateLimited.body.ok) {
    assert.ok(!rateLimited.body.error.includes('gemini-'));
  }
});
