import { createMockProvider } from './mock-provider.js';
import { createApifyProvider } from './apify-provider.js';
import { createOpenScraperProvider } from './openscraper-provider.js';
import { createWebhookProvider } from './webhook-provider.js';

const REGISTRY = {
  mock: createMockProvider,
  apify: createApifyProvider,
  openscraper: createOpenScraperProvider,
  webhook: createWebhookProvider
};

/**
 * Instancie la liste des providers actifs déclarés dans `ACTIVE_PROVIDERS` (ex: `mock` ou `apify,webhook`).
 *
 * @param {string} [activeProvidersCsv] - Liste séparée par des virgules.
 * @param {object} [providerOptions={}] - Options par nom de provider.
 * @returns {Array<object>} Providers prêts à être interrogés.
 */
export function resolveProviders(activeProvidersCsv, providerOptions = {}) {
  const rawList = activeProvidersCsv ?? process.env.ACTIVE_PROVIDERS ?? 'mock';
  const names = rawList
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);

  if (names.length === 0) {
    throw new Error('Aucun provider actif configuré dans ACTIVE_PROVIDERS.');
  }

  return names.map((name) => {
    const factory = REGISTRY[name];
    if (!factory) {
      throw new Error(
        `Provider inconnu "${name}". Providers disponibles : ${Object.keys(REGISTRY).join(', ')}`
      );
    }
    return factory(providerOptions[name] || {});
  });
}
