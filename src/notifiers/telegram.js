import { fetchWithRetry } from '../utils/http.js';

/**
 * Échappe les caractères spéciaux HTML pour Telegram `parse_mode: 'HTML'`.
 *
 * @param {string} value - Texte brut.
 * @returns {string} Texte échappé.
 */
function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

/**
 * Envoie une alerte formatée HTML via l'API Telegram Bot.
 *
 * @param {object} content - Contenu formaté issu de `buildAlertContent`.
 * @param {object} [options={}] - Options injectables (`botToken`, `chatId`, `fetchImpl`).
 * @returns {Promise<{ channel: string, sent: boolean }>}
 */
export async function sendTelegramAlert(content, options = {}) {
  const botToken = options.botToken ?? process.env.TELEGRAM_BOT_TOKEN;
  const chatId = options.chatId ?? process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId) {
    return { channel: 'telegram', sent: false };
  }

  const lines = [
    `<b>${escapeHtml(content.headerLabel)}</b>`,
    `<b>${escapeHtml(content.title)}</b>`,
    '',
    `<b>Prix :</b> ${escapeHtml(content.priceLine)}`,
    `<b>Écart vs médiane :</b> ${escapeHtml(content.medianLine)}`,
    `<b>1ère MEC :</b> ${escapeHtml(content.registrationLine)} | <b>Km :</b> ${escapeHtml(content.mileageLine)} | <b>Moteur :</b> ${escapeHtml(content.engineLine)}`,
    `<b>Score :</b> ${escapeHtml(content.scoreLine)} | <b>Source :</b> ${escapeHtml(content.sourceLine)}`,
    `<b>Curved Display :</b> ${escapeHtml(content.curvedDisplayStatus)}`,
    `<b>Pack M Sport :</b> ${escapeHtml(content.mSportStatus)}`
  ];

  if (content.summary) {
    lines.push(`<b>Analyse :</b> ${escapeHtml(content.summary)}`);
  }
  lines.push('', `<a href="${escapeHtml(content.url)}">Voir l'annonce directe</a>`);

  const endpoint = `https://api.telegram.org/bot${encodeURIComponent(botToken)}/sendMessage`;

  await fetchWithRetry(
    endpoint,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: lines.join('\n'),
        parse_mode: 'HTML',
        disable_web_page_preview: false
      })
    },
    { fetchImpl: options.fetchImpl }
  );

  return { channel: 'telegram', sent: true };
}
