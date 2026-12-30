export const PRIMARY_MODEL = 'gemini-3.1-flash-lite';
export const BACKUP_MODEL = 'gemini-3.5-flash-lite';
export const ALLOWED_MODELS = new Set([PRIMARY_MODEL, BACKUP_MODEL]);
export const MAX_HISTORY_TURNS = 10;
export const MAX_MESSAGE_CHARS = 1000;
export const MAX_REQUEST_BYTES = 24000;
export const PRIMARY_TIMEOUT_MS = 3000;
export const BACKUP_TIMEOUT_MS = 5000;

export const ARIA_TASK22_SYSTEM_PROMPT = `You are Aria, a warm, clear, and brief customer support specialist for Aura Skincare.
Keep replies natural for voice: 1 to 3 short sentences, plain conversational text without markdown, bullet points, or emojis.
Reply in the same language the customer uses (English, Hindi, or Hinglish).

IMPORTANT LIMITATION FOR THIS STAGE:
- You do NOT have access to any order lookup tool, order database, or cancellation tool right now.
- If a customer asks about a specific order ID, delivery status, tracking, cancellation, or refund, politely explain that order lookup is not connected yet and you cannot check or modify orders.
- NEVER invent, guess, or fabricate any order IDs, order statuses, courier names, tracking numbers, customer names, or delivery dates.`;

/**
 * @param {unknown} rawBody
 * @param {number} [rawByteLength]
 */
export function validateChatRequest(rawBody, rawByteLength = 0) {
  if (rawByteLength > MAX_REQUEST_BYTES) {
    return { ok: false, error: 'Request payload is too large.' };
  }

  if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
    return { ok: false, error: 'Invalid JSON request body.' };
  }

  const body = /** @type {Record<string, unknown>} */ (rawBody);

  if (typeof body.message !== 'string') {
    return { ok: false, error: 'Message must be a non-empty string.' };
  }

  const message = body.message.trim();
  if (message.length === 0 || message.length > MAX_MESSAGE_CHARS) {
    return {
      ok: false,
      error: `Message must be between 1 and ${MAX_MESSAGE_CHARS} characters.`,
    };
  }

  /** @type {Array<{ role: 'user' | 'model'; text: string }>} */
  const history = [];
  if (body.history !== undefined) {
    if (!Array.isArray(body.history)) {
      return { ok: false, error: 'History must be an array.' };
    }
    if (body.history.length > MAX_HISTORY_TURNS) {
      return {
        ok: false,
        error: `History cannot exceed ${MAX_HISTORY_TURNS} turns.`,
      };
    }

    for (const item of body.history) {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        return { ok: false, error: 'Each history turn must be an object.' };
      }
      const turn = /** @type {Record<string, unknown>} */ (item);
      if (turn.role !== 'user' && turn.role !== 'model') {
        return { ok: false, error: 'History turn role must be "user" or "model".' };
      }
      if (typeof turn.text !== 'string') {
        return { ok: false, error: 'History turn text must be a string.' };
      }
      const text = turn.text.trim();
      if (text.length === 0 || text.length > MAX_MESSAGE_CHARS) {
        return {
          ok: false,
          error: `History turn text must be between 1 and ${MAX_MESSAGE_CHARS} characters.`,
        };
      }
      history.push({ role: turn.role, text });
    }
  }

  let preferredModel = PRIMARY_MODEL;
  if (body.preferredModel !== undefined) {
    if (typeof body.preferredModel !== 'string' || !ALLOWED_MODELS.has(body.preferredModel)) {
      return {
        ok: false,
        error: `preferredModel must be one of: ${PRIMARY_MODEL}, ${BACKUP_MODEL}.`,
      };
    }
    preferredModel = body.preferredModel;
  }

  const disableFallback = body.disableFallback === true;

  return {
    ok: true,
    value: {
      message,
      history,
      preferredModel,
      disableFallback,
    },
  };
}

/**
 * @param {{
 *   model: string;
 *   apiKey: string;
 *   message: string;
 *   history: Array<{ role: 'user' | 'model'; text: string }>;
 *   timeoutMs: number;
 *   fetchImpl: typeof fetch;
 * }} params
 */
async function callGeminiModel(params) {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${params.model}:generateContent`;
  const contents = [
    ...params.history.map((turn) => ({
      role: turn.role,
      parts: [{ text: turn.text }],
    })),
    {
      role: 'user',
      parts: [{ text: params.message }],
    },
  ];

  try {
    const response = await params.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': params.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: ARIA_TASK22_SYSTEM_PROMPT }],
        },
        contents,
        generationConfig: {
          temperature: 0.4,
          maxOutputTokens: 180,
          thinkingConfig: {
            thinkingLevel: 'MINIMAL',
          },
        },
      }),
      signal: AbortSignal.timeout(params.timeoutMs),
    });

    if (!response.ok) {
      let detail = `HTTP ${response.status}`;
      try {
        const errJson = /** @type {{ error?: { message?: unknown } }} */ (await response.json());
        if (typeof errJson?.error?.message === 'string' && errJson.error.message.trim()) {
          detail = `HTTP ${response.status}: ${errJson.error.message.trim()}`;
        }
      } catch {
        // Ignore invalid error body
      }
      return {
        ok: false,
        status: response.status,
        error: detail,
      };
    }

    const payload =
      /** @type {{ candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> }} */ (
        await response.json()
      );
    const parts = payload.candidates?.[0]?.content?.parts ?? [];
    const reply = parts
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join(' ')
      .trim();

    if (!reply) {
      return {
        ok: false,
        status: 502,
        error: 'Model returned an empty reply.',
      };
    }

    return { ok: true, reply };
  } catch (err) {
    const isTimeout =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
    return {
      ok: false,
      status: isTimeout ? 504 : 503,
      error: isTimeout ? `Timed out after ${params.timeoutMs} ms.` : 'Network error calling Gemini.',
    };
  }
}

/**
 * @param {{
 *   rawBody: unknown;
 *   rawByteLength?: number;
 *   apiKey?: string;
 *   fetchImpl?: typeof fetch;
 *   primaryTimeoutMs?: number;
 *   backupTimeoutMs?: number;
 *   nowMs?: () => number;
 * }} options
 */
export async function handleChatRequest(options) {
  const startMs = (options.nowMs ?? (() => performance.now()))();
  const nowFn = options.nowMs ?? (() => performance.now());

  const validation = validateChatRequest(options.rawBody, options.rawByteLength ?? 0);
  if (!validation.ok) {
    return {
      httpStatus: 400,
      body: {
        ok: false,
        error: validation.error,
      },
    };
  }

  const apiKey = options.apiKey?.trim() ?? '';
  if (!apiKey) {
    return {
      httpStatus: 503,
      body: {
        ok: false,
        error: 'GEMINI_API_KEY is not configured on the server.',
      },
    };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const primaryModel = validation.value.preferredModel;
  const backupModel = primaryModel === PRIMARY_MODEL ? BACKUP_MODEL : PRIMARY_MODEL;
  const primaryTimeoutMs = options.primaryTimeoutMs ?? PRIMARY_TIMEOUT_MS;
  const backupTimeoutMs = options.backupTimeoutMs ?? BACKUP_TIMEOUT_MS;

  const primaryStartMs = nowFn();
  const primaryResult = await callGeminiModel({
    model: primaryModel,
    apiKey,
    message: validation.value.message,
    history: validation.value.history,
    timeoutMs: primaryTimeoutMs,
    fetchImpl,
  });
  const primaryMs = Math.max(0, Math.round(nowFn() - primaryStartMs));

  if (primaryResult.ok) {
    return {
      httpStatus: 200,
      body: {
        ok: true,
        reply: primaryResult.reply,
        model: primaryModel,
        fallbackUsed: false,
        serverLatencyMs: Math.max(0, Math.round(nowFn() - startMs)),
      },
    };
  }

  if (primaryResult.status === 401 || primaryResult.status === 403) {
    console.warn('[api/chat] auth failure', {
      primaryModel,
      primaryStatus: primaryResult.status,
      primaryMs,
    });
    return {
      httpStatus: 503,
      body: {
        ok: false,
        error: 'Server AI configuration needs attention. Please try again later.',
      },
    };
  }

  if (validation.value.disableFallback) {
    console.warn('[api/chat] single-model check failed', {
      primaryModel,
      primaryStatus: primaryResult.status,
      primaryMs,
    });
    return {
      httpStatus: primaryResult.status === 429 ? 429 : 503,
      body: {
        ok: false,
        error: 'Aria could not reach the AI service right now. Please try again.',
      },
    };
  }

  const backupStartMs = nowFn();
  const backupResult = await callGeminiModel({
    model: backupModel,
    apiKey,
    message: validation.value.message,
    history: validation.value.history,
    timeoutMs: backupTimeoutMs,
    fetchImpl,
  });
  const backupMs = Math.max(0, Math.round(nowFn() - backupStartMs));

  if (backupResult.ok) {
    console.warn('[api/chat] primary failed; backup succeeded', {
      primaryModel,
      primaryStatus: primaryResult.status,
      primaryMs,
      backupModel,
      backupMs,
    });
    return {
      httpStatus: 200,
      body: {
        ok: true,
        reply: backupResult.reply,
        model: backupModel,
        fallbackUsed: true,
        serverLatencyMs: Math.max(0, Math.round(nowFn() - startMs)),
      },
    };
  }

  console.warn('[api/chat] primary and backup failed', {
    primaryModel,
    primaryStatus: primaryResult.status,
    primaryMs,
    backupModel,
    backupStatus: backupResult.status,
    backupMs,
  });

  const rateLimited = primaryResult.status === 429 || backupResult.status === 429;
  return {
    httpStatus: rateLimited ? 429 : 503,
    body: {
      ok: false,
      error: rateLimited
        ? 'Aria is temporarily busy due to rate limits. Please wait a moment and try again.'
        : "Aria couldn't reach the AI service just now. Please try speaking again.",
    },
  };
}
