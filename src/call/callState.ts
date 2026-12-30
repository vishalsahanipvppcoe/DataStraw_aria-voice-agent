export type CallPhase = 'idle' | 'checking' | 'active' | 'ended' | 'error';

export interface StatusHealth {
  ok: boolean;
  configured: boolean;
  providerReachable: boolean;
  primaryModel?: string;
  backupModel?: string;
  missingModels?: string[];
  error?: string;
}

export interface ParsedStatusResult {
  ok: boolean;
  status: StatusHealth | null;
  error: string | null;
}

export interface MicStreamHandle {
  release: () => void;
}

export interface CallStartDependencies {
  hasSpeechSupport: boolean;
  checkStatus: (signal: AbortSignal) => Promise<ParsedStatusResult>;
  requestMicPermission: () => Promise<MicStreamHandle>;
  onStateChange?: (snapshot: CallSessionSnapshot) => void;
}

export interface CallSessionSnapshot {
  phase: CallPhase;
  checkingStep: string | null;
  statusHealth: StatusHealth | null;
  errorMessage: string | null;
}

export interface StartCallOutcome {
  started: boolean;
  reason:
    | 'started'
    | 'already_in_progress'
    | 'unsupported_browser'
    | 'status_failed'
    | 'mic_failed'
    | 'cancelled';
}

export function parseStatusResponse(
  httpStatus: number,
  contentType: string | null,
  rawBody: string,
): ParsedStatusResult {
  const isJson = contentType?.toLowerCase().includes('application/json') ?? false;
  if (!isJson) {
    return {
      ok: false,
      status: null,
      error:
        'Server endpoint /api/status did not return JSON (if running locally, use "npx vercel dev" instead of plain "npm run dev").',
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return {
      ok: false,
      status: null,
      error: `Invalid JSON received from /api/status (HTTP ${httpStatus}).`,
    };
  }

  if (typeof parsed !== 'object' || parsed === null) {
    return {
      ok: false,
      status: null,
      error: `Unexpected /api/status payload (HTTP ${httpStatus}).`,
    };
  }

  const record = parsed as Record<string, unknown>;
  const status: StatusHealth = {
    ok: record.ok === true,
    configured: record.configured === true,
    providerReachable: record.providerReachable === true,
    primaryModel: typeof record.primaryModel === 'string' ? record.primaryModel : undefined,
    backupModel: typeof record.backupModel === 'string' ? record.backupModel : undefined,
    missingModels: Array.isArray(record.missingModels)
      ? record.missingModels.filter((item): item is string => typeof item === 'string')
      : undefined,
    error: typeof record.error === 'string' ? record.error : undefined,
  };

  if (httpStatus >= 200 && httpStatus < 300 && status.ok && status.configured && status.providerReachable) {
    return { ok: true, status, error: null };
  }

  const fallbackError =
    status.error ??
    (!status.configured
      ? 'Server GEMINI_API_KEY is not configured.'
      : !status.providerReachable
        ? 'Gemini provider is currently unreachable.'
        : `Server health check failed (HTTP ${httpStatus}).`);

  return { ok: false, status, error: fallbackError };
}

export async function fetchStatusHealth(signal?: AbortSignal): Promise<ParsedStatusResult> {
  const timeoutSignal = AbortSignal.timeout(6000);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  try {
    const response = await fetch('/api/status', {
      method: 'GET',
      headers: { Accept: 'application/json' },
      cache: 'no-store',
      signal: combinedSignal,
    });
    const rawBody = await response.text();
    return parseStatusResponse(response.status, response.headers.get('content-type'), rawBody);
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError' && signal?.aborted) {
      return { ok: false, status: null, error: 'Call startup cancelled.' };
    }
    if (err instanceof Error && err.name === 'TimeoutError') {
      return {
        ok: false,
        status: null,
        error: 'Timed out waiting for /api/status. Check your internet connection or server.',
      };
    }
    return {
      ok: false,
      status: null,
      error: 'Network error reaching /api/status. Check if you are offline or if the server is down.',
    };
  }
}

export function mapMicPermissionError(err: unknown): string {
  const name = err instanceof Error ? err.name : '';
  switch (name) {
    case 'NotAllowedError':
    case 'PermissionDeniedError':
      return 'Microphone permission is blocked. Allow microphone access in Chrome site settings and try again.';
    case 'NotFoundError':
    case 'DevicesNotFoundError':
      return 'No microphone was found on this device. Connect a microphone and try again.';
    case 'NotReadableError':
    case 'TrackStartError':
      return 'Your microphone is busy or unreadable by Chrome. Close other apps using the mic and retry.';
    case 'AbortError':
      return 'Microphone access was cancelled before starting.';
    default:
      return 'Could not access the microphone. Check browser audio permissions and try again.';
  }
}

export class CallStartCoordinator {
  private phase: CallPhase = 'idle';
  private checkingStep: string | null = null;
  private statusHealth: StatusHealth | null = null;
  private errorMessage: string | null = null;
  private attemptId = 0;
  private abortController: AbortController | null = null;
  private activeMicHandle: MicStreamHandle | null = null;

  getSnapshot(): CallSessionSnapshot {
    return {
      phase: this.phase,
      checkingStep: this.checkingStep,
      statusHealth: this.statusHealth,
      errorMessage: this.errorMessage,
    };
  }

  private emit(onStateChange?: (snapshot: CallSessionSnapshot) => void) {
    onStateChange?.(this.getSnapshot());
  }

  async startCall(deps: CallStartDependencies): Promise<StartCallOutcome> {
    if (this.phase === 'checking' || this.phase === 'active') {
      return { started: false, reason: 'already_in_progress' };
    }

    const myAttemptId = ++this.attemptId;
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;

    this.phase = 'checking';
    this.checkingStep = 'Checking browser speech support...';
    this.errorMessage = null;
    this.emit(deps.onStateChange);

    if (!deps.hasSpeechSupport) {
      if (this.attemptId !== myAttemptId || controller.signal.aborted) {
        return { started: false, reason: 'cancelled' };
      }
      this.phase = 'error';
      this.checkingStep = null;
      this.errorMessage =
        'Chrome SpeechRecognition and SpeechSynthesis are required. Please open this app in Google Chrome.';
      this.emit(deps.onStateChange);
      return { started: false, reason: 'unsupported_browser' };
    }

    this.checkingStep = 'Checking server and Gemini readiness...';
    this.emit(deps.onStateChange);

    let statusResult: ParsedStatusResult;
    try {
      statusResult = await deps.checkStatus(controller.signal);
    } catch {
      statusResult = {
        ok: false,
        status: null,
        error: 'Unable to reach /api/status. Check your connection.',
      };
    }

    if (this.attemptId !== myAttemptId || controller.signal.aborted) {
      return { started: false, reason: 'cancelled' };
    }

    this.statusHealth = statusResult.status;
    if (!statusResult.ok) {
      this.phase = 'error';
      this.checkingStep = null;
      this.errorMessage = statusResult.error ?? 'Server readiness check failed.';
      this.emit(deps.onStateChange);
      return { started: false, reason: 'status_failed' };
    }

    this.checkingStep = 'Requesting microphone permission...';
    this.emit(deps.onStateChange);

    let micHandle: MicStreamHandle;
    try {
      micHandle = await deps.requestMicPermission();
    } catch (err) {
      if (this.attemptId !== myAttemptId || controller.signal.aborted) {
        return { started: false, reason: 'cancelled' };
      }
      this.phase = 'error';
      this.checkingStep = null;
      this.errorMessage = mapMicPermissionError(err);
      this.emit(deps.onStateChange);
      return { started: false, reason: 'mic_failed' };
    }

    if (this.attemptId !== myAttemptId || controller.signal.aborted) {
      micHandle.release();
      return { started: false, reason: 'cancelled' };
    }

    // Release probe stream immediately; live SpeechRecognition manages mic capture on call turns.
    micHandle.release();
    this.activeMicHandle = null;
    this.phase = 'active';
    this.checkingStep = null;
    this.errorMessage = null;
    this.emit(deps.onStateChange);
    return { started: true, reason: 'started' };
  }

  endCall(onStateChange?: (snapshot: CallSessionSnapshot) => void) {
    this.attemptId += 1;
    this.abortController?.abort();
    this.abortController = null;
    this.activeMicHandle?.release();
    this.activeMicHandle = null;
    this.checkingStep = null;
    this.errorMessage = null;
    this.phase = 'ended';
    this.emit(onStateChange);
  }
}
