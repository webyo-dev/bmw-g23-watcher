import { logger } from '../utils/logger.js';
import { buildAlertContent } from './formatter.js';
import { sendDiscordAlert } from './discord.js';
import { sendTelegramAlert } from './telegram.js';
import { sendNtfyAlert } from './ntfy.js';

/**
 * Diffuse une alerte vers tous les canaux configurés (Discord, Telegram, ntfy).
 * En l'absence de canal externe configuré, affiche un aperçu structuré dans les logs.
 *
 * @param {object} event - Événement d'alerte.
 * @param {object} [options={}] - Options injectables pour les tests (`fetchImpl`, `channelOptions`, `silentIfUnconfigured`).
 * @returns {Promise<{ content: object, results: Array<object>, anyExternalSent: boolean }>}
 */
export async function dispatchAlert(event, options = {}) {
  const content = buildAlertContent(event);
  const channelOpts = options.channelOptions || {};
  const sharedFetch = options.fetchImpl ? { fetchImpl: options.fetchImpl } : {};

  const senders = [
    () => sendDiscordAlert(content, { ...sharedFetch, ...channelOpts.discord }),
    () => sendTelegramAlert(content, { ...sharedFetch, ...channelOpts.telegram }),
    () => sendNtfyAlert(content, { ...sharedFetch, ...channelOpts.ntfy })
  ];

  const results = [];
  for (const sendFn of senders) {
    try {
      results.push(await sendFn());
    } catch (error) {
      logger.error(`Échec d'envoi sur un canal d'alerte : ${error.message}`);
      results.push({ channel: 'unknown', sent: false, error: error.message });
    }
  }

  const anyExternalSent = results.some((r) => r.sent);
  if (!anyExternalSent && !options.silentIfUnconfigured) {
    logger.info(`[ALERTE CONSOLE - Aucun canal externe configuré]\n${content.plainText}`);
  }

  return { content, results, anyExternalSent };
}
