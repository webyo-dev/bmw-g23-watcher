import { fetchWithRetry, sleep } from '../utils/http.js';
import { logger } from '../utils/logger.js';
import { normalizeRawListing } from './base-provider.js';

/**
 * Découpe une variable CSV (ex: `actor1,actor2,actor3`) en tableau propre.
 *
 * @param {string|Array<string>|undefined} raw - Valeur brute.
 * @returns {Array<string>} Liste nettoyée.
 */
function parseIdList(raw) {
  if (Array.isArray(raw)) {
    return raw.map((s) => String(s || '').trim()).filter(Boolean);
  }
  return String(raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Provider Apify permettant de consommer les résultats paginés d'un ou plusieurs Actors/Datasets Apify
 * (Leboncoin, La Centrale, AutoScout24, Mobile.de) sans jamais exposer l'IP OVH au site cible.
 *
 * @param {object} [options={}] - Configuration optionnelle (surcharge `.env`).
 * @returns {object} Instance du provider Apify.
 */
export function createApifyProvider(options = {}) {
  const token = options.apiToken ?? process.env.APIFY_API_TOKEN;
  const datasetIds = parseIdList(options.datasetId ?? process.env.APIFY_DATASET_ID);
  const actorIds = parseIdList(options.actorId ?? process.env.APIFY_ACTOR_ID);
  const baseUrl = (
    options.baseUrl ??
    process.env.APIFY_BASE_URL ??
    'https://api.apify.com/v2'
  ).replace(/\/$/, '');
  const limit = Number(options.pageSize ?? 100);

  return {
    name: 'apify',

    /**
     * Parcourt successivement chaque Actor/Dataset configuré et pagine leurs résultats (`offset` / `limit`).
     *
     * @param {object} params - Paramètres (`mode`, `months`).
     * @yields {{ page: number, totalPages: number|null, items: Array<object> }}
     */
    async *fetchPages({ mode = 'watch', months = 6 } = {}) {
      if (!token || (datasetIds.length === 0 && actorIds.length === 0)) {
        throw new Error(
          'Provider Apify mal configuré : renseigner APIFY_API_TOKEN et (APIFY_DATASET_ID ou APIFY_ACTOR_ID) dans .env'
        );
      }

      const targets = [
        ...datasetIds.map((id) => ({ kind: 'dataset', id })),
        ...actorIds.map((id) => ({ kind: 'actor', id }))
      ];

      const maxPagesPerTarget = mode === 'backfill' ? 50 : 5;
      const cutoffMs =
        mode === 'backfill'
          ? Date.now() - Number(months) * 31 * 24 * 60 * 60 * 1000
          : 0;

      let globalPage = 1;

      for (const target of targets) {
        let offset = 0;
        let pageForTarget = 1;

        try {
          while (pageForTarget <= maxPagesPerTarget) {
            const endpoint =
              target.kind === 'dataset'
                ? `${baseUrl}/datasets/${encodeURIComponent(target.id)}/items?offset=${offset}&limit=${limit}&clean=true`
                : `${baseUrl}/acts/${encodeURIComponent(target.id)}/runs/last/dataset/items?offset=${offset}&limit=${limit}&clean=true`;

            const response = await fetchWithRetry(
              endpoint,
              {
                headers: {
                  Accept: 'application/json',
                  Authorization: `Bearer ${token}`
                }
              },
              { fetchImpl: options.fetchImpl }
            );

            const rawItems = await response.json();
            if (!Array.isArray(rawItems) || rawItems.length === 0) {
              break;
            }

            const withinWindow = rawItems
              .map((raw) => normalizeRawListing(raw, 'apify'))
              .filter((item) => {
                if (mode !== 'backfill' || !item.publishedAt) {
                  return true;
                }
                const publishedMs = new Date(item.publishedAt).getTime();
                return Number.isNaN(publishedMs) || publishedMs >= cutoffMs;
              });

            yield {
              page: globalPage,
              totalPages: null,
              items: withinWindow
            };

            if (rawItems.length < limit) {
              break;
            }

            offset += limit;
            pageForTarget += 1;
            globalPage += 1;
            await sleep(250);
          }
        } catch (error) {
          if (targets.length === 1) {
            throw error;
          }
          logger.error(
            `Erreur sur la cible Apify "${target.id}" (les autres continuent) : ${error.message}`
          );
        }
      }
    }
  };
}
