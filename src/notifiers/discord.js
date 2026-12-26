import { fetchWithRetry } from '../utils/http.js';

/**
 * Envoie une alerte enrichie sous forme d'embed Discord via Webhook.
 *
 * @param {object} content - Contenu formaté issu de `buildAlertContent`.
 * @param {object} [options={}] - Options injectables (`webhookUrl`, `fetchImpl`).
 * @returns {Promise<{ channel: string, sent: boolean }>}
 */
export async function sendDiscordAlert(content, options = {}) {
  const webhookUrl = options.webhookUrl ?? process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) {
    return { channel: 'discord', sent: false };
  }

  const embed = {
    title: `${content.headerLabel} — ${content.title}`.slice(0, 256),
    url: content.url,
    color: content.accentColor,
    fields: [
      { name: 'Prix', value: content.priceLine, inline: true },
      { name: 'Score', value: content.scoreLine, inline: true },
      { name: 'Motorisation', value: content.engineLine, inline: true },
      { name: '1ère MEC', value: content.registrationLine, inline: true },
      { name: 'Kilométrage', value: content.mileageLine, inline: true },
      { name: 'Source', value: content.sourceLine, inline: true },
      { name: 'Écart vs médiane', value: content.medianLine, inline: false },
      { name: 'BMW Curved Display', value: content.curvedDisplayStatus, inline: true },
      { name: 'Pack M Sport', value: content.mSportStatus, inline: true }
    ],
    footer: {
      text: 'BMW Série 4 Cabriolet G23 Watcher'
    },
    timestamp: new Date().toISOString()
  };

  if (content.summary) {
    embed.description = content.summary.slice(0, 1000);
  }

  await fetchWithRetry(
    webhookUrl,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'BMW G23 Watcher',
        embeds: [embed]
      })
    },
    { fetchImpl: options.fetchImpl }
  );

  return { channel: 'discord', sent: true };
}
