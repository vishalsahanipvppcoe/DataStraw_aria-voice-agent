export const PRIMARY_MODEL = 'gemini-3.1-flash-lite';
export const BACKUP_MODEL = 'gemini-3.5-flash-lite';
export const GEMINI_MODELS_URL = 'https://generativelanguage.googleapis.com/v1beta/models';
const DEFAULT_TIMEOUT_MS = 5000;
const MAX_MODEL_PAGES = 5;

/**
 * Normalizes Gemini model names such as "models/gemini-3.1-flash-lite" to "gemini-3.1-flash-lite".
 * @param {string} rawName
 * @returns {string}
 */
function normalizeModelName(rawName) {
  return rawName.startsWith('models/') ? rawName.slice('models/'.length) : rawName;
}

/**
 * Checks Gemini API configuration and model availability using models.list (zero generation quota).
 * Sends the API key strictly in the x-goog-api-key header and never logs or returns it.
 * @param {{ apiKey?: string; fetchImpl?: typeof fetch; timeoutMs?: number }} [options]
 */
export async function checkGeminiStatus(options = {}) {
  const apiKey = options.apiKey?.trim() ?? '';
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const expectedModels = [PRIMARY_MODEL, BACKUP_MODEL];

  if (!apiKey) {
    return {
      httpStatus: 503,
      body: {
        ok: false,
        configured: false,
        providerReachable: false,
        primaryModel: PRIMARY_MODEL,
        backupModel: BACKUP_MODEL,
        missingModels: expectedModels,
        error: 'GEMINI_API_KEY is not configured on the server.',
      },
    };
  }

  try {
    /** @type {Set<string>} */
    const listedModels = new Set();
    let pageToken = '';

    for (let page = 0; page < MAX_MODEL_PAGES; page++) {
      const url = new URL(GEMINI_MODELS_URL);
      url.searchParams.set('pageSize', '100');
      if (pageToken) {
        url.searchParams.set('pageToken', pageToken);
      }

      const response = await fetchImpl(url.toString(), {
        method: 'GET',
        headers: {
          'x-goog-api-key': apiKey,
          Accept: 'application/json',
        },
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        return {
          httpStatus: 503,
          body: {
            ok: false,
            configured: true,
            providerReachable: false,
            primaryModel: PRIMARY_MODEL,
            backupModel: BACKUP_MODEL,
            missingModels: expectedModels,
            error: `Gemini API returned HTTP ${response.status}.`,
          },
        };
      }

      const payload =
        /** @type {{ models?: Array<{ name?: unknown }>; nextPageToken?: unknown }} */ (
          await response.json()
        );
      if (Array.isArray(payload.models)) {
        for (const item of payload.models) {
          if (typeof item?.name === 'string') {
            listedModels.add(normalizeModelName(item.name));
          }
        }
      }

      if (typeof payload.nextPageToken === 'string' && payload.nextPageToken.length > 0) {
        pageToken = payload.nextPageToken;
      } else {
        break;
      }
    }

    const missingModels = expectedModels.filter((model) => !listedModels.has(model));
    if (missingModels.length > 0) {
      return {
        httpStatus: 503,
        body: {
          ok: false,
          configured: true,
          providerReachable: true,
          primaryModel: PRIMARY_MODEL,
          backupModel: BACKUP_MODEL,
          missingModels,
          error: `Required Gemini model(s) not listed: ${missingModels.join(', ')}.`,
        },
      };
    }

    return {
      httpStatus: 200,
      body: {
        ok: true,
        configured: true,
        providerReachable: true,
        primaryModel: PRIMARY_MODEL,
        backupModel: BACKUP_MODEL,
        missingModels: [],
      },
    };
  } catch (err) {
    const isTimeout =
      err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');

    return {
      httpStatus: 503,
      body: {
        ok: false,
        configured: true,
        providerReachable: false,
        primaryModel: PRIMARY_MODEL,
        backupModel: BACKUP_MODEL,
        missingModels: expectedModels,
        error: isTimeout
          ? 'Gemini API status check timed out.'
          : 'Unable to reach Gemini API.',
      },
    };
  }
}
