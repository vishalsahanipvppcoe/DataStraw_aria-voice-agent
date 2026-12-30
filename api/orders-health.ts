import { getSeededOrderCount } from '../shared/orders.ts';

export async function GET(): Promise<Response> {
  return Response.json(
    {
      ok: true,
      seededOrderCount: getSeededOrderCount(),
    },
    {
      status: 200,
      headers: {
        'Cache-Control': 'no-store',
      },
    },
  );
}
