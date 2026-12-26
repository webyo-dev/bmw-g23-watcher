import { fetchWithRetry } from '../utils/http.js';

/**
 * Encode une valeur d'en-tête HTTP non-ASCII (ex: emojis/accents dans ntfy `Title`)
 * au format RFC 2047 UTF-8 Base64 si nécessaire.
 *
 * @param {string} value - Valeur d'en-tête.
 * @returns {string} Valeur sûre pour l'en-tête HTTP.
 */
function encodeHeaderValue(value) {
  const str = String(value || '').replace(/[\r\n]+/g, ' ').trim();
  // eslint-disable-next-line no-control-regex
  if (/^[\x20-\x7E]*$/.test(str)) {
    return str;
  }
  return `=?UTF-8?B?${Buffer.from(str, 'utf8').toString('base64')}?=`;
}

/**
 * Envoie une notification push via `ntfy` (compatible `ntfy.sh` ou instance auto-hébergée sur VPS).
 *
 * @param {object} content - Contenu formaté issu de `buildAlertContent`.
 * @param {object} [options={}] - Options injectables (`serverUrl`, `topic`, `accessToken`, `fetchImpl`).
 * @returns {Promise<{ channel: string, sent: boolean }>}
 */
export async function sendNtfyAlert(content, options = {}) {
  const serverUrl = (
    options.serverUrl ??
    process.env.NTFY_SERVER_URL ??
    'https://ntfy.sh'
  ).replace(/\/$/, '');
  const topic = options.topic ?? process.env.NTFY_TOPIC;
  const accessToken = options.accessToken ?? process.env.NTFY_ACCESS_TOKEN;

  if (!topic) {
    return { channel: 'ntfy', sent: false };
  }

  const headers = {
    Title: encodeHeaderValue(`${content.headerLabel} (${content.priceLine})`),
    Priority: 'high',
    Tags: 'car,sparkles',
    Click: content.url
  };

  if (accessToken) {
    headers.Authorization = `Bearer ${accessToken}`;
  }

  await fetchWithRetry(
    `${serverUrl}/${encodeURIComponent(topic)}`,
    {
      method: 'POST',
      headers,
      body: content.plainText
    },
    { fetchImpl: options.fetchImpl }
  );

  return { channel: 'ntfy', sent: true };
}
