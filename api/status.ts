import { checkGeminiStatus } from './_lib/status.mjs';

export async function GET(): Promise<Response> {
  const result = await checkGeminiStatus({
    apiKey: process.env.GEMINI_API_KEY,
  });

  return Response.json(result.body, {
    status: result.httpStatus,
    headers: {
      'Cache-Control': 'no-store',
    },
  });
}
