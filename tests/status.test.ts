import test from 'node:test';
import assert from 'node:assert/strict';
import { GET } from '../api/status.ts';
import {
  BACKUP_MODEL,
  PRIMARY_MODEL,
  checkGeminiStatus,
} from '../api/_lib/status.mjs';

test('checkGeminiStatus returns 503 ok=false when GEMINI_API_KEY is missing', async () => {
  const result = await checkGeminiStatus({ apiKey: '' });

  assert.strictEqual(result.httpStatus, 503);
  assert.strictEqual(result.body.ok, false);
  assert.strictEqual(result.body.configured, false);
  assert.strictEqual(result.body.providerReachable, false);
  assert.match(result.body.error ?? '', /not configured/i);
});

test('GET /api/status reads process.env.GEMINI_API_KEY safely without leaking key', async () => {
  const prevKey = process.env.GEMINI_API_KEY;
  process.env.GEMINI_API_KEY = '';
  try {
    const response = await GET();
    const json = (await response.json()) as {
      ok: boolean;
      configured: boolean;
      providerReachable: boolean;
    };
    assert.strictEqual(response.status, 503);
    assert.strictEqual(response.headers.get('cache-control'), 'no-store');
    assert.strictEqual(json.ok, false);
    assert.strictEqual(json.configured, false);
    assert.strictEqual(json.providerReachable, false);
  } finally {
    if (prevKey === undefined) {
      delete process.env.GEMINI_API_KEY;
    } else {
      process.env.GEMINI_API_KEY = prevKey;
    }
  }
});

test('checkGeminiStatus sends key in x-goog-api-key header, never in URL or response', async () => {
  const secretKey = 'secret-test-key-should-never-leak';
  let capturedUrl = '';
  let capturedHeader = '';
  let hasSignal = false;

  const mockFetch: typeof fetch = async (input, init) => {
    capturedUrl = String(input);
    const headers = new Headers(init?.headers);
    capturedHeader = headers.get('x-goog-api-key') ?? '';
    hasSignal = init?.signal instanceof AbortSignal;

    return Response.json({
      models: [
        { name: `models/${PRIMARY_MODEL}` },
        { name: `models/${BACKUP_MODEL}` },
      ],
    });
  };

  const result = await checkGeminiStatus({ apiKey: secretKey, fetchImpl: mockFetch });

  assert.strictEqual(result.httpStatus, 200);
  assert.strictEqual(result.body.ok, true);
  assert.strictEqual(result.body.configured, true);
  assert.strictEqual(result.body.providerReachable, true);
  assert.deepStrictEqual(result.body.missingModels, []);
  assert.strictEqual(capturedHeader, secretKey);
  assert.ok(!capturedUrl.includes('key='), 'API key must never be in the URL');
  assert.ok(!capturedUrl.includes(secretKey), 'API key value must not appear in URL');
  assert.ok(hasSignal, 'fetch request must include an AbortSignal timeout');
  assert.ok(!JSON.stringify(result).includes(secretKey), 'API key must never appear in response');
});

test('checkGeminiStatus returns ok=false and names missing model when backup model is unlisted', async () => {
  const mockFetch: typeof fetch = async () =>
    Response.json({
      models: [{ name: `models/${PRIMARY_MODEL}` }],
    });

  const result = await checkGeminiStatus({ apiKey: 'test-key', fetchImpl: mockFetch });

  assert.strictEqual(result.httpStatus, 503);
  assert.strictEqual(result.body.ok, false);
  assert.strictEqual(result.body.providerReachable, true);
  assert.deepStrictEqual(result.body.missingModels, [BACKUP_MODEL]);
  assert.match(result.body.error ?? '', new RegExp(BACKUP_MODEL));
});

test('checkGeminiStatus returns 503 ok=false when provider is down (HTTP 500)', async () => {
  const mockFetch: typeof fetch = async () =>
    new Response('upstream error', { status: 500 });

  const result = await checkGeminiStatus({ apiKey: 'test-key', fetchImpl: mockFetch });

  assert.strictEqual(result.httpStatus, 503);
  assert.strictEqual(result.body.ok, false);
  assert.strictEqual(result.body.configured, true);
  assert.strictEqual(result.body.providerReachable, false);
  assert.match(result.body.error ?? '', /HTTP 500/);
});

test('checkGeminiStatus returns 503 ok=false on timeout', async () => {
  const mockFetch: typeof fetch = async () => {
    const err = new Error('The operation timed out');
    err.name = 'TimeoutError';
    throw err;
  };

  const result = await checkGeminiStatus({ apiKey: 'test-key', fetchImpl: mockFetch });

  assert.strictEqual(result.httpStatus, 503);
  assert.strictEqual(result.body.ok, false);
  assert.strictEqual(result.body.configured, true);
  assert.strictEqual(result.body.providerReachable, false);
  assert.match(result.body.error ?? '', /timed out/i);
});
