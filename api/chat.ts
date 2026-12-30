import { MAX_REQUEST_BYTES, handleChatRequest } from './_lib/chatHandler.ts';

export async function POST(request: Request): Promise<Response> {
  let rawText = '';
  try {
    rawText = await request.text();
  } catch {
    console.warn('[api/chat] request failed', {
      httpStatus: 400,
      serverLatencyMs: 0,
      stage: 'read_body',
    });
    return Response.json(
      { ok: false, error: 'Unable to read request body.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const rawByteLength = new TextEncoder().encode(rawText).byteLength;
  if (rawByteLength > MAX_REQUEST_BYTES) {
    console.warn('[api/chat] request failed', {
      httpStatus: 413,
      serverLatencyMs: 0,
      stage: 'payload_too_large',
    });
    return Response.json(
      { ok: false, error: 'Request payload is too large.' },
      { status: 413, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawText);
  } catch {
    console.warn('[api/chat] request failed', {
      httpStatus: 400,
      serverLatencyMs: 0,
      stage: 'invalid_json',
    });
    return Response.json(
      { ok: false, error: 'Request body must be valid JSON.' },
      { status: 400, headers: { 'Cache-Control': 'no-store' } },
    );
  }

  const result = await handleChatRequest({
    rawBody: parsedBody,
    rawByteLength,
    apiKey: process.env.GEMINI_API_KEY,
  });

  return Response.json(result.body, {
    status: result.httpStatus,
    headers: { 'Cache-Control': 'no-store' },
  });
}
