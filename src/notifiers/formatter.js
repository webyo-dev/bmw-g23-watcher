/**
 * Formate un montant en euros selon la locale française (ex: `48 500 €`).
 *
 * @param {number|null|undefined} amount - Montant en euros.
 * @returns {string} Chaîne formatée.
 */
export function formatEur(amount) {
  if (typeof amount !== 'number' || !Number.isFinite(amount)) {
    return 'N/C';
  }
  return `${Math.round(amount).toLocaleString('fr-FR')} €`;
}

/**
 * Formate un kilométrage en français (ex: `24 800 km`).
 *
 * @param {number|null|undefined} km - Kilométrage.
 * @returns {string} Chaîne formatée.
 */
export function formatKm(km) {
  if (typeof km !== 'number' || !Number.isFinite(km)) {
    return 'N/C';
  }
  return `${Math.round(km).toLocaleString('fr-FR')} km`;
}

/**
 * Formate l'écart de prix par rapport à la médiane du backfill.
 *
 * @param {number|null} deltaEur - Écart en euros (négatif = sous la médiane).
 * @param {number|null} deltaPct - Écart en pourcentage.
 * @param {number|null} medianPrice - Prix médian de référence.
 * @returns {string} Texte d'écart lisible.
 */
function formatMedianDelta(deltaEur, deltaPct, medianPrice) {
  if (typeof deltaEur !== 'number' || typeof medianPrice !== 'number') {
    return 'Baseline insuffisante';
  }
  const sign = deltaEur > 0 ? '+' : '';
  const qualifier = deltaEur <= 0 ? 'sous la médiane' : 'au-dessus de la médiane';
  return `${sign}${formatEur(deltaEur)} (${sign}${deltaPct}%) — ${qualifier} (${formatEur(medianPrice)})`;
}

/**
 * Construit les libellés et métadonnées normalisés d'une alerte BMW G23,
 * réutilisés par Discord, Telegram et ntfy.
 *
 * @param {object} event - Événement généré par le watcher.
 * @returns {object} Payload formaté multi-canal.
 */
export function buildAlertContent(event) {
  const {
    type, // 'new_listing' | 'price_drop' | 'threshold_crossed'
    listing,
    previousPrice,
    priceDeltaEur,
    priceDeltaPct,
    medianPrice,
    curvedDisplayStatus,
    mSportStatus,
    summary
  } = event;

  let headerLabel = '🚨 Nouvelle annonce';
  let accentColor = 0x1e88e5; // Bleu BMW

  if (type === 'price_drop') {
    const drop = typeof previousPrice === 'number' ? previousPrice - listing.price : 0;
    headerLabel = `📉 Baisse de prix (-${formatEur(drop)})`;
    accentColor = 0x2e7d32; // Vert
  } else if (type === 'threshold_crossed') {
    headerLabel = '🎯 Passage sous 50 000 €';
    accentColor = 0xf57c00; // Orange vif
  }

  const priceLine =
    typeof previousPrice === 'number' && previousPrice !== listing.price
      ? `${formatEur(listing.price)} (était ${formatEur(previousPrice)})`
      : formatEur(listing.price);

  const medianLine = formatMedianDelta(priceDeltaEur, priceDeltaPct, medianPrice);
  const scoreLine = `${Number(listing.score).toFixed(1)}/10`;
  const registrationLine = listing.firstRegistration || 'N/C';
  const mileageLine = formatKm(listing.mileage);
  const engineLine = listing.engine || 'N/C';
  const sourceLine = String(listing.source || '').toUpperCase();

  const plainLines = [
    `${headerLabel} — ${listing.title}`,
    `• Prix : ${priceLine}`,
    `• Écart vs médiane : ${medianLine}`,
    `• 1ère MEC : ${registrationLine} | Kilométrage : ${mileageLine} | Moteur : ${engineLine}`,
    `• Score : ${scoreLine} | Source : ${sourceLine}`,
    `• Curved Display : ${curvedDisplayStatus}`,
    `• Pack M Sport : ${mSportStatus}`
  ];

  if (summary) {
    plainLines.push(`• Analyse : ${summary}`);
  }
  plainLines.push(`• Lien : ${listing.url}`);

  return {
    headerLabel,
    accentColor,
    priceLine,
    medianLine,
    scoreLine,
    registrationLine,
    mileageLine,
    engineLine,
    sourceLine,
    curvedDisplayStatus,
    mSportStatus,
    summary: summary || '',
    url: listing.url,
    title: listing.title,
    plainText: plainLines.join('\n')
  };
}
