/**
 * Convertit une valeur brute de prix ou de kilométrage en entier propre.
 *
 * @param {string|number|null|undefined} raw - Valeur brute (ex: `"48 900 €"` ou `48900`).
 * @returns {number|null} Entier nettoyé ou `null`.
 */
function parseNumericField(raw) {
  if (Array.isArray(raw)) {
    return raw.length > 0 ? parseNumericField(raw[0]) : null;
  }
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Math.round(raw);
  }
  if (typeof raw === 'string') {
    const digits = raw.replace(/[^\d]/g, '');
    return digits ? Number(digits) : null;
  }
  return null;
}

/**
 * Normalise un objet brut provenant d'une API tierce (Apify, OpenScraper, Webhook, Mock)
 * vers le contrat interne uniforme attendu par le pipeline de filtrage.
 *
 * @param {object} item - Objet brut issu du provider.
 * @param {string} defaultSource - Nom du provider par défaut.
 * @returns {object} Annonce normalisée.
 */
export function normalizeRawListing(item, defaultSource = 'unknown') {
  const externalId = String(
    item.externalId ??
      item.external_id ??
      item.list_id ??
      item.classifiedId ??
      item.uniqueRef ??
      item.id ??
      item.adId ??
      item.url ??
      ''
  ).trim();

  if (!externalId) {
    throw new Error(`Annonce sans identifiant externe exploitable (provider: ${defaultSource})`);
  }

  let detectedSource = item.source || item.portal || '';
  if (!detectedSource) {
    const urlStr = String(item.url || item.link || '').toLowerCase();
    const dataSource = String(item.data_source || '').toLowerCase();
    if (dataSource.includes('leboncoin') || urlStr.includes('leboncoin.fr')) {
      detectedSource = 'leboncoin';
    } else if (urlStr.includes('lacentrale.fr')) {
      detectedSource = 'lacentrale';
    } else if (urlStr.includes('autoscout24')) {
      detectedSource = 'autoscout24';
    } else if (urlStr.includes('bmw.fr') || urlStr.includes('stocklocator_uc')) {
      detectedSource = 'bmw-occasion';
    } else if (urlStr.includes('leparking.fr')) {
      detectedSource = 'leparking';
    } else if (urlStr.includes('bymycar.fr')) {
      detectedSource = 'bymycar';
    } else if (urlStr.includes('mobile.de')) {
      detectedSource = 'mobile.de';
    } else {
      detectedSource = defaultSource;
    }
  }

  // Construit un titre fiable y compris pour La Centrale (detailedModel + version)
  const fallbackLaCentraleTitle = [
    item.detailedModel || item.commercialName || [item.make, item.model].filter(Boolean).join(' '),
    item.version
  ]
    .filter(Boolean)
    .join(' ');
  const title = String(
    item.title || item.subject || item.headline || fallbackLaCentraleTitle || ''
  ).trim();

  // Concatène description + équipements structurés (AutoScout24, La Centrale) si description texte vide
  const descParts = [item.descriptionText || item.description || item.body || item.text || ''];
  if (!descParts[0] && item.category) {
    descParts.push(item.category);
  }
  if (item.bodyType && !String(descParts[0]).toLowerCase().includes(String(item.bodyType).toLowerCase())) {
    descParts.push(String(item.bodyType));
  }
  const description = descParts.filter(Boolean).join('\n').trim();

  const color =
    item.color ??
    item.vehicule_color ??
    item.externalColor ??
    item.exteriorColor ??
    item.manufacturerColour ??
    item.colour ??
    null;

  return {
    source: String(detectedSource).toLowerCase(),
    externalId,
    url: String(item.url || item.link || `https://example.invalid/listing/${externalId}`),
    title,
    description,
    price: parseNumericField(item.price_euros ?? item.priceEur ?? item.rawPrice ?? item.price),
    mileage: parseNumericField(item.mileage ?? item.milage ?? item.mileageKm ?? item.km),
    firstRegistration:
      item.firstRegistration ??
      item.first_registration ??
      item.issuance_date ??
      item.registrationDate ??
      item.yearMonth ??
      null,
    year: item.year ?? item.regdate ?? null,
    engine: item.engine ?? item.motorisation ?? item.modelVersion ?? item.version ?? null,
    color,
    trim: item.trim ?? item.trimLevel ?? item.finition ?? null,
    publishedAt:
      item.publishedAt ??
      item.published_at ??
      item.first_publication_date ??
      item.firstOnlineDate ??
      item.createdAt ??
      null,
    rawJson: item
  };
}
