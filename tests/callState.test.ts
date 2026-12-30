import test from 'node:test';
import assert from 'node:assert/strict';
import {
  CallStartCoordinator,
  mapMicPermissionError,
  parseStatusResponse,
  type MicStreamHandle,
  type ParsedStatusResult,
} from '../src/call/callState.ts';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const OK_STATUS: ParsedStatusResult = {
  ok: true,
  status: {
    ok: true,
    configured: true,
    providerReachable: true,
    primaryModel: 'gemini-3.1-flash-lite',
    backupModel: 'gemini-3.5-flash-lite',
    missingModels: [],
  },
  error: null,
};

test('parseStatusResponse rejects HTML from plain npm run dev instead of faking ready', () => {
  const result = parseStatusResponse(200, 'text/html; charset=utf-8', '<!doctype html><html></html>');
  assert.strictEqual(result.ok, false);
  assert.match(result.error ?? '', /vercel dev/i);
});

test('parseStatusResponse accepts valid 200 JSON when configured and reachable', () => {
  const body = JSON.stringify({
    ok: true,
    configured: true,
    providerReachable: true,
    primaryModel: 'gemini-3.1-flash-lite',
  });
  const result = parseStatusResponse(200, 'application/json', body);
  assert.strictEqual(result.ok, true);
  assert.strictEqual(result.error, null);
});

test('parseStatusResponse reports error when server returns 503 or unconfigured', () => {
  const body = JSON.stringify({
    ok: false,
    configured: false,
    providerReachable: false,
    error: 'GEMINI_API_KEY is not configured on the server.',
  });
  const result = parseStatusResponse(503, 'application/json', body);
  assert.strictEqual(result.ok, false);
  assert.match(result.error ?? '', /not configured/i);
});

test('mapMicPermissionError maps blocked and missing mic errors clearly', () => {
  const blocked = new Error('Permission denied');
  blocked.name = 'NotAllowedError';
  assert.match(mapMicPermissionError(blocked), /blocked/i);

  const missing = new Error('Device not found');
  missing.name = 'NotFoundError';
  assert.match(mapMicPermissionError(missing), /no microphone/i);
});

test('CallStartCoordinator prevents duplicate calls when Start Call is clicked twice', async () => {
  const coordinator = new CallStartCoordinator();
  const statusGate = deferred<ParsedStatusResult>();
  let statusCalls = 0;
  let micCalls = 0;
  let released = false;

  const firstAttempt = coordinator.startCall({
    hasSpeechSupport: true,
    checkStatus: () => {
      statusCalls += 1;
      return statusGate.promise;
    },
    requestMicPermission: async () => {
      micCalls += 1;
      return {
        release: () => {
          released = true;
        },
      };
    },
  });

  // Second click while first is still checking
  const secondDuringCheck = await coordinator.startCall({
    hasSpeechSupport: true,
    checkStatus: async () => {
      statusCalls += 1;
      return OK_STATUS;
    },
    requestMicPermission: async () => {
      micCalls += 1;
      return { release: () => undefined };
    },
  });

  assert.strictEqual(secondDuringCheck.started, false);
  assert.strictEqual(secondDuringCheck.reason, 'already_in_progress');
  assert.strictEqual(statusCalls, 1);

  statusGate.resolve(OK_STATUS);
  const firstResult = await firstAttempt;
  assert.strictEqual(firstResult.started, true);
  assert.strictEqual(coordinator.getSnapshot().phase, 'active');
  assert.strictEqual(micCalls, 1);
  assert.strictEqual(released, true);

  // Third click while already active must also be ignored
  const thirdWhileActive = await coordinator.startCall({
    hasSpeechSupport: true,
    checkStatus: async () => {
      statusCalls += 1;
      return OK_STATUS;
    },
    requestMicPermission: async () => {
      micCalls += 1;
      return { release: () => undefined };
    },
  });
  assert.strictEqual(thirdWhileActive.started, false);
  assert.strictEqual(thirdWhileActive.reason, 'already_in_progress');
  assert.strictEqual(statusCalls, 1);
  assert.strictEqual(micCalls, 1);
});

test('CallStartCoordinator cancels pending status check when End Call is clicked during startup', async () => {
  const coordinator = new CallStartCoordinator();
  const statusGate = deferred<ParsedStatusResult>();
  let abortedObserved = false;
  let micCalled = false;

  const startPromise = coordinator.startCall({
    hasSpeechSupport: true,
    checkStatus: (signal) => {
      signal.addEventListener('abort', () => {
        abortedObserved = true;
      });
      return statusGate.promise;
    },
    requestMicPermission: async () => {
      micCalled = true;
      return { release: () => undefined };
    },
  });

  assert.strictEqual(coordinator.getSnapshot().phase, 'checking');
  coordinator.endCall();
  assert.strictEqual(abortedObserved, true);
  assert.strictEqual(coordinator.getSnapshot().phase, 'ended');

  // Even after status resolves OK late, call must NEVER become active
  statusGate.resolve(OK_STATUS);
  const outcome = await startPromise;
  assert.strictEqual(outcome.started, false);
  assert.strictEqual(outcome.reason, 'cancelled');
  assert.strictEqual(micCalled, false);
  assert.strictEqual(coordinator.getSnapshot().phase, 'ended');
});

test('CallStartCoordinator cancels pending mic permission and releases late stream on End Call', async () => {
  const coordinator = new CallStartCoordinator();
  const micGate = deferred<MicStreamHandle>();
  let lateStreamReleased = false;

  const startPromise = coordinator.startCall({
    hasSpeechSupport: true,
    checkStatus: async () => OK_STATUS,
    requestMicPermission: () => micGate.promise,
  });

  // Let status microtask finish so startup reaches requestMicPermission
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.strictEqual(coordinator.getSnapshot().phase, 'checking');

  coordinator.endCall();
  assert.strictEqual(coordinator.getSnapshot().phase, 'ended');

  micGate.resolve({
    release: () => {
      lateStreamReleased = true;
    },
  });
  const outcome = await startPromise;
  assert.strictEqual(outcome.started, false);
  assert.strictEqual(outcome.reason, 'cancelled');
  assert.strictEqual(lateStreamReleased, true);
  assert.strictEqual(coordinator.getSnapshot().phase, 'ended');
});

test('CallStartCoordinator surfaces clear error when mic permission is blocked', async () => {
  const coordinator = new CallStartCoordinator();
  const outcome = await coordinator.startCall({
    hasSpeechSupport: true,
    checkStatus: async () => OK_STATUS,
    requestMicPermission: async () => {
      const err = new Error('Permission denied');
      err.name = 'NotAllowedError';
      throw err;
    },
  });

  assert.strictEqual(outcome.started, false);
  assert.strictEqual(outcome.reason, 'mic_failed');
  assert.strictEqual(coordinator.getSnapshot().phase, 'error');
  assert.match(coordinator.getSnapshot().errorMessage ?? '', /blocked/i);
});
