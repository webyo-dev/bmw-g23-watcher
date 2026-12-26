import { fetchWithRetry, sleep } from '../utils/http.js';
import { normalizeRawListing } from './base-provider.js';

/**
 * Provider générique pour une API REST de scraping automobile tierce (type OpenScraper / proxy résidentiel managé).
 *
 * @param {object} [options={}] - Options injectables.
 * @returns {object} Instance du provider OpenScraper.
 */
export function createOpenScraperProvider(options = {}) {
  const apiUrl = options.apiUrl ?? process.env.OPENSCRAPER_API_URL;
  const apiKey = options.apiKey ?? process.env.OPENSCRAPER_API_KEY;
  const pageSize = Number(options.pageSize ?? 50);

  return {
    name: 'openscraper',

    /**
     * Pagine les résultats de l'API OpenScraper avec backoff exponentiel sur HTTP 429/5xx.
     *
     * @param {object} params - Paramètres (`mode`, `months`).
     * @yields {{ page: number, totalPages: number|null, items: Array<object> }}
     */
    async *fetchPages({ mode = 'watch', months = 6 } = {}) {
      if (!apiUrl || !apiKey) {
        throw new Error(
          'Provider OpenScraper mal configuré : renseigner OPENSCRAPER_API_URL et OPENSCRAPER_API_KEY dans .env'
        );
      }

      const maxPages = mode === 'backfill' ? 40 : 3;
      let page = 1;

      while (page <= maxPages) {
        const url = new URL(apiUrl);
        url.searchParams.set('query', 'BMW Serie 4 Cabriolet G23 M Sport');
        url.searchParams.set('minRegistration', '2023-10');
        url.searchParams.set('page', String(page));
        url.searchParams.set('limit', String(pageSize));
        if (mode === 'backfill') {
          url.searchParams.set('months', String(months));
        }

        const response = await fetchWithRetry(
          url.toString(),
          {
            headers: {
              Accept: 'application/json',
              'X-API-Key': apiKey
            }
          },
          { fetchImpl: options.fetchImpl }
        );

        const payload = await response.json();
        const rawItems = Array.isArray(payload) ? payload : payload.items || payload.results || [];
        if (rawItems.length === 0) {
          break;
        }

        const items = rawItems.map((raw) => normalizeRawListing(raw, 'openscraper'));
        const totalPages = payload.totalPages ?? null;

        yield {
          page,
          totalPages,
          items
        };

        if ((totalPages && page >= totalPages) || rawItems.length < pageSize) {
          break;
        }

        page += 1;
        await sleep(300);
      }
    }
  };
}
