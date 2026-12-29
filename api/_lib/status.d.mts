export declare const PRIMARY_MODEL = 'gemini-3.1-flash-lite';
export declare const BACKUP_MODEL = 'gemini-3.5-flash-lite';
export declare const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';

export interface StatusResponseBody {
  ok: boolean;
  configured: boolean;
  providerReachable: boolean;
  primaryModel: string;
  backupModel: string;
  missingModels: string[];
  error?: string;
}

export interface StatusCheckResult {
  httpStatus: number;
  body: StatusResponseBody;
}

export interface StatusCheckOptions {
  apiKey?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export function checkGeminiStatus(options?: StatusCheckOptions): Promise<StatusCheckResult>;
