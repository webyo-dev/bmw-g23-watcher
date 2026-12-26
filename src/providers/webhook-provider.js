import fs from 'node:fs';
import path from 'node:path';
import { fetchWithRetry } from '../utils/http.js';
import { normalizeRawListing } from './base-provider.js';

/**
 * Provider Webhook / Flux JSON local alimenté par une extension navigateur ou un relais résidentiel
 * (ex: script local poussant les annonces JSON vers le VPS OVH via HTTPS/Tailscale).
 *
 * @param {object} [options={}] - Options injectables.
 * @returns {object} Instance du provider Webhook.
 */
export function createWebhookProvider(options = {}) {
  const feedUrl = options.feedUrl ?? process.env.WEBHOOK_FEED_URL;
  const feedFile = options.feedFile ?? process.env.WEBHOOK_FEED_FILE;
  const bearerToken = options.bearerToken ?? process.env.WEBHOOK_BEARER_TOKEN;

  return {
    name: 'webhook',

    /**
     * Lit les annonces déposées dans le flux Webhook distant ou fichier spool JSON local.
     *
     * @yields {{ page: number, totalPages: number, items: Array<object> }}
     */
    async *fetchPages() {
      let rawItems = [];

      if (feedUrl) {
        const headers = { Accept: 'application/json' };
        if (bearerToken) {
          headers.Authorization = `Bearer ${bearerToken}`;
        }
        const response = await fetchWithRetry(
          feedUrl,
          { headers },
          { fetchImpl: options.fetchImpl }
        );
        const data = await response.json();
        rawItems = Array.isArray(data) ? data : data.items || [];
      } else if (feedFile) {
        const resolved = path.resolve(process.cwd(), feedFile);
        if (fs.existsSync(resolved)) {
          const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
          rawItems = Array.isArray(parsed) ? parsed : parsed.items || [];
        }
      } else {
        throw new Error(
          'Provider Webhook mal configuré : renseigner WEBHOOK_FEED_URL ou WEBHOOK_FEED_FILE dans .env'
        );
      }

      yield {
        page: 1,
        totalPages: 1,
        items: rawItems.map((raw) => normalizeRawListing(raw, 'webhook'))
      };
    }
  };
}
