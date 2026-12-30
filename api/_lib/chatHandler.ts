import {
  getServerSeedOrder,
  isDamageReportEligible,
  isReturnEligible,
} from '../../shared/orders.ts';
import { executeGetOrderDetails } from '../../shared/orderTools.ts';
import {
  signSessionToken,
  verifySessionToken,
  type SessionState,
} from './sessionToken.ts';

export const PRIMARY_MODEL = 'gemini-3.1-flash-lite';
export const BACKUP_MODEL = 'gemini-3.5-flash-lite';
export const ALLOWED_MODELS = new Set<string>([PRIMARY_MODEL, BACKUP_MODEL]);
export const MAX_HISTORY_TURNS = 10;
export const MAX_MESSAGE_CHARS = 1000;
export const MAX_REQUEST_BYTES = 24000;
export const PRIMARY_TIMEOUT_MS = 3000;
export const BACKUP_TIMEOUT_MS = 5000;
export const SERVER_CHAT_BUDGET_MS = 8500;

export interface ChatTurn {
  role: 'user' | 'model';
  text: string;
}

export interface ValidatedChatRequest {
  message: string;
  history: ChatTurn[];
  callSessionId: string;
  sessionToken: string | null;
  preferredModel: string;
  disableFallback: boolean;
}

export interface ChatSuccessBody {
  ok: true;
  reply: string;
  model: string;
  fallbackUsed: boolean;
  serverLatencyMs: number;
  modelCalls: number;
  toolLatencyMs: number;
  toolsUsed: string[];
  verifiedOrderId: string | null;
  sessionToken: string;
}

export interface ChatErrorBody {
  ok: false;
  error: string;
}

export interface HandleChatResult {
  httpStatus: number;
  body: ChatSuccessBody | ChatErrorBody;
}

export interface HandleChatOptions {
  rawBody: unknown;
  rawByteLength?: number;
  apiKey?: string;
  fetchImpl?: typeof fetch;
  primaryTimeoutMs?: number;
  backupTimeoutMs?: number;
  serverBudgetMs?: number;
  nowMs?: () => number;
  wallClockMs?: () => number;
}

const GET_ORDER_DETAILS_TOOL = {
  functionDeclarations: [
    {
      name: 'get_order_details',
      description:
        'Look up an Aura Skincare order after the customer has provided BOTH their order ID and the last 4 digits of their phone number.',
      parameters: {
        type: 'OBJECT',
        properties: {
          order_id: {
            type: 'STRING',
            description: 'The order ID spoken by the customer, e.g. ORD-103 or one zero three.',
          },
          phone_last4: {
            type: 'STRING',
            description: 'The last 4 digits of the phone number spoken by the customer.',
          },
        },
        required: ['order_id', 'phone_last4'],
      },
    },
  ],
};

function buildSystemPrompt(verifiedOrderId: string | null, nowMs: number): string {
  const verifiedOrder = verifiedOrderId ? getServerSeedOrder(verifiedOrderId, nowMs) : null;
  const verifiedContext = verifiedOrder
    ? `\nVERIFIED ORDER FOR THIS CALL ONLY (customer already verified ID & phone digits):\n` +
      `- Order ID: ${verifiedOrder.orderId}\n` +
      `- Customer: ${verifiedOrder.customerName}\n` +
      `- Item: ${verifiedOrder.item} (${verifiedOrder.valueFormatted}, ${verifiedOrder.paymentMethod})\n` +
      `- Status: ${verifiedOrder.status}\n` +
      `- Delivery info: ${verifiedOrder.notes} (${verifiedOrder.deliveryEstimate})\n` +
      `- Within 7-day return window: ${isReturnEligible(verifiedOrder, nowMs) ? 'Yes' : 'No'}\n` +
      `- Within 48-hour damage window: ${isDamageReportEligible(verifiedOrder, nowMs) ? 'Yes' : 'No'}\n`
    : '';

  return `You are Aria, a warm, clear, and brief customer support specialist for Aura Skincare.
Keep replies natural for voice: 1 to 3 short sentences, plain conversational text without markdown, bullet points, or emojis.
Reply in the same language the customer uses (English, Hindi, or Hinglish).

ORDER LOOKUP RULES:
- You have ONLY the get_order_details tool. Cancellation and human-transfer tools are not connected yet; if asked to cancel or transfer, explain that those tools are not enabled yet.
- NEVER invent, guess, or assume any order ID, phone digits, order status, tracking number, or delivery date.
- Before calling get_order_details, you MUST wait until the customer has given BOTH their order ID and the last 4 digits of their phone number. If either is missing, ask politely for the missing detail without guessing it.
- If get_order_details succeeds with needsReadBack=true, briefly read back the order ID (e.g. ORD-103) while answering so the customer can confirm you heard it right.
- If get_order_details returns verified=false, repeat the tool's message politely asking the customer to double-check both their order ID and phone digits—never reveal whether an order ID exists.${verifiedContext}`;
}

export function validateChatRequest(
  rawBody: unknown,
  rawByteLength = 0,
): { ok: true; value: ValidatedChatRequest } | { ok: false; error: string } {
  if (rawByteLength > MAX_REQUEST_BYTES) {
    return { ok: false, error: 'Request payload is too large.' };
  }

  if (typeof rawBody !== 'object' || rawBody === null || Array.isArray(rawBody)) {
    return { ok: false, error: 'Invalid JSON request body.' };
  }

  const body = rawBody as Record<string, unknown>;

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

  const history: ChatTurn[] = [];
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
      const turn = item as Record<string, unknown>;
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

  let callSessionId = 'default-call';
  if (body.callSessionId !== undefined) {
    if (
      typeof body.callSessionId !== 'string' ||
      body.callSessionId.trim().length === 0 ||
      body.callSessionId.trim().length > 100
    ) {
      return { ok: false, error: 'Invalid callSessionId.' };
    }
    callSessionId = body.callSessionId.trim();
  }

  const sessionToken =
    typeof body.sessionToken === 'string' && body.sessionToken.trim().length > 0
      ? body.sessionToken.trim()
      : null;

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
      callSessionId,
      sessionToken,
      preferredModel,
      disableFallback,
    },
  };
}

interface GeminiPart {
  text?: string;
  thoughtSignature?: string;
  thought_signature?: string;
  functionCall?: {
    name?: string;
    args?: Record<string, unknown>;
  };
  functionResponse?: {
    name: string;
    response: unknown;
  };
}

interface GeminiContent {
  role: string;
  parts: GeminiPart[];
}

type SingleCallResult =
  | {
      ok: true;
      kind: 'text';
      reply: string;
    }
  | {
      ok: true;
      kind: 'functionCall';
      rawModelContent: GeminiContent;
      callName: string;
      callArgs: Record<string, unknown>;
    }
  | {
      ok: false;
      status: number;
      error: string;
    };

async function callGeminiOnce(params: {
  model: string;
  apiKey: string;
  systemPrompt: string;
  contents: GeminiContent[];
  timeoutMs: number;
  fetchImpl: typeof fetch;
}): Promise<SingleCallResult> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${params.model}:generateContent`;

  try {
    const response = await params.fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': params.apiKey,
      },
      body: JSON.stringify({
        systemInstruction: {
          parts: [{ text: params.systemPrompt }],
        },
        contents: params.contents,
        tools: [GET_ORDER_DETAILS_TOOL],
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: 220,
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
        const errJson = (await response.json()) as { error?: { message?: unknown } };
        if (typeof errJson?.error?.message === 'string' && errJson.error.message.trim()) {
          detail = `HTTP ${response.status}: ${errJson.error.message.trim()}`;
        }
      } catch {
        // Ignore non-JSON error body
      }
      return { ok: false, status: response.status, error: detail };
    }

    const payload = (await response.json()) as {
      candidates?: Array<{ content?: GeminiContent }>;
    };
    const rawContent = payload.candidates?.[0]?.content;
    const parts = rawContent?.parts ?? [];

    const fnPart = parts.find((p) => typeof p.functionCall?.name === 'string');
    if (fnPart && rawContent && fnPart.functionCall?.name) {
      return {
        ok: true,
        kind: 'functionCall',
        rawModelContent: rawContent,
        callName: fnPart.functionCall.name,
        callArgs: fnPart.functionCall.args ?? {},
      };
    }

    const reply = parts
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .join(' ')
      .trim();

    if (!reply) {
      return { ok: false, status: 502, error: 'Model returned an empty reply.' };
    }

    return { ok: true, kind: 'text', reply };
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

async function callWithFallback(params: {
  primaryModel: string;
  backupModel: string;
  disableFallback: boolean;
  apiKey: string;
  systemPrompt: string;
  contents: GeminiContent[];
  primaryTimeoutMs: number;
  backupTimeoutMs: number;
  remainingBudgetMs: () => number;
  fetchImpl: typeof fetch;
  nowMs: () => number;
}): Promise<
  | { ok: true; result: Extract<SingleCallResult, { ok: true }>; model: string; fallbackUsed: boolean }
  | { ok: false; status: number }
> {
  const firstBudget = Math.min(params.primaryTimeoutMs, Math.max(200, params.remainingBudgetMs()));
  const pStart = params.nowMs();
  const primaryRes = await callGeminiOnce({
    model: params.primaryModel,
    apiKey: params.apiKey,
    systemPrompt: params.systemPrompt,
    contents: params.contents,
    timeoutMs: firstBudget,
    fetchImpl: params.fetchImpl,
  });
  const primaryMs = Math.max(0, Math.round(params.nowMs() - pStart));

  if (primaryRes.ok) {
    return { ok: true, result: primaryRes, model: params.primaryModel, fallbackUsed: false };
  }

  if (primaryRes.status === 401 || primaryRes.status === 403 || params.disableFallback) {
    console.warn('[api/chat] model failure', {
      primaryModel: params.primaryModel,
      primaryStatus: primaryRes.status,
      primaryMs,
    });
    return { ok: false, status: primaryRes.status };
  }

  const remainingForBackup = params.remainingBudgetMs();
  if (remainingForBackup < 400) {
    console.warn('[api/chat] server budget exhausted before backup', {
      primaryModel: params.primaryModel,
      primaryStatus: primaryRes.status,
      primaryMs,
    });
    return { ok: false, status: 504 };
  }

  const secondBudget = Math.min(params.backupTimeoutMs, remainingForBackup);
  const bStart = params.nowMs();
  const backupRes = await callGeminiOnce({
    model: params.backupModel,
    apiKey: params.apiKey,
    systemPrompt: params.systemPrompt,
    contents: params.contents,
    timeoutMs: secondBudget,
    fetchImpl: params.fetchImpl,
  });
  const backupMs = Math.max(0, Math.round(params.nowMs() - bStart));

  if (backupRes.ok) {
    console.warn('[api/chat] primary failed; backup succeeded', {
      primaryModel: params.primaryModel,
      primaryStatus: primaryRes.status,
      primaryMs,
      backupModel: params.backupModel,
      backupMs,
    });
    return { ok: true, result: backupRes, model: params.backupModel, fallbackUsed: true };
  }

  console.warn('[api/chat] primary and backup failed', {
    primaryModel: params.primaryModel,
    primaryStatus: primaryRes.status,
    primaryMs,
    backupModel: params.backupModel,
    backupStatus: backupRes.status,
    backupMs,
  });

  const rateLimited = primaryRes.status === 429 || backupRes.status === 429;
  return { ok: false, status: rateLimited ? 429 : 503 };
}

export async function handleChatRequest(options: HandleChatOptions): Promise<HandleChatResult> {
  const nowFn = options.nowMs ?? (() => performance.now());
  const wallFn = options.wallClockMs ?? (() => Date.now());
  const startPerfMs = nowFn();
  const wallNowMs = wallFn();

  const validation = validateChatRequest(options.rawBody, options.rawByteLength ?? 0);
  if (!validation.ok) {
    console.warn('[api/chat] request failed', {
      httpStatus: 400,
      serverLatencyMs: Math.max(0, Math.round(nowFn() - startPerfMs)),
      stage: 'validation',
    });
    return {
      httpStatus: 400,
      body: { ok: false, error: validation.error },
    };
  }

  const apiKey = options.apiKey?.trim() ?? '';
  if (!apiKey) {
    console.warn('[api/chat] request failed', {
      httpStatus: 503,
      serverLatencyMs: Math.max(0, Math.round(nowFn() - startPerfMs)),
      stage: 'missing_api_key',
    });
    return {
      httpStatus: 503,
      body: { ok: false, error: 'GEMINI_API_KEY is not configured on the server.' },
    };
  }

  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const serverBudgetMs = options.serverBudgetMs ?? SERVER_CHAT_BUDGET_MS;
  const primaryTimeoutMs = options.primaryTimeoutMs ?? PRIMARY_TIMEOUT_MS;
  const backupTimeoutMs = options.backupTimeoutMs ?? BACKUP_TIMEOUT_MS;
  const remainingBudgetMs = () => Math.max(0, serverBudgetMs - (nowFn() - startPerfMs));

  const verifiedToken = verifySessionToken(
    validation.value.sessionToken,
    validation.value.callSessionId,
    apiKey,
    wallNowMs,
  );
  const sessionState: SessionState = verifiedToken ?? {
    callSessionId: validation.value.callSessionId,
    verifiedOrderId: null,
    failedAttempts: 0,
    exp: wallNowMs,
  };

  const primaryModel = validation.value.preferredModel;
  const backupModel = primaryModel === PRIMARY_MODEL ? BACKUP_MODEL : PRIMARY_MODEL;
  const systemPrompt = buildSystemPrompt(sessionState.verifiedOrderId, wallNowMs);

  const baseContents: GeminiContent[] = [
    ...validation.value.history.map((turn) => ({
      role: turn.role,
      parts: [{ text: turn.text }],
    })),
    {
      role: 'user',
      parts: [{ text: validation.value.message }],
    },
  ];

  const firstTurn = await callWithFallback({
    primaryModel,
    backupModel,
    disableFallback: validation.value.disableFallback,
    apiKey,
    systemPrompt,
    contents: baseContents,
    primaryTimeoutMs,
    backupTimeoutMs,
    remainingBudgetMs,
    fetchImpl,
    nowMs: nowFn,
  });

  if (!firstTurn.ok) {
    const isAuth = firstTurn.status === 401 || firstTurn.status === 403;
    const is429 = firstTurn.status === 429;
    const httpStatus = is429 ? 429 : 503;
    console.warn('[api/chat] request failed', {
      httpStatus,
      upstreamStatus: firstTurn.status,
      serverLatencyMs: Math.max(0, Math.round(nowFn() - startPerfMs)),
      stage: 'first_turn',
    });
    return {
      httpStatus,
      body: {
        ok: false,
        error: isAuth
          ? 'Server AI configuration needs attention. Please try again later.'
          : is429
            ? 'Aria is temporarily busy due to rate limits. Please wait a moment and try again.'
            : "Aria couldn't reach the AI service just now. Please try speaking again.",
      },
    };
  }

  if (firstTurn.result.kind === 'text') {
    const nextToken = signSessionToken(
      {
        callSessionId: sessionState.callSessionId,
        verifiedOrderId: sessionState.verifiedOrderId,
        failedAttempts: sessionState.failedAttempts,
      },
      apiKey,
      wallNowMs,
    );
    return {
      httpStatus: 200,
      body: {
        ok: true,
        reply: firstTurn.result.reply,
        model: firstTurn.model,
        fallbackUsed: firstTurn.fallbackUsed,
        serverLatencyMs: Math.max(0, Math.round(nowFn() - startPerfMs)),
        modelCalls: 1,
        toolLatencyMs: 0,
        toolsUsed: [],
        verifiedOrderId: sessionState.verifiedOrderId,
        sessionToken: nextToken,
      },
    };
  }

  // Handle get_order_details tool call on the server
  const toolsUsed: string[] = [];
  const toolStartMs = nowFn();
  let toolResponsePayload: Record<string, unknown>;

  if (firstTurn.result.callName === 'get_order_details') {
    toolsUsed.push('get_order_details');
    const rawOrderId =
      typeof firstTurn.result.callArgs.order_id === 'string'
        ? firstTurn.result.callArgs.order_id
        : '';
    const rawPhoneLast4 =
      typeof firstTurn.result.callArgs.phone_last4 === 'string'
        ? firstTurn.result.callArgs.phone_last4
        : '';

    const customerUtterances = [
      ...validation.value.history.filter((t) => t.role === 'user').map((t) => t.text),
      validation.value.message,
    ];

    const lookupResult = executeGetOrderDetails({
      rawOrderId,
      rawPhoneLast4,
      customerUtterances,
      failedAttempts: sessionState.failedAttempts,
      nowMs: wallNowMs,
    });

    if (lookupResult.ok) {
      // Strictly one verified order at a time: replaces any prior verifiedOrderId
      sessionState.verifiedOrderId = lookupResult.order.orderId;
      sessionState.failedAttempts = 0;
      toolResponsePayload = {
        verified: true,
        order: lookupResult.order,
        needsReadBack: lookupResult.needsReadBack,
      };
    } else {
      if (lookupResult.countAsFailedAttempt) {
        sessionState.failedAttempts += 1;
      }
      // Zero order data reaches Gemini on unverified calls
      toolResponsePayload = {
        verified: false,
        code: lookupResult.code,
        message: lookupResult.message,
      };
    }
  } else {
    toolResponsePayload = {
      verified: false,
      message: `Tool ${firstTurn.result.callName} is not available yet.`,
    };
  }

  const toolLatencyMs = Math.max(0, Math.round(nowFn() - toolStartMs));

  const secondContents: GeminiContent[] = [
    ...baseContents,
    // Preserve raw model content verbatim including thoughtSignature
    firstTurn.result.rawModelContent,
    {
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: firstTurn.result.callName,
            response: toolResponsePayload,
          },
        },
      ],
    },
  ];

  const secondTurn = await callWithFallback({
    primaryModel: firstTurn.model,
    backupModel: firstTurn.model === PRIMARY_MODEL ? BACKUP_MODEL : PRIMARY_MODEL,
    disableFallback: validation.value.disableFallback,
    apiKey,
    systemPrompt: buildSystemPrompt(sessionState.verifiedOrderId, wallNowMs),
    contents: secondContents,
    primaryTimeoutMs,
    backupTimeoutMs,
    remainingBudgetMs,
    fetchImpl,
    nowMs: nowFn,
  });

  if (!secondTurn.ok || secondTurn.result.kind !== 'text') {
    const is429 = !secondTurn.ok && secondTurn.status === 429;
    const httpStatus = is429 ? 429 : 503;
    console.warn('[api/chat] request failed', {
      httpStatus,
      upstreamStatus: !secondTurn.ok ? secondTurn.status : 502,
      serverLatencyMs: Math.max(0, Math.round(nowFn() - startPerfMs)),
      stage: 'second_turn',
    });
    return {
      httpStatus,
      body: {
        ok: false,
        error: is429
          ? 'Aria is temporarily busy due to rate limits. Please wait a moment and try again.'
          : "Aria couldn't reach the AI service just now. Please try speaking again.",
      },
    };
  }

  const nextToken = signSessionToken(
    {
      callSessionId: sessionState.callSessionId,
      verifiedOrderId: sessionState.verifiedOrderId,
      failedAttempts: sessionState.failedAttempts,
    },
    apiKey,
    wallNowMs,
  );

  return {
    httpStatus: 200,
    body: {
      ok: true,
      reply: secondTurn.result.reply,
      model: secondTurn.model,
      fallbackUsed: firstTurn.fallbackUsed || secondTurn.fallbackUsed,
      serverLatencyMs: Math.max(0, Math.round(nowFn() - startPerfMs)),
      modelCalls: 2,
      toolLatencyMs,
      toolsUsed,
      verifiedOrderId: sessionState.verifiedOrderId,
      sessionToken: nextToken,
    },
  };
}
