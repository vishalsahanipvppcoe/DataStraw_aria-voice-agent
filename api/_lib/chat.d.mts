export declare const PRIMARY_MODEL = 'gemini-3.1-flash-lite';
export declare const BACKUP_MODEL = 'gemini-3.5-flash-lite';
export declare const MAX_HISTORY_TURNS = 10;
export declare const MAX_MESSAGE_CHARS = 1000;
export declare const MAX_REQUEST_BYTES = 24000;
export declare const PRIMARY_TIMEOUT_MS = 3000;
export declare const BACKUP_TIMEOUT_MS = 5000;

export interface ChatTurn {
  role: 'user' | 'model';
  text: string;
}

export interface ChatSuccessBody {
  ok: true;
  reply: string;
  model: string;
  fallbackUsed: boolean;
  primaryError?: string;
  serverLatencyMs: number;
}

export interface ChatErrorBody {
  ok: false;
  model?: string;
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
  nowMs?: () => number;
}

export function validateChatRequest(
  rawBody: unknown,
  rawByteLength?: number,
):
  | {
      ok: true;
      value: {
        message: string;
        history: ChatTurn[];
        preferredModel: string;
        disableFallback: boolean;
      };
    }
  | { ok: false; error: string };

export function handleChatRequest(options: HandleChatOptions): Promise<HandleChatResult>;
