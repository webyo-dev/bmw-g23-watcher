import { logger } from './logger.js';

/**
 * Pause asynchrone en millisecondes.
 *
 * @param {number} ms - Durée de l'attente.
 * @returns {Promise<void>}
 */
export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Exécute une requête HTTP avec gestion du timeout, du rate-limiting (HTTP 429 / Retry-After)
 * et d'un backoff exponentiel avec jitter pour résister aux coupures transitoires.
 *
 * @param {string} url - URL cible.
 * @param {RequestInit} [options={}] - Options `fetch`.
 * @param {object} [retryConfig={}] - Configuration de réessai.
 * @param {number} [retryConfig.maxRetries] - Nombre maximal de tentatives supplémentaires.
 * @param {number} [retryConfig.baseDelayMs] - Délai de base en ms.
 * @param {number} [retryConfig.timeoutMs] - Timeout par requête en ms.
 * @param {typeof fetch} [retryConfig.fetchImpl] - Implémentation `fetch` injectable pour les tests.
 * @returns {Promise<Response>} Réponse HTTP validée (2xx).
 */
export async function fetchWithRetry(url, options = {}, retryConfig = {}) {
  const maxRetries = retryConfig.maxRetries ?? Number(process.env.HTTP_MAX_RETRIES || 4);
  const baseDelayMs = retryConfig.baseDelayMs ?? Number(process.env.HTTP_BASE_DELAY_MS || 800);
  const timeoutMs = retryConfig.timeoutMs ?? Number(process.env.HTTP_TIMEOUT_MS || 15000);
  const fetchFn = retryConfig.fetchImpl ?? globalThis.fetch;

  let attempt = 0;

  while (true) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetchFn(url, {
        ...options,
        signal: controller.signal
      });

      if (response.ok) {
        return response;
      }

      const isRetryable = response.status === 429 || response.status >= 500;
      if (!isRetryable || attempt >= maxRetries) {
        const errorBody = await response.text().catch(() => '');
        throw new Error(
          `Erreur HTTP ${response.status} sur ${url}${errorBody ? ` : ${errorBody.slice(0, 250)}` : ''}`
        );
      }

      const retryAfterHeader = response.headers?.get?.('retry-after');
      const retryAfterMs = retryAfterHeader && !Number.isNaN(Number(retryAfterHeader))
        ? Number(retryAfterHeader) * 1000
        : null;

      const jitter = Math.floor(Math.random() * 250);
      const waitMs = retryAfterMs ?? baseDelayMs * 2 ** attempt + jitter;

      logger.warn(`HTTP ${response.status} reçu, nouvel essai dans ${waitMs} ms`, {
        attempt: attempt + 1,
        maxRetries
      });

      attempt += 1;
      await sleep(waitMs);
    } catch (error) {
      const isAbortOrNetwork =
        error.name === 'AbortError' ||
        error.name === 'TypeError' ||
        /fetch|network|timeout|ECONNRESET|ETIMEDOUT/i.test(error.message);

      if (!isAbortOrNetwork || attempt >= maxRetries) {
        throw error;
      }

      const jitter = Math.floor(Math.random() * 250);
      const waitMs = baseDelayMs * 2 ** attempt + jitter;

      logger.warn(`Erreur réseau transitoire (${error.message}), nouvel essai dans ${waitMs} ms`, {
        attempt: attempt + 1,
        maxRetries
      });

      attempt += 1;
      await sleep(waitMs);
    } finally {
      clearTimeout(timer);
    }
  }
}
