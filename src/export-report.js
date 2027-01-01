import fs from 'node:fs';
import path from 'node:path';
import { loadDotEnv, loadSearchConfig } from './utils/config-loader.js';
import { openDatabase } from './db/database.js';
import { createListingsRepository } from './db/listings-repo.js';
import { formatEur, formatKm } from './notifiers/formatter.js';
import { logger } from './utils/logger.js';

/**
 * Échappe les caractères HTML spéciaux pour un rendu sûr.
 *
 * @param {unknown} value - Valeur brute.
 * @returns {string} Chaîne échappée.
 */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Nettoie une cellule pour un tableau Markdown.
 *
 * @param {unknown} value - Valeur brute.
 * @returns {string} Chaîne sûre.
 */
function escapeMd(value) {
  return String(value ?? '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

/**
 * Sérialise des données JSON pour insertion sûre dans une balise `<script>`.
 *
 * @param {unknown} data - Données à sérialiser.
 * @returns {string} JSON échappé.
 */
function safeJsonForScript(data) {
  return JSON.stringify(data).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');
}

/**
 * Formate proprement la date de 1ère MEC en évitant l'affichage trompeur `YYYY-01`
 * lorsque la source (ex: La Centrale) ne fournit que l'année sans le mois.
 *
 * @param {object} row - Annonce issue de SQLite.
 * @returns {string} Date lisible (`YYYY-MM` ou `YYYY (mois N/C)`).
 */
function formatRegistration(row) {
  const reg = String(row?.first_registration || '').trim();
  if (!reg) return 'N/C';
  if (row?.source === 'lacentrale' && /^\d{4}-01$/.test(reg)) {
    return `${reg.slice(0, 4)} (mois N/C)`;
  }
  return reg;
}

/**
 * Extrait proprement le lieu du vendeur (ville / code postal / département + concession)
 * à partir de `raw_json` selon la structure de chaque portail.
 *
 * @param {object} row - Annonce issue de SQLite.
 * @returns {string} Localisation lisible ou `''`.
 */
function extractSellerLocation(row) {
  let raw = {};
  try {
    raw = typeof row?.raw_json === 'string' ? JSON.parse(row.raw_json) : (row?.raw_json || {});
  } catch {
    raw = {};
  }

  // Leboncoin
  if (raw.location_summary && String(raw.location_summary).trim()) {
    return String(raw.location_summary).trim();
  }
  if (raw.location && typeof raw.location === 'object') {
    if (raw.location.city_label) return String(raw.location.city_label).trim();
    const parts = [raw.location.city, raw.location.zipcode ? `(${raw.location.zipcode})` : ''].filter(Boolean);
    if (parts.length) return parts.join(' ');
  }

  // AutoScout24
  if (raw.address && typeof raw.address === 'object') {
    const city = raw.address.city || raw.location || '';
    const zip = raw.address.zip ? `(${raw.address.zip})` : '';
    const dealer = raw.dealer?.dealerName ? ` · ${raw.dealer.dealerName}` : '';
    const main = [city, zip].filter(Boolean).join(' ');
    if (main) return `${main}${dealer}`;
  }

  // La Centrale
  if (raw.departmentCode || raw.sellerName) {
    const dep = raw.departmentCode ? `Dép. ${raw.departmentCode}` : '';
    const seller = raw.sellerName ? String(raw.sellerName).trim() : '';
    return [dep, seller].filter(Boolean).join(' · ');
  }

  // Repli générique (string)
  if (typeof raw.location === 'string' && raw.location.trim()) {
    return raw.location.trim();
  }

  return '';
}

/**
 * Parse une date issue de SQLite (`YYYY-MM-DD`, `YYYY-MM-DD HH:mm:ss` ou ISO) de manière fiable.
 *
 * @param {string|null|undefined} raw - Chaîne date brute.
 * @returns {number|null} Timestamp en ms ou `null`.
 */
function parseDateMs(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  if (!s) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') : s;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Indique si une annonce a moins de 7 jours (selon `published_at`, ou à défaut `first_seen_at`).
 *
 * @param {object} row - Annonce SQLite.
 * @param {number} [nowMs=Date.now()] - Timestamp de référence.
 * @returns {{ isRecent: boolean, daysAgo: number|null, dateSource: 'published'|'seen'|null }}
 */
function getRecencyInfo(row, nowMs = Date.now()) {
  const pubMs = parseDateMs(row?.published_at);
  const seenMs = parseDateMs(row?.first_seen_at);
  const refMs = pubMs ?? seenMs;
  if (refMs === null) return { isRecent: false, daysAgo: null, dateSource: null };
  const diffMs = Math.max(0, nowMs - refMs);
  const daysAgo = Math.floor(diffMs / (24 * 60 * 60 * 1000));
  return {
    isRecent: diffMs <= 7 * 24 * 60 * 60 * 1000,
    daysAgo,
    dateSource: pubMs !== null ? 'published' : 'seen'
  };
}

/**
 * Détermine la disponibilité calculée d'une annonce à partir de `matched_options`
 * et de l'écart entre son `last_seen_at` et le dernier scan réussi de sa source.
 *
 * @param {object} row - Annonce issue de SQLite.
 * @param {Record<string, string>} latestSeenBySource - Dernier `last_seen_at` ISO par source.
 * @returns {{ availability: 'active'|'unavailable', lastSeenAt: string, inactiveSince: string|null, missingRuns: number }}
 */
function resolveListingAvailability(row, latestSeenBySource) {
  const lastSeenAt = row?.last_seen_at || '';
  const optAvail = row?.parsedOptions?.availability;
  const missingRuns = Number(row?.parsedOptions?.missingRuns || 0);
  const inactiveSince = row?.parsedOptions?.inactiveSince || null;

  if (optAvail === 'unavailable') {
    return { availability: 'unavailable', lastSeenAt, inactiveSince: inactiveSince || lastSeenAt || null, missingRuns: Math.max(1, missingRuns) };
  }

  const latestForSource = latestSeenBySource?.[row?.source];
  if (latestForSource && lastSeenAt) {
    const gapMs = Date.parse(latestForSource) - Date.parse(lastSeenAt);
    // Si l'annonce n'a pas été vue depuis au moins 12h alors que sa source a bien tourné ensuite
    if (Number.isFinite(gapMs) && gapMs >= 12 * 60 * 60 * 1000) {
      return { availability: 'unavailable', lastSeenAt, inactiveSince: inactiveSince || lastSeenAt, missingRuns: Math.max(1, missingRuns) };
    }
  }

  return { availability: 'active', lastSeenAt, inactiveSince: null, missingRuns: 0 };
}

/**
 * Construit les faits saillants (points forts + points à vérifier) d'une annonce à partir de ses données réelles.
 *
 * @param {object} row - Annonce issue de SQLite (avec `parsedOptions`).
 * @param {number|null} medianPrice - Prix médian du marché.
 * @returns {{ pros: Array<string>, checks: Array<string> }}
 */
function analyzeListingStrengths(row, medianPrice) {
  const pros = [];
  const checks = [];
  const text = `${row.title || ''} ${row.description || ''}`.toLowerCase();

  if (typeof medianPrice === 'number' && row.price < medianPrice) {
    const diff = medianPrice - row.price;
    const pct = Math.round((diff / medianPrice) * 100);
    if (diff >= 1000) {
      pros.push(`${formatEur(diff)} sous la médiane (-${pct}%)`);
    }
  }
  if (row.price < row.initial_price) {
    pros.push(`Baisse récente de ${formatEur(row.price - row.initial_price)}`);
  }
  if (typeof row.mileage === 'number' && row.mileage <= 20000) {
    pros.push(`Très faible kilométrage (${formatKm(row.mileage)})`);
  }
  if (/garantie\s*(bmw|premium\s+selection|24\s*mois|12\s*mois|constructeur|202[7-9])/i.test(text)) {
    pros.push('Garantie étendue / BMW mentionnée');
  }
  if (/\bpremi[eè]re\s+main\b|\b1[eè]re\s+main\b/i.test(text)) {
    pros.push('1ère main annoncée');
  }
  const opts = row.parsedOptions?.desirableOptions || [];
  if (opts.length > 0) {
    pros.push(`${opts.length} option(s) recherchée(s)`);
  }

  if (row.parsedOptions?.wheelStatus === '19_confirmed') {
    pros.push('Jantes 19" confirmées');
  }

  // Points de vérification automatiques utiles avant appel vendeur
  if (row.parsedOptions?.wheelStatus !== '19_confirmed') {
    checks.push('Vérifier sur photo si jantes 19" (taille non précisée)');
  }
  if (String(row.first_registration || '').startsWith('2023')) {
    checks.push('Vérifier sur photo le BMW Curved Display (iDrive 8)');
  }
  if (row.source === 'lacentrale') {
    checks.push('Mois exact de 1ère MEC non fourni par La Centrale');
  }
  if (!row.parsedOptions?.curvedDisplayMentioned && !String(row.first_registration || '').startsWith('2025') && !String(row.first_registration || '').startsWith('2026')) {
    checks.push('Confirmer l’écran incurvé sur les photos intérieur');
  }
  if (/hors\s+frais|frais\s+de\s+mise|carte\s+grise/i.test(text)) {
    checks.push('Vérifier les frais de mise à la route additionnels');
  }
  if (checks.length === 0) {
    checks.push('Vérifier l’historique d’entretien BMW et les options sur VIN');
  }

  return {
    pros: pros.slice(0, 3),
    checks: checks.slice(0, 2)
  };
}

/**
 * Calcule un comparatif gratuit multi-critères (0 € / sans clé API) pour faire ressortir
 * automatiquement les meilleures BMW Série 4 Cabriolet G23 de la base SQLite.
 *
 * @param {Array<object>} eligibleListings - Annonces éligibles `< 50 000 €`.
 * @param {object} baseline - Baseline de marché.
 * @returns {Array<object>} Sélection des gagnants par catégorie.
 */
function buildComparatorHighlights(eligibleListings, baseline) {
  if (eligibleListings.length === 0) {
    return [];
  }

  const medianPrice = baseline.medianPrice;
  const maxMileage = Math.max(...eligibleListings.map((r) => r.mileage || 0), 1);
  const minPrice = Math.min(...eligibleListings.map((r) => r.price));
  const maxPrice = Math.max(...eligibleListings.map((r) => r.price), minPrice + 1);

  const pickBest = (list, scoreFn) =>
    [...list].sort((a, b) => scoreFn(b) - scoreFn(a) || a.price - b.price)[0];

  const categories = [];
  const usedIds = new Set();

  const register = (key, badge, reason, row) => {
    if (!row) return;
    const analysis = analyzeListingStrengths(row, medianPrice);
    categories.push({
      key,
      badge,
      reason,
      isDuplicatePick: usedIds.has(row.id),
      row,
      pros: analysis.pros,
      checks: analysis.checks
    });
    usedIds.add(row.id);
  };

  // 1. Meilleur choix global (Score /10, puis prix, puis km)
  const bestOverall = [...eligibleListings].sort(
    (a, b) =>
      Number(b.score) - Number(a.score) ||
      a.price - b.price ||
      (a.mileage ?? 9e9) - (b.mileage ?? 9e9)
  )[0];
  register(
    'overall',
    '🏆 Meilleur choix global',
    `Score le plus élevé (${Number(bestOverall.score).toFixed(1)}/10) parmi les ${eligibleListings.length} annonces`,
    bestOverall
  );

  // 2. Meilleur rapport prix / km (pondération prix 50%, km 35%, score 15%)
  const valueCandidates = eligibleListings.filter((r) => typeof r.mileage === 'number' && r.mileage > 0);
  const bestValue = pickBest(valueCandidates.length ? valueCandidates : eligibleListings, (r) => {
    const priceNorm = 1 - (r.price - minPrice) / Math.max(1, maxPrice - minPrice);
    const kmNorm = 1 - (r.mileage ?? maxMileage) / maxMileage;
    const scoreNorm = Number(r.score || 0) / 10;
    return priceNorm * 0.5 + kmNorm * 0.35 + scoreNorm * 0.15;
  });
  register(
    'value',
    '💎 Meilleur rapport prix / km',
    `Équilibre optimal entre prix (${formatEur(bestValue.price)}) et kilométrage (${formatKm(bestValue.mileage)})`,
    bestValue
  );

  // 3. Prix le plus bas
  const cheapest = [...eligibleListings].sort((a, b) => a.price - b.price || (a.mileage ?? 9e9) - (b.mileage ?? 9e9))[0];
  register(
    'cheapest',
    '💰 Prix le plus bas',
    typeof medianPrice === 'number'
      ? `${formatEur(medianPrice - cheapest.price)} sous la médiane du marché`
      : 'Tarif d’entrée de la sélection',
    cheapest
  );

  // 4. Plus faible kilométrage
  const withKm = eligibleListings.filter((r) => typeof r.mileage === 'number' && r.mileage > 0);
  if (withKm.length > 0) {
    const lowestKm = [...withKm].sort((a, b) => a.mileage - b.mileage || a.price - b.price)[0];
    register(
      'lowest_km',
      '🛣️ Plus faible kilométrage',
      `Seulement ${formatKm(lowestKm.mileage)} au compteur`,
      lowestKm
    );
  }

  // 5. Plus récente (MEC décroissante, puis prix croissant)
  const newest = [...eligibleListings].sort(
    (a, b) =>
      String(b.first_registration || '').localeCompare(String(a.first_registration || '')) ||
      a.price - b.price
  )[0];
  register(
    'newest',
    '✨ Plus récente',
    `1ère mise en circulation : ${formatRegistration(newest)}`,
    newest
  );

  // 6. Mieux équipée (nombre d'options recherchées cabriolet)
  const mostEquipped = [...eligibleListings].sort(
    (a, b) =>
      (b.parsedOptions?.desirableOptions?.length || 0) -
        (a.parsedOptions?.desirableOptions?.length || 0) ||
      Number(b.score) - Number(a.score) ||
      a.price - b.price
  )[0];
  const optCount = mostEquipped?.parsedOptions?.desirableOptions?.length || 0;
  if (optCount > 0) {
    register(
      'equipped',
      '🎁 Mieux équipée',
      `${optCount} option(s) recherchée(s) détectée(s)`,
      mostEquipped
    );
  }

  return categories;
}

/**
 * Construit le rapport Markdown `ANNONCES.md` lisible directement sur GitHub (desktop & mobile).
 *
 * @param {object} params - Données de marché et annonces.
 * @returns {string} Contenu Markdown complet.
 */
function buildMarkdownReport({
  eligibleListings,
  watchedListings,
  baseline,
  comparator,
  maxAllowedExclusive,
  generatedAt,
  latestSeenBySource = {}
}) {
  const updatedStr = new Date(generatedAt).toLocaleString('fr-FR', {
    timeZone: 'Europe/Paris'
  });

  const lines = [
    '# BMW Série 4 Cabriolet (G23) — Toutes les annonces',
    '',
    `> Mis à jour le **${updatedStr}** (heure de Paris) · Critères : G23 Cabriolet **LCI** · \`>= 2024-03\` · Pack M Sport · Noir · \`< ${formatEur(maxAllowedExclusive)}\``,
    '',
    '| Indicateur | Valeur |',
    '| --- | --- |',
    `| **Annonces éligibles** | **${baseline.count}** |`,
    `| **Sous surveillance (≥ ${formatEur(maxAllowedExclusive)})** | ${baseline.overBudgetWatchCount} |`,
    `| **Prix médian** | **${formatEur(baseline.medianPrice)}** |`,
    `| **Prix moyen** | ${formatEur(baseline.avgPrice)} |`,
    `| **Fourchette** | ${formatEur(baseline.minPrice)} — ${formatEur(baseline.maxPrice)} |`,
    `| **Kilométrage moyen** | ${formatKm(baseline.avgMileage)} |`,
    `| **Score moyen** | ${baseline.avgScore}/10 |`,
    `| **Baisses détectées** | ${baseline.priceDropsCount} |`
  ];

  if (comparator.length > 0) {
    lines.push(
      '',
      '## Comparatif automatique — Meilleures affaires',
      '',
      '| Catégorie | Prix | 1ère MEC | Km | Score | Points forts | À vérifier | Annonce |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |'
    );
    for (const pick of comparator) {
      const r = pick.row;
      lines.push(
        `| **${escapeMd(pick.badge)}** | **${formatEur(r.price)}** | ${escapeMd(formatRegistration(r))} | ${formatKm(r.mileage)} | **${Number(r.score).toFixed(1)}/10** | ${escapeMd(pick.pros.join(' · ') || 'Conforme')} | ${escapeMd(pick.checks.join(' · '))} | [${escapeMd(r.title)}](${r.url}) |`
      );
    }
  }

  lines.push(
    '',
    '## Annonces éligibles (triées par score)',
    '',
    '| Score | Prix | Écart médiane | 1ère MEC | Km | Moteur | Lieu | Source | Annonce |',
    '| --- | --- | --- | --- | --- | --- | --- | --- | --- |'
  );

  const nowMs = Date.parse(generatedAt) || Date.now();
  for (const row of eligibleListings) {
    const avail = resolveListingAvailability(row, latestSeenBySource);
    const rec = getRecencyInfo(row, nowMs);
    const availPrefix = avail.availability === 'unavailable'
      ? `🚫 *(non vue depuis ${String(avail.lastSeenAt || '').slice(0, 10)})* `
      : (rec.isRecent ? `🆕 ` : '');
    const drop = row.price < row.initial_price ? ` *(📉 ${formatEur(row.price - row.initial_price)})*` : '';
    const priceCell = avail.availability === 'unavailable'
      ? `~~${formatEur(row.price)}~~`
      : `**${formatEur(row.price)}**${drop}`;
    const delta =
      typeof baseline.medianPrice === 'number'
        ? `${row.price - baseline.medianPrice > 0 ? '+' : ''}${formatEur(row.price - baseline.medianPrice)}`
        : 'N/C';
    lines.push(
      `| **${Number(row.score).toFixed(1)}/10** | ${priceCell} | ${delta} | ${escapeMd(formatRegistration(row))} | ${formatKm(row.mileage)} | ${escapeMd(row.engine || 'N/C')} | ${escapeMd(extractSellerLocation(row) || 'N/C')} | \`${escapeMd(row.source)}\` | ${availPrefix}[${escapeMd(row.title)}](${row.url}) |`
    );
  }

  if (watchedListings.length > 0) {
    lines.push(
      '',
      `## Sous surveillance (≥ ${formatEur(maxAllowedExclusive)})`,
      '',
      '| Score | Prix | 1ère MEC | Km | Moteur | Lieu | Source | Annonce |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |'
    );
    for (const row of watchedListings) {
      const avail = resolveListingAvailability(row, latestSeenBySource);
      const availPrefix = avail.availability === 'unavailable'
        ? `🚫 *(non vue depuis ${String(avail.lastSeenAt || '').slice(0, 10)})* `
        : '';
      const priceCell = avail.availability === 'unavailable'
        ? `~~${formatEur(row.price)}~~`
        : formatEur(row.price);
      lines.push(
        `| ${Number(row.score).toFixed(1)}/10 | ${priceCell} | ${escapeMd(formatRegistration(row))} | ${formatKm(row.mileage)} | ${escapeMd(row.engine || 'N/C')} | ${escapeMd(extractSellerLocation(row) || 'N/C')} | \`${escapeMd(row.source)}\` | ${availPrefix}[${escapeMd(row.title)}](${row.url}) |`
      );
    }
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * Construit le tableau de bord HTML autonome et interactif `data/annonces.html`.
 *
 * @param {object} params - Données de marché et annonces.
 * @returns {string} Document HTML complet.
 */
function buildHtmlDashboard({
  eligibleListings,
  watchedListings,
  baseline,
  comparator,
  maxAllowedExclusive,
  generatedAt,
  latestSeenBySource = {}
}) {
  const updatedStr = new Date(generatedAt).toLocaleString('fr-FR', {
    timeZone: 'Europe/Paris'
  });

  const comparatorHtml =
    comparator.length > 0
      ? `
    <section class="comparator" id="comparatorSection">
      <div class="comp-header">
        <div>
          <h2>Comparatif automatique — Meilleures affaires</h2>
          <span class="comp-sub" id="compSub">Mis à jour en direct avec vos fiches, options, notes, prix négociés et annonces masquées</span>
        </div>
        <div class="comp-header-actions">
          <button type="button" class="pill active" id="compFollowFilters" title="Quand activé, le comparatif automatique se base uniquement sur les annonces qui respectent vos filtres indispensables (options, 19&quot;, prix max, recherche, etc.)">🎯 Selon mes filtres</button>
          <button type="button" class="triage-io" id="toggleComparatorBtn" title="Afficher ou réduire le comparatif automatique">▾ Réduire</button>
        </div>
      </div>
      <div class="comp-grid" id="comparatorGrid">
        ${comparator
          .map((pick) => {
            const r = pick.row;
            const delta =
              typeof baseline.medianPrice === 'number'
                ? r.price - baseline.medianPrice
                : null;
            const deltaLabel =
              delta === null
                ? ''
                : `${delta > 0 ? '+' : ''}${formatEur(delta)} vs médiane`;
            return `<article class="comp-card">
          <div class="comp-badge">${escapeHtml(pick.badge)}</div>
          <a class="comp-title" href="${escapeHtml(r.url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(r.title)}</a>
          <div class="comp-reason">${escapeHtml(pick.reason)}</div>
          <div class="comp-stats">
            <span><strong>${escapeHtml(formatEur(r.price))}</strong>${deltaLabel ? ` <small>${escapeHtml(deltaLabel)}</small>` : ''}</span>
            <span>${escapeHtml(formatRegistration(r))} · ${escapeHtml(formatKm(r.mileage))} · <strong>${Number(r.score).toFixed(1)}/10</strong></span>
          </div>
          ${
            pick.pros.length
              ? `<div class="comp-list pros">${pick.pros.map((p) => `<div>✅ ${escapeHtml(p)}</div>`).join('')}</div>`
              : ''
          }
          ${
            pick.checks.length
              ? `<div class="comp-list checks">${pick.checks.map((c) => `<div>🔎 ${escapeHtml(c)}</div>`).join('')}</div>`
              : ''
          }
          <a class="comp-cta" href="${escapeHtml(r.url)}" target="_blank" rel="noopener noreferrer">Ouvrir sur ${escapeHtml(r.source)} →</a>
        </article>`;
          })
          .join('')}
      </div>
    </section>`
      : '';

  const mapListingForPayload = (row) => {
    const avail = resolveListingAvailability(row, latestSeenBySource);
    const changeMeta = row._changeMeta || {
      isNewImport: false,
      isPriceUpdated: false,
      priceHistoryCount: 1,
      lastPriceChangeAt: null,
      previousPrice: null
    };
    return {
      key: `${row.source}:${row.external_id}`,
      id: row.id,
      source: row.source,
      url: row.url,
      title: row.title,
      description: String(row.description || '').slice(0, 1800),
      price: row.price,
      initialPrice: row.initial_price,
      priceDrop: row.price < row.initial_price ? row.price - row.initial_price : 0,
      mileage: row.mileage,
      firstRegistration: formatRegistration(row),
      engine: row.engine || 'N/C',
      color: row.color || 'Noir',
      location: extractSellerLocation(row),
      score: Number(row.score || 0),
      wheelStatus: row.parsedOptions?.wheelStatus || 'unknown',
      lciStatus: row.parsedOptions?.lciStatus || 'unknown',
      options: row.parsedOptions?.desirableOptions || [],
      publishedAt: row.published_at || row.first_seen_at,
      publishedAtRaw: row.published_at || '',
      firstSeenAt: row.first_seen_at || '',
      lastSeenAt: avail.lastSeenAt,
      availability: avail.availability,
      inactiveSince: avail.inactiveSince,
      missingRuns: avail.missingRuns,
      isNewImport: changeMeta.isNewImport,
      isPriceUpdated: changeMeta.isPriceUpdated,
      priceHistoryCount: changeMeta.priceHistoryCount,
      lastPriceChangeAt: changeMeta.lastPriceChangeAt,
      previousPrice: changeMeta.previousPrice
    };
  };

  const payload = {
    medianPrice: baseline.medianPrice,
    maxAllowedExclusive,
    generatedAt,
    latestSeenBySource,
    eligible: eligibleListings.map(mapListingForPayload),
    watched: watchedListings.map(mapListingForPayload)
  };

  const sources = [...new Set([...eligibleListings, ...watchedListings].map((r) => r.source))].sort();

  return `<!DOCTYPE html>
<html lang="fr">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>BMW Série 4 Cabriolet (G23) — Dashboard Veille</title>
  <style>
    :root {
      --bg: #0b0f17;
      --surface: #131a27;
      --surface-hover: #1a2335;
      --border: #253047;
      --text: #e8edf5;
      --muted: #8ea0ba;
      --accent: #3b82f6;
      --m-blue: #1c69d4;
      --m-red: #e22718;
      --green: #10b981;
      --amber: #f59e0b;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
      padding: 24px 16px 48px;
    }
    .container { max-width: 1280px; margin: 0 auto; }
    header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: flex-end;
      gap: 12px;
      padding-bottom: 18px;
      margin-bottom: 20px;
      border-bottom: 2px solid transparent;
      border-image: linear-gradient(90deg, #0066b1 0%, #1c69d4 35%, #e22718 65%, var(--border) 100%) 1;
    }
    h1 { font-size: 1.55rem; font-weight: 700; letter-spacing: -0.02em; }
    .subtitle { color: var(--muted); font-size: 0.9rem; margin-top: 4px; }
    .badge-updated {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 6px 12px;
      font-size: 0.8rem;
      color: var(--muted);
    }
    .kpis {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(160px, 1fr));
      gap: 12px;
      margin-bottom: 20px;
    }
    .kpi {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px 16px;
    }
    .kpi-label { font-size: 0.78rem; color: var(--muted); text-transform: uppercase; letter-spacing: 0.04em; }
    .kpi-value { font-size: 1.35rem; font-weight: 700; margin-top: 4px; }
    .controls {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      margin-bottom: 18px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px;
    }
    .controls input[type="search"], .controls select {
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 12px;
      font-size: 0.9rem;
    }
    .controls input[type="search"] { flex: 1 1 220px; min-width: 180px; }
    .price-slider {
      display: flex;
      align-items: center;
      gap: 10px;
      flex: 1 1 260px;
      min-width: 220px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 6px 12px;
      font-size: 0.84rem;
      color: var(--muted);
    }
    .price-slider strong { color: var(--text); white-space: nowrap; }
    .price-slider input[type="range"] {
      flex: 1;
      accent-color: var(--m-blue);
      cursor: pointer;
    }
    .pill {
      background: var(--bg);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 6px 12px;
      font-size: 0.82rem;
      cursor: pointer;
      transition: all 0.15s ease;
    }
    .pill.active, .pill:hover {
      background: var(--m-blue);
      color: #fff;
      border-color: var(--m-blue);
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
      gap: 14px;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 16px;
      display: flex;
      flex-direction: column;
      gap: 10px;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .card:hover { background: var(--surface-hover); border-color: var(--accent); }
    .card-top { display: flex; justify-content: space-between; align-items: center; gap: 8px; }
    .source-tag {
      font-size: 0.72rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      padding: 3px 8px;
      border-radius: 6px;
      background: #1f2b42;
      color: #a9c1e6;
      font-weight: 600;
    }
    .score {
      font-size: 0.85rem;
      font-weight: 700;
      padding: 3px 9px;
      border-radius: 999px;
      background: rgba(16, 185, 129, 0.15);
      color: #34d399;
      border: 1px solid rgba(16, 185, 129, 0.35);
    }
    .score.mid {
      background: rgba(245, 158, 11, 0.15);
      color: #fbbf24;
      border-color: rgba(245, 158, 11, 0.35);
    }
    .card-title { font-size: 0.98rem; font-weight: 600; color: var(--text); text-decoration: none; }
    .card-title:hover { color: #60a5fa; text-decoration: underline; }
    .price-row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 8px; }
    .price { font-size: 1.35rem; font-weight: 800; }
    .drop {
      font-size: 0.78rem;
      font-weight: 600;
      color: #34d399;
      background: rgba(16, 185, 129, 0.14);
      padding: 2px 7px;
      border-radius: 6px;
    }
    .delta { font-size: 0.8rem; color: var(--muted); }
    .meta {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 8px;
      font-size: 0.82rem;
      color: var(--muted);
      border-top: 1px solid var(--border);
      padding-top: 10px;
    }
    .meta strong { display: block; color: var(--text); font-size: 0.88rem; }
    .options { display: flex; flex-wrap: wrap; gap: 5px; }
    .opt {
      font-size: 0.72rem;
      color: #c7d6ec;
      background: rgba(59, 130, 246, 0.14);
      border: 1px solid rgba(59, 130, 246, 0.28);
      border-radius: 999px;
      padding: 2px 8px;
    }
    .cta {
      margin-top: auto;
      display: inline-block;
      text-align: center;
      text-decoration: none;
      background: var(--m-blue);
      color: #fff;
      font-size: 0.86rem;
      font-weight: 600;
      padding: 9px 12px;
      border-radius: 8px;
    }
    .cta:hover { background: #2577e6; }
    .card.status-approved { border-color: rgba(16, 185, 129, 0.7); box-shadow: 0 0 0 1px rgba(16, 185, 129, 0.25); }
    .card.status-saved { border-color: rgba(245, 158, 11, 0.55); }
    .card.status-hidden { opacity: 0.55; }
    .triage-bar {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
      margin-bottom: 12px;
      padding: 10px 12px;
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
    }
    .triage-spacer { flex: 1; }
    .triage-io {
      background: transparent;
      color: var(--muted);
      border: 1px dashed var(--border);
      border-radius: 8px;
      padding: 5px 10px;
      font-size: 0.78rem;
      cursor: pointer;
    }
    .triage-io:hover { color: var(--text); border-color: var(--accent); }
    .card-actions {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 6px;
    }
    .act-btn {
      background: var(--bg);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 6px 4px;
      font-size: 0.75rem;
      font-weight: 600;
      cursor: pointer;
      transition: all 0.15s ease;
    }
    .act-btn:hover { color: var(--text); border-color: var(--accent); }
    .act-btn.active-approved { background: rgba(16, 185, 129, 0.2); color: #6ee7b7; border-color: rgba(16, 185, 129, 0.6); }
    .act-btn.active-saved { background: rgba(245, 158, 11, 0.2); color: #fcd34d; border-color: rgba(245, 158, 11, 0.6); }
    .act-btn.active-hidden { background: rgba(239, 68, 68, 0.2); color: #fca5a5; border-color: rgba(239, 68, 68, 0.6); }
    .card-tools {
      display: grid;
      grid-template-columns: 1fr 1fr;
      gap: 6px;
    }
    .tool-btn {
      background: #182133;
      color: #c7d6ec;
      border: 1px solid var(--border);
      border-radius: 7px;
      padding: 6px 8px;
      font-size: 0.75rem;
      font-weight: 600;
      cursor: pointer;
    }
    .tool-btn:hover { border-color: var(--accent); color: #fff; }
    .tool-btn.active-compare { background: rgba(59, 130, 246, 0.25); color: #bfdbfe; border-color: rgba(59, 130, 246, 0.7); }
    .opt.hist-ok { background: rgba(16, 185, 129, 0.16); border-color: rgba(16, 185, 129, 0.4); color: #6ee7b7; }
    .opt.hist-warn { background: rgba(245, 158, 11, 0.16); border-color: rgba(245, 158, 11, 0.4); color: #fcd34d; }
    .opt.hist-bad { background: rgba(239, 68, 68, 0.16); border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }
    .compare-bar {
      position: fixed;
      left: 50%;
      bottom: 18px;
      transform: translateX(-50%);
      background: #101827;
      border: 1px solid rgba(59, 130, 246, 0.55);
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.55);
      border-radius: 999px;
      padding: 10px 16px;
      display: none;
      align-items: center;
      gap: 10px;
      z-index: 900;
      font-size: 0.86rem;
    }
    .compare-bar.show { display: flex; }
    .compare-bar button {
      border: none;
      border-radius: 999px;
      padding: 7px 14px;
      font-size: 0.82rem;
      font-weight: 600;
      cursor: pointer;
    }
    .compare-bar .btn-go { background: var(--m-blue); color: #fff; }
    .compare-bar .btn-go:hover { background: #2577e6; }
    .compare-bar .btn-clear { background: #1f2b42; color: var(--muted); }
    .modal-backdrop {
      position: fixed;
      inset: 0;
      background: rgba(5, 8, 14, 0.78);
      display: none;
      align-items: center;
      justify-content: center;
      padding: 16px;
      z-index: 1000;
    }
    .modal-backdrop.open { display: flex; }
    .modal {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 16px;
      width: 100%;
      max-width: 720px;
      max-height: 90vh;
      overflow-y: auto;
      padding: 20px;
      box-shadow: 0 20px 60px rgba(0, 0, 0, 0.6);
    }
    .modal.wide { max-width: 1080px; }
    .modal-head {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 12px;
      margin-bottom: 16px;
      padding-bottom: 12px;
      border-bottom: 1px solid var(--border);
    }
    .modal-head h3 { font-size: 1.08rem; }
    .modal-close {
      background: var(--bg);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 4px 10px;
      cursor: pointer;
      font-size: 0.9rem;
    }
    .form-section { margin-bottom: 16px; }
    .form-section h4 { font-size: 0.82rem; text-transform: uppercase; letter-spacing: 0.04em; color: var(--muted); margin-bottom: 8px; }
    .form-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
      gap: 10px;
    }
    .field label { display: block; font-size: 0.78rem; color: var(--muted); margin-bottom: 4px; }
    .field input, .field select, .field textarea {
      width: 100%;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 0.86rem;
      font-family: inherit;
    }
    .field textarea { min-height: 70px; resize: vertical; }
    .check-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(200px, 1fr));
      gap: 8px;
    }
    .check-item {
      display: flex;
      align-items: center;
      gap: 8px;
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 7px 10px;
      font-size: 0.82rem;
      cursor: pointer;
    }
    .check-item input { accent-color: var(--m-blue); cursor: pointer; }
    .modal-foot {
      display: flex;
      justify-content: flex-end;
      gap: 8px;
      margin-top: 14px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
    }
    .btn-save {
      background: var(--green);
      color: #062118;
      border: none;
      border-radius: 8px;
      padding: 9px 16px;
      font-weight: 700;
      cursor: pointer;
    }
    .btn-cancel {
      background: var(--bg);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 9px 14px;
      cursor: pointer;
    }
    .cmp-scroll { overflow-x: auto; }
    .cmp-table { width: 100%; border-collapse: collapse; font-size: 0.84rem; }
    .cmp-table th, .cmp-table td {
      border: 1px solid var(--border);
      padding: 9px 10px;
      text-align: left;
      vertical-align: top;
    }
    .cmp-table th { background: #101725; color: var(--text); min-width: 190px; }
    .cmp-table td.label-col { color: var(--muted); font-weight: 600; min-width: 150px; background: #0f1522; white-space: nowrap; }
    .cmp-best { color: #34d399; font-weight: 700; }
    .cmp-link { color: #60a5fa; text-decoration: none; font-weight: 600; }
    .cmp-link:hover { text-decoration: underline; }
    .btn-ai {
      background: linear-gradient(135deg, #2563eb 0%, #7c3aed 100%);
      color: #fff;
      border: none;
      border-radius: 8px;
      padding: 8px 14px;
      font-size: 0.82rem;
      font-weight: 600;
      cursor: pointer;
    }
    .btn-ai:hover { opacity: 0.92; }
    .btn-ai:disabled { opacity: 0.55; cursor: wait; }
    .ai-box {
      margin-top: 10px;
      padding: 12px 14px;
      border-radius: 10px;
      background: linear-gradient(145deg, rgba(124, 58, 237, 0.12), rgba(37, 99, 235, 0.08));
      border: 1px solid rgba(139, 92, 246, 0.4);
      font-size: 0.84rem;
      line-height: 1.55;
      white-space: pre-wrap;
    }
    .ai-box.error {
      border-color: rgba(239, 68, 68, 0.5);
      color: #fca5a5;
    }
    .img-dropzone {
      margin-top: 8px;
      border: 1px dashed rgba(59, 130, 246, 0.45);
      border-radius: 8px;
      padding: 8px 10px;
      font-size: 0.78rem;
      color: var(--muted);
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      cursor: pointer;
      background: rgba(11, 15, 23, 0.5);
    }
    .img-dropzone:hover, .img-dropzone.dragover {
      border-color: #60a5fa;
      color: var(--text);
      background: rgba(59, 130, 246, 0.1);
    }
    .img-thumbs {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      margin-top: 8px;
    }
    .img-thumb {
      position: relative;
      width: 78px;
      height: 58px;
      border-radius: 7px;
      overflow: hidden;
      border: 1px solid var(--border);
    }
    .img-thumb img { width: 100%; height: 100%; object-fit: cover; display: block; }
    .img-remove {
      position: absolute;
      top: 2px;
      right: 2px;
      width: 18px;
      height: 18px;
      border-radius: 50%;
      border: none;
      background: rgba(0, 0, 0, 0.75);
      color: #fff;
      font-size: 0.7rem;
      line-height: 18px;
      cursor: pointer;
      padding: 0;
    }
    section h2 { font-size: 1.15rem; margin: 28px 0 12px; }
    .comparator {
      margin: 8px 0 24px;
      padding: 18px;
      border-radius: 16px;
      background: linear-gradient(145deg, rgba(28, 105, 212, 0.11), rgba(19, 26, 39, 0.96));
      border: 1px solid rgba(59, 130, 246, 0.35);
    }
    .comp-header {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: baseline;
      gap: 8px;
      margin-bottom: 14px;
    }
    .comparator h2 { margin: 0; font-size: 1.15rem; }
    .comp-sub { color: var(--muted); font-size: 0.82rem; }
    .comp-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(300px, 1fr));
      gap: 12px;
    }
    .comp-card {
      background: var(--bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 14px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .comp-badge {
      display: inline-block;
      align-self: flex-start;
      font-size: 0.78rem;
      font-weight: 700;
      padding: 3px 9px;
      border-radius: 999px;
      background: rgba(59, 130, 246, 0.18);
      color: #93c5fd;
      border: 1px solid rgba(59, 130, 246, 0.35);
    }
    .comp-title { color: var(--text); font-weight: 600; font-size: 0.92rem; text-decoration: none; }
    .comp-title:hover { color: #60a5fa; text-decoration: underline; }
    .comp-reason { font-size: 0.8rem; color: var(--muted); }
    .comp-stats {
      display: flex;
      flex-direction: column;
      gap: 2px;
      font-size: 0.84rem;
      padding: 8px 10px;
      border-radius: 8px;
      background: var(--surface);
    }
    .comp-stats small { color: var(--muted); font-size: 0.76rem; }
    .comp-list { font-size: 0.78rem; display: flex; flex-direction: column; gap: 3px; }
    .comp-list.pros { color: #6ee7b7; }
    .comp-list.checks { color: #fcd34d; }
    .comp-cta {
      margin-top: auto;
      font-size: 0.82rem;
      font-weight: 600;
      color: #60a5fa;
      text-decoration: none;
      padding-top: 4px;
    }
    .comp-cta:hover { text-decoration: underline; }
    .empty { color: var(--muted); font-size: 0.92rem; padding: 18px; text-align: center; background: var(--surface); border-radius: 12px; }
    .count-line { color: var(--muted); font-size: 0.85rem; margin-bottom: 12px; }
    .options-filter-panel {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 12px;
      margin-bottom: 14px;
      display: none;
    }
    .options-filter-panel.open { display: block; }
    .options-filter-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 10px;
      font-size: 0.82rem;
      color: var(--muted);
    }
    .options-filter-head strong { color: var(--text); }
    .options-filter-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }
    .opt-chip {
      background: var(--bg);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 5px 11px;
      font-size: 0.78rem;
      cursor: pointer;
      transition: all 0.15s ease;
    }
    .opt-chip:hover { color: var(--text); border-color: var(--accent); }
    .opt-chip.active {
      background: rgba(28, 105, 212, 0.25);
      color: #bfdbfe;
      border-color: rgba(59, 130, 246, 0.8);
      font-weight: 600;
    }
    .opt-chip .opt-cnt { opacity: 0.7; font-size: 0.72rem; margin-left: 3px; }
    .score-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; justify-content: flex-end; }
    .score.high {
      background: rgba(16, 185, 129, 0.2);
      color: #34d399;
      border-color: rgba(16, 185, 129, 0.5);
    }
    .score.low {
      background: rgba(239, 68, 68, 0.16);
      color: #fca5a5;
      border-color: rgba(239, 68, 68, 0.4);
    }
    .appreciation-badge {
      font-size: 0.7rem;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .appreciation-badge.exc { background: rgba(16, 185, 129, 0.2); color: #6ee7b7; border: 1px solid rgba(16, 185, 129, 0.45); }
    .appreciation-badge.good { background: rgba(59, 130, 246, 0.18); color: #93c5fd; border: 1px solid rgba(59, 130, 246, 0.4); }
    .appreciation-badge.ok { background: rgba(245, 158, 11, 0.15); color: #fcd34d; border: 1px solid rgba(245, 158, 11, 0.35); }
    .appreciation-badge.low { background: rgba(239, 68, 68, 0.15); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.35); }
    .price-strike {
      font-size: 0.88rem;
      color: var(--muted);
      text-decoration: line-through;
    }
    .price-chip {
      font-size: 0.72rem;
      font-weight: 600;
      padding: 2px 7px;
      border-radius: 6px;
    }
    .price-chip.nego-ok { background: rgba(16, 185, 129, 0.16); color: #6ee7b7; border: 1px solid rgba(16, 185, 129, 0.35); }
    .price-chip.nego-up { background: rgba(239, 68, 68, 0.15); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.35); }
    .price-chip.fees { background: rgba(245, 158, 11, 0.14); color: #fcd34d; border: 1px solid rgba(245, 158, 11, 0.32); }
    .price-subline {
      font-size: 0.77rem;
      color: var(--muted);
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
      margin-top: -4px;
    }
    .budget-preview {
      margin-top: 10px;
      padding: 12px;
      border-radius: 10px;
      background: #0d1420;
      border: 1px solid var(--border);
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(135px, 1fr));
      gap: 10px;
      font-size: 0.8rem;
    }
    .budget-preview .bp-label { color: var(--muted); font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.03em; }
    .budget-preview .bp-val { font-size: 0.98rem; font-weight: 700; margin-top: 2px; }
    .budget-preview .bp-val.pos { color: #34d399; }
    .budget-preview .bp-val.neg { color: #fca5a5; }
    .header-right {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      justify-content: flex-end;
    }
    .sync-btn {
      background: linear-gradient(135deg, #1c69d4 0%, #2563eb 100%);
      color: #fff;
      border: 1px solid rgba(59, 130, 246, 0.7);
      border-radius: 999px;
      padding: 6px 14px;
      font-size: 0.8rem;
      font-weight: 700;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: all 0.15s ease;
    }
    .sync-btn:hover { background: linear-gradient(135deg, #2577e6 0%, #3b82f6 100%); }
    .sync-btn:disabled { opacity: 0.65; cursor: wait; }
    .sync-cfg-btn {
      background: var(--surface);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 6px 10px;
      font-size: 0.8rem;
      cursor: pointer;
    }
    .sync-cfg-btn:hover { color: var(--text); border-color: var(--accent); }
    .sync-status {
      font-size: 0.78rem;
      padding: 5px 11px;
      border-radius: 999px;
      background: rgba(59, 130, 246, 0.14);
      border: 1px solid rgba(59, 130, 246, 0.35);
      color: #93c5fd;
      display: none;
    }
    .sync-status.show { display: inline-flex; align-items: center; gap: 6px; }
    .sync-status.ok { background: rgba(16, 185, 129, 0.15); border-color: rgba(16, 185, 129, 0.4); color: #6ee7b7; }
    .sync-status.err { background: rgba(239, 68, 68, 0.15); border-color: rgba(239, 68, 68, 0.4); color: #fca5a5; }
    .card.avail-sold, .card.avail-disabled {
      opacity: 0.68;
      border-color: rgba(239, 68, 68, 0.55);
      border-style: dashed;
    }
    .card.avail-unavailable {
      opacity: 0.78;
      border-color: rgba(245, 158, 11, 0.55);
      border-style: dashed;
    }
    .card.avail-reserved {
      border-color: rgba(245, 158, 11, 0.65);
    }
    .avail-banner {
      font-size: 0.74rem;
      font-weight: 700;
      padding: 5px 9px;
      border-radius: 7px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
    }
    .avail-banner.sold, .avail-banner.disabled {
      background: rgba(239, 68, 68, 0.18);
      color: #fca5a5;
      border: 1px solid rgba(239, 68, 68, 0.45);
    }
    .avail-banner.unavailable {
      background: rgba(245, 158, 11, 0.16);
      color: #fcd34d;
      border: 1px solid rgba(245, 158, 11, 0.4);
    }
    .avail-banner.reserved {
      background: rgba(245, 158, 11, 0.18);
      color: #fde68a;
      border: 1px solid rgba(245, 158, 11, 0.45);
    }
    .avail-banner small { font-weight: 500; opacity: 0.85; font-size: 0.7rem; }
    .pill.warn-pill { color: #fca5a5; border-color: rgba(239, 68, 68, 0.4); }
    .pill.warn-pill.active { background: #dc2626; border-color: #dc2626; color: #fff; }
    .card.is-recent {
      border-color: rgba(56, 189, 248, 0.65);
      box-shadow: 0 0 0 1px rgba(56, 189, 248, 0.25), 0 10px 26px -12px rgba(14, 165, 233, 0.45);
      background: linear-gradient(180deg, rgba(14, 165, 233, 0.08) 0%, var(--surface) 42%);
    }
    .card.is-recent:hover {
      border-color: #38bdf8;
      background: linear-gradient(180deg, rgba(14, 165, 233, 0.12) 0%, var(--surface-hover) 48%);
    }
    .new-badge {
      font-size: 0.72rem;
      font-weight: 700;
      padding: 2px 8px;
      border-radius: 999px;
      background: rgba(14, 165, 233, 0.2);
      color: #7dd3fc;
      border: 1px solid rgba(56, 189, 248, 0.55);
      white-space: nowrap;
    }
    .source-group { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .comp-header-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .comparator.collapsed .comp-grid { display: none; }
    .header-actions {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 6px;
      justify-content: flex-end;
    }
    .icon-btn {
      background: var(--surface);
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 6px 11px;
      font-size: 0.78rem;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
      transition: all 0.15s ease;
    }
    .icon-btn:hover { color: var(--text); border-color: var(--accent); background: var(--surface-hover); }
    .icon-btn:disabled { opacity: 0.6; cursor: wait; }
    .meta-updated { font-size: 0.76rem; color: var(--muted); margin-top: 2px; }
    .updates-spotlight {
      margin: 0 0 18px;
      padding: 14px 16px;
      border-radius: 14px;
      background: linear-gradient(135deg, rgba(16, 185, 129, 0.12) 0%, rgba(19, 26, 39, 0.96) 50%, rgba(245, 158, 11, 0.1) 100%);
      border: 1px solid rgba(52, 211, 153, 0.4);
      box-shadow: 0 12px 28px -18px rgba(16, 185, 129, 0.45);
    }
    .updates-head {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 10px;
    }
    .updates-head h3 { font-size: 0.96rem; display: flex; align-items: center; gap: 8px; }
    .updates-head span { font-size: 0.78rem; color: var(--muted); }
    .updates-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 10px;
    }
    .update-item {
      background: rgba(11, 15, 23, 0.85);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 5px;
      cursor: pointer;
      transition: border-color 0.15s ease, transform 0.12s ease;
    }
    .update-item:hover { border-color: #34d399; transform: translateY(-1px); }
    .update-item.is-price-upd { border-color: rgba(245, 158, 11, 0.45); }
    .update-item.is-price-upd:hover { border-color: #fbbf24; }
    .update-item.is-new-imp { border-color: rgba(52, 211, 153, 0.5); }
    .update-item-top { display: flex; justify-content: space-between; align-items: center; gap: 6px; font-size: 0.72rem; }
    .update-item-title { font-size: 0.84rem; font-weight: 600; color: var(--text); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .update-item-meta { font-size: 0.76rem; color: var(--muted); display: flex; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
    .change-banner {
      font-size: 0.73rem;
      font-weight: 700;
      padding: 5px 9px;
      border-radius: 7px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 6px;
    }
    .change-banner.new-import {
      background: rgba(16, 185, 129, 0.2);
      color: #6ee7b7;
      border: 1px solid rgba(52, 211, 153, 0.5);
    }
    .change-banner.price-updated {
      background: rgba(245, 158, 11, 0.2);
      color: #fde68a;
      border: 1px solid rgba(251, 191, 36, 0.5);
    }
    .change-banner small { font-weight: 500; opacity: 0.9; font-size: 0.7rem; }
    .card.is-new-import {
      border-color: rgba(52, 211, 153, 0.75);
      box-shadow: 0 0 0 1px rgba(52, 211, 153, 0.28), 0 12px 28px -12px rgba(16, 185, 129, 0.5);
      background: linear-gradient(180deg, rgba(16, 185, 129, 0.1) 0%, var(--surface) 44%);
    }
    .card.is-price-updated {
      border-color: rgba(251, 191, 36, 0.7);
      box-shadow: 0 0 0 1px rgba(251, 191, 36, 0.25), 0 12px 28px -12px rgba(245, 158, 11, 0.42);
      background: linear-gradient(180deg, rgba(245, 158, 11, 0.09) 0%, var(--surface) 44%);
    }
    .card.flash-focus {
      outline: 2px solid #60a5fa;
      outline-offset: 2px;
      animation: flashPulse 1.4s ease;
    }
    @keyframes flashPulse {
      0% { box-shadow: 0 0 0 0 rgba(96, 165, 250, 0.8); }
      100% { box-shadow: 0 0 0 12px rgba(96, 165, 250, 0); }
    }
    .workspace-toolbar {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 14px;
      padding: 12px;
      margin-bottom: 14px;
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .tab-strip {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      padding-bottom: 10px;
      border-bottom: 1px solid var(--border);
    }
    .search-row {
      display: flex;
      flex-wrap: wrap;
      gap: 8px;
      align-items: center;
    }
    .search-row input[type="search"] {
      flex: 1 1 240px;
      min-width: 180px;
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 9px 13px;
      font-size: 0.9rem;
    }
    .search-row select {
      background: var(--bg);
      color: var(--text);
      border: 1px solid var(--border);
      border-radius: 9px;
      padding: 9px 12px;
      font-size: 0.86rem;
    }
    .filter-drawer {
      display: none;
      flex-direction: column;
      gap: 12px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
    }
    .filter-drawer.open { display: flex; }
    .filter-row-group {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
      gap: 12px;
      align-items: start;
    }
    .filter-group {
      background: rgba(11, 15, 23, 0.55);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 10px 12px;
      display: flex;
      flex-direction: column;
      gap: 8px;
    }
    .filter-group-label {
      font-size: 0.72rem;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--muted);
      font-weight: 700;
    }
    .filter-group-pills { display: flex; flex-wrap: wrap; gap: 6px; align-items: center; }
    .active-chips-row {
      display: none;
      flex-wrap: wrap;
      gap: 6px;
      align-items: center;
      font-size: 0.76rem;
    }
    .active-chips-row.show { display: flex; }
    .active-chip {
      background: rgba(59, 130, 246, 0.16);
      color: #bfdbfe;
      border: 1px solid rgba(59, 130, 246, 0.45);
      border-radius: 999px;
      padding: 3px 9px;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 5px;
    }
    .active-chip:hover { background: rgba(239, 68, 68, 0.2); border-color: rgba(239, 68, 68, 0.5); color: #fca5a5; }
    .kpi.kpi-highlight {
      border-color: rgba(52, 211, 153, 0.45);
      background: linear-gradient(145deg, rgba(16, 185, 129, 0.1), var(--surface));
      cursor: pointer;
    }
    .kpi.kpi-highlight:hover { border-color: #34d399; }
    .results-bar {
      display: flex;
      flex-wrap: wrap;
      justify-content: space-between;
      align-items: center;
      gap: 8px;
      margin-bottom: 12px;
      font-size: 0.84rem;
      color: var(--muted);
    }
    .cloud-save-hint {
      font-size: 0.74rem;
      color: #6ee7b7;
      display: none;
    }
    .cloud-save-hint.show { display: inline-flex; align-items: center; gap: 4px; }
    @media (max-width: 720px) {
      body { padding: 14px 10px 44px; }
      h1 { font-size: 1.25rem; }
      .grid { grid-template-columns: 1fr; }
      .kpis { grid-template-columns: repeat(2, 1fr); gap: 8px; }
      .kpi { padding: 10px 12px; }
      .kpi-value { font-size: 1.15rem; }
      .workspace-toolbar { padding: 10px; }
    }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>BMW Série 4 Cabriolet (G23) — Veille</h1>
        <div class="subtitle">G23 Cabriolet LCI · &ge; 2024-03 · Pack M Sport · Noir · &lt; ${escapeHtml(formatEur(maxAllowedExclusive))}</div>
        <div class="meta-updated">Dernière génération : ${escapeHtml(updatedStr)} (Paris) · <span class="cloud-save-hint" id="cloudSaveHint"></span></div>
      </div>
      <div class="header-actions">
        <span class="sync-status" id="syncStatus"></span>
        <button type="button" class="sync-btn" id="runSyncBtn" title="Lancer une synchronisation GitHub Actions pour récupérer les nouvelles annonces et détecter les désactivées/vendues">🔄 Synchroniser</button>
        <button type="button" class="icon-btn" id="cloudSaveBtn" title="Sauvegarder toutes vos fiches, filtres, notes, options, prix négociés et tris dans votre GitHub Gist privé">☁️ Sauver</button>
        <button type="button" class="icon-btn" id="cloudLoadBtn" title="Charger votre sauvegarde depuis votre GitHub Gist privé">☁️ Charger</button>
        <button type="button" class="icon-btn" id="openSyncConfig" title="Configurer la synchro GitHub &amp; le Gist privé">⚙️</button>
        <button type="button" class="icon-btn" id="openAiConfig" title="Configurer votre clé IA">🤖</button>
        <button type="button" class="icon-btn" id="exportTriage" title="Exporter mes choix en JSON">⬇</button>
        <button type="button" class="icon-btn" id="importTriage" title="Importer un fichier de choix JSON">⬆</button>
        <input type="file" id="importTriageFile" accept="application/json" style="display:none;" />
      </div>
    </header>

    <div class="kpis">
      <div class="kpi"><div class="kpi-label">Annonces éligibles</div><div class="kpi-value">${baseline.count}</div></div>
      <div class="kpi kpi-highlight" id="kpiUpdatesBtn" title="Cliquer pour filtrer uniquement les annonces nouvellement importées ou mises à jour"><div class="kpi-label">Nouvelles / MÀJ</div><div class="kpi-value" id="kpiUpdatesCount">0</div></div>
      <div class="kpi"><div class="kpi-label">Prix médian</div><div class="kpi-value">${escapeHtml(formatEur(baseline.medianPrice))}</div></div>
      <div class="kpi"><div class="kpi-label">Prix min</div><div class="kpi-value">${escapeHtml(formatEur(baseline.minPrice))}</div></div>
      <div class="kpi"><div class="kpi-label">Km moyen</div><div class="kpi-value">${escapeHtml(formatKm(baseline.avgMileage))}</div></div>
      <div class="kpi"><div class="kpi-label">Score moyen</div><div class="kpi-value">${baseline.avgScore}/10</div></div>
      <div class="kpi"><div class="kpi-label">Baisses détectées</div><div class="kpi-value">${baseline.priceDropsCount}</div></div>
    </div>

    <section class="updates-spotlight" id="updatesSection" style="display:none;">
      <div class="updates-head">
        <h3>✨ Nouveautés &amp; mises à jour récentes <span id="updatesBadgeCount"></span></h3>
        <span>Annonces importées ou dont le prix a évolué récemment</span>
      </div>
      <div class="updates-grid" id="updatesGrid"></div>
    </section>

    ${comparatorHtml}

    <div class="workspace-toolbar">
      <div class="tab-strip">
        <button class="pill active" data-triage="active">Actives (<span id="cntActive">0</span>)</button>
        <button class="pill" data-triage="approved">⭐ Validées (<span id="cntApproved">0</span>)</button>
        <button class="pill" data-triage="saved">⏸️ De côté (<span id="cntSaved">0</span>)</button>
        <button class="pill" data-triage="pending">À trier (<span id="cntPending">0</span>)</button>
        <button class="pill" data-triage="unavailable" id="triageUnavailableBtn">🚫 Vendues / Désactivées (<span id="cntUnavailable">0</span>)</button>
        <button class="pill" data-triage="hidden">🗑️ Masquées (<span id="cntHidden">0</span>)</button>
      </div>

      <div class="search-row">
        <input type="search" id="search" placeholder="Rechercher (titre, motorisation, option, ville...)" />
        <select id="sort">
          <option value="score_desc">Tri : Score décroissant</option>
          <option value="updates_first">Tri : Nouvelles &amp; MÀJ d’abord</option>
          <option value="price_asc">Tri : Prix croissant (clé en main)</option>
          <option value="mileage_asc">Tri : Kilométrage croissant</option>
          <option value="reg_desc">Tri : 1ère MEC récente</option>
          <option value="date_desc">Tri : Plus récentes</option>
        </select>
        <button type="button" class="pill" id="toggleFilterDrawer">🎛️ Filtres<span id="activeFilterCount"></span></button>
        <button type="button" class="triage-io" id="resetAllFiltersBtn" style="display:none;">✕ Réinitialiser</button>
      </div>

      <div class="active-chips-row" id="activeFilterChips"></div>

      <div class="filter-drawer" id="filterDrawer">
        <div class="filter-row-group">
          <div class="filter-group">
            <div class="filter-group-label">Source</div>
            <div class="filter-group-pills">
              <button type="button" class="pill active" data-source="all">Toutes</button>
              ${sources.map((src) => `<button type="button" class="pill" data-source="${escapeHtml(src)}">${escapeHtml(src)}</button>`).join('')}
            </div>
          </div>

          <div class="filter-group">
            <div class="filter-group-label">Statut &amp; alertes</div>
            <div class="filter-group-pills">
              <button type="button" class="pill" id="updatesOnly">✨ Nouvelles / MÀJ (<span id="cntUpdates">0</span>)</button>
              <button type="button" class="pill" id="recentOnly">🆕 &lt; 7 jours (<span id="cntRecent">0</span>)</button>
              <button type="button" class="pill" id="dropOnly">📉 Baisses</button>
              <button type="button" class="pill" id="wheels19Only">🛞 19" confirmées</button>
            </div>
          </div>

          <div class="filter-group">
            <div class="filter-group-label">Budget max (coût total clé en main)</div>
            <div class="price-slider" style="width:100%;min-width:0;">
              <input type="range" id="priceMax" step="500" />
              <strong id="priceMaxLabel"></strong>
            </div>
          </div>
        </div>

        <div class="filter-group">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <div class="filter-group-label">Options indispensables (cumulables — ET)</div>
            <button type="button" class="triage-io" id="clearOptionsFilter" style="display:none;">✕ Effacer les options</button>
          </div>
          <div class="options-filter-chips" id="optionsFilterChips"></div>
        </div>
      </div>
    </div>

    <div class="results-bar">
      <div class="count-line" id="countLine" style="margin-bottom:0;"></div>
    </div>
    <div class="grid" id="grid"></div>

    <section id="watchedSection" style="display:none;">
      <h2>Sous surveillance (&ge; ${escapeHtml(formatEur(maxAllowedExclusive))})</h2>
      <div class="grid" id="watchedGrid"></div>
    </section>
  </div>

  <div class="compare-bar" id="compareBar">
    <span id="compareCount">0 modèle(s)</span>
    <button type="button" class="btn-go" id="openCompare">⚖️ Comparer côte à côte</button>
    <button type="button" class="btn-clear" id="clearCompare">Vider</button>
  </div>

  <div class="modal-backdrop" id="detailsModal">
    <div class="modal">
      <div class="modal-head">
        <div>
          <h3 id="detailsTitle">Fiche &amp; vérifications manuelles</h3>
          <div style="font-size:0.78rem;color:var(--muted);" id="detailsSub"></div>
        </div>
        <button type="button" class="modal-close" id="closeDetails">✕</button>
      </div>
      <form id="detailsForm">
        <input type="hidden" id="dKey" />
        <div class="form-section" style="padding:12px;border-radius:10px;background:rgba(59,130,246,0.08);border:1px solid rgba(59,130,246,0.28);">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;margin-bottom:6px;">
            <h4 style="margin:0;color:#93c5fd;">Import intelligent (coller du texte → pré-remplissage IA)</h4>
            <button type="button" class="btn-ai" id="runAutoFillAi">✨ Auto-remplir par IA</button>
          </div>
          <div class="field">
            <textarea id="dRawPaste" placeholder="Collez ici du texte libre (fiche technique, codes VIN, mail vendeur, rapport Histovec / CarVertical / Autoviza) ou une question sur vos captures..."></textarea>
          </div>
          <div class="img-dropzone" id="dImgDropzone">
            <span>📸 Cliquer, glisser-déposer ou <strong>Ctrl+V</strong> pour ajouter des captures d’écran (max 4 : intérieur LCI, jantes, rapport historique…)</span>
            <input type="file" id="dImgInput" accept="image/*" multiple style="display:none;" />
          </div>
          <div class="img-thumbs" id="dImgThumbs"></div>
          <div id="dAutoFillStatus" style="display:none;margin-top:8px;font-size:0.8rem;color:#6ee7b7;"></div>
        </div>
        <div class="form-section">
          <h4>Informations vérifiées</h4>
          <div class="form-grid">
            <div class="field">
              <label for="dMec">1ère MEC exacte (ex: 2024-09)</label>
              <input type="text" id="dMec" placeholder="YYYY-MM" />
            </div>
            <div class="field">
              <label for="dLci">Statut LCI (Phase 2)</label>
              <select id="dLci">
                <option value="">Auto / À vérifier</option>
                <option value="lci_confirmed">✅ LCI confirmé</option>
                <option value="pre_lci">❌ Pré-LCI</option>
              </select>
            </div>
            <div class="field">
              <label for="dWheels">Jantes</label>
              <select id="dWheels">
                <option value="">Auto / À vérifier</option>
                <option value="19_confirmed">✅ 19" confirmées</option>
                <option value="18">❌ 18"</option>
                <option value="17">❌ 17"</option>
              </select>
            </div>
            <div class="field">
              <label for="dColor">Couleur réelle</label>
              <input type="text" id="dColor" placeholder="ex: Saphirschwarz 475" />
            </div>
            <div class="field">
              <label for="dWarranty">Durée de garantie</label>
              <input type="text" id="dWarranty" placeholder="ex: 24 mois BMW BPS, 05/2029" />
            </div>
            <div class="field">
              <label for="dLocation">Lieu du vendeur</label>
              <input type="text" id="dLocation" placeholder="ex: Rennes (35), Lyon (69)" />
            </div>
            <div class="field">
              <label for="dAvailability">Statut de l’annonce</label>
              <select id="dAvailability">
                <option value="">Auto (détecté lors de la synchro)</option>
                <option value="active">✅ Disponible</option>
                <option value="reserved">🤝 Réservée</option>
                <option value="sold">🏷️ Vendue</option>
                <option value="disabled">🚫 Désactivée / Expirée</option>
              </select>
            </div>
          </div>
        </div>

        <div class="form-section" style="padding:12px;border-radius:10px;background:rgba(16,185,129,0.06);border:1px solid rgba(16,185,129,0.28);">
          <h4 style="color:#6ee7b7;">Budget, frais additionnels &amp; prix négocié</h4>
          <div class="form-grid">
            <div class="field">
              <label for="dNegotiatedPrice">Prix négocié (€) — vide = prix affiché</label>
              <input type="number" id="dNegotiatedPrice" min="0" step="50" placeholder="ex: 44500" />
            </div>
            <div class="field">
              <label for="dFeeCarteGrise">Carte grise (€)</label>
              <input type="number" id="dFeeCarteGrise" min="0" step="10" placeholder="ex: 680" />
            </div>
            <div class="field">
              <label for="dFeeDelivery">Frais de livraison (€)</label>
              <input type="number" id="dFeeDelivery" min="0" step="10" placeholder="ex: 490" />
            </div>
            <div class="field">
              <label for="dFeeDealer">Frais concession / mise à la route (€)</label>
              <input type="number" id="dFeeDealer" min="0" step="10" placeholder="ex: 390" />
            </div>
            <div class="field">
              <label for="dFeeOther">Autres frais (€)</label>
              <input type="number" id="dFeeOther" min="0" step="10" placeholder="ex: 150" />
            </div>
            <div class="field">
              <label for="dFeeOtherLabel">Libellé autres frais</label>
              <input type="text" id="dFeeOtherLabel" placeholder="ex: Plaques, gravage, transport..." />
            </div>
            <div class="field">
              <label for="dPersonalRating">Ma note personnelle (/10) — combinée 50/50 avec IA</label>
              <input type="number" id="dPersonalRating" min="0" max="10" step="0.5" placeholder="ex: 8.5" />
            </div>
          </div>
          <div class="budget-preview" id="dBudgetPreview"></div>
        </div>

        <div class="form-section">
          <h4>Rapport historique</h4>
          <div class="form-grid">
            <div class="field">
              <label for="dHistStatus">Statut du rapport</label>
              <select id="dHistStatus">
                <option value="">Non vérifié</option>
                <option value="clean">✅ Clean (RAS)</option>
                <option value="warn">⚠️ À éclaircir</option>
                <option value="issue">❌ Problème / Accident</option>
              </select>
            </div>
            <div class="field">
              <label for="dOwners">Propriétaires</label>
              <select id="dOwners">
                <option value="">N/C</option>
                <option value="1">1ère main</option>
                <option value="2">2 propriétaires</option>
                <option value="3+">3+</option>
              </select>
            </div>
            <div class="field">
              <label for="dOrigin">Origine</label>
              <select id="dOrigin">
                <option value="">N/C</option>
                <option value="FR">France</option>
                <option value="DE">Allemagne (Import)</option>
                <option value="BE">Belgique / EU</option>
                <option value="OTHER">Autre</option>
              </select>
            </div>
            <div class="field">
              <label for="dHistUrl">Lien rapport (Histovec, CarVertical, Autoviza…)</label>
              <input type="url" id="dHistUrl" placeholder="https://..." />
            </div>
          </div>
        </div>

        <div class="form-section">
          <h4>Options vérifiées manuellement</h4>
          <div class="check-grid" id="dOptionsGrid"></div>
        </div>

        <div class="form-section">
          <h4>Notes personnelles</h4>
          <div class="field">
            <textarea id="dNotes" placeholder="Contact vendeur, négociation, entretien BMW, frais de mise à la route..."></textarea>
          </div>
        </div>

        <div class="form-section">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
            <h4 style="margin:0;">Analyse IA complète de l'annonce</h4>
            <button type="button" class="btn-ai" id="runListingAi">🤖 Analyser cette annonce</button>
          </div>
          <div id="dAiOutput" class="ai-box" style="display:none;"></div>
        </div>

        <div class="modal-foot">
          <button type="button" class="btn-cancel" id="cancelDetails">Annuler</button>
          <button type="submit" class="btn-save">Enregistrer</button>
        </div>
      </form>
    </div>
  </div>

  <div class="modal-backdrop" id="compareModal">
    <div class="modal wide">
      <div class="modal-head">
        <h3>⚖️ Comparatif côte à côte</h3>
        <div style="display:flex;gap:8px;align-items:center;">
          <button type="button" class="btn-ai" id="runCompareAi">🤖 Avis IA sur ce comparatif</button>
          <button type="button" class="modal-close" id="closeCompare">✕</button>
        </div>
      </div>
      <div id="compareAiOutput" class="ai-box" style="display:none;margin-bottom:14px;"></div>
      <div class="cmp-scroll" id="compareBody"></div>
    </div>
  </div>

  <div class="modal-backdrop" id="syncConfigModal">
    <div class="modal" style="max-width:540px;">
      <div class="modal-head">
        <h3>🔄 Configurer la synchronisation GitHub</h3>
        <button type="button" class="modal-close" id="closeSyncConfig">✕</button>
      </div>
      <p style="font-size:0.82rem;color:var(--muted);margin-bottom:14px;">
        Stocké <strong>uniquement dans ce navigateur</strong> (<code>localStorage</code>). Permissions nécessaires sur votre token GitHub (fine-grained) : <strong>Repository → Actions: Read &amp; Write</strong> (pour <em>Synchroniser</em>) et <strong>Account → Gists: Read &amp; Write</strong> (pour <em>☁️ Sauver / Charger</em> en privé).
      </p>
      <div class="form-grid">
        <div class="field">
          <label for="syncRepo">Dépôt GitHub (owner/repo)</label>
          <input type="text" id="syncRepo" placeholder="webyo-dev/bmw-g23-watcher" />
        </div>
        <div class="field">
          <label for="syncWorkflow">Fichier workflow</label>
          <input type="text" id="syncWorkflow" placeholder="watch.yml" />
        </div>
        <div class="field">
          <label for="syncBranch">Branche</label>
          <input type="text" id="syncBranch" placeholder="main" />
        </div>
        <div class="field">
          <label for="syncToken">Token GitHub (PAT)</label>
          <input type="password" id="syncToken" placeholder="github_pat_... ou ghp_..." />
        </div>
        <div class="field" style="grid-column:1/-1;">
          <label for="syncGistId">ID du Gist privé (créé auto au 1er ☁️ Sauver — à copier sur votre téléphone)</label>
          <div style="display:flex;gap:8px;align-items:center;">
            <input type="text" id="syncGistId" placeholder="Laissez vide pour création auto lors de la 1ère sauvegarde" style="flex:1;" />
            <button type="button" class="btn-cancel" id="copyGistIdBtn" style="padding:8px 12px;white-space:nowrap;">Copier</button>
          </div>
        </div>
      </div>
      <label class="check-item" style="margin-top:10px;">
        <input type="checkbox" id="syncAutoLoad" />
        <span>Charger automatiquement ma sauvegarde Gist à l’ouverture de la page</span>
      </label>
      <label class="check-item" style="margin-top:6px;">
        <input type="checkbox" id="syncAutoSave" />
        <span>Sauvegarder automatiquement mes sélections &amp; fiches dans le Gist (PC ↔ téléphone)</span>
      </label>
      <div id="syncGistMeta" style="font-size:0.76rem;color:var(--muted);margin-top:8px;"></div>
      <div style="margin-top:12px;font-size:0.8rem;">
        <a class="cmp-link" id="syncActionsFallbackLink" href="https://github.com/webyo-dev/bmw-g23-watcher/actions/workflows/watch.yml" target="_blank" rel="noopener noreferrer">↗ Ouvrir directement GitHub Actions (sans token) →</a>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn-cancel" id="clearSyncConfig">Effacer le token</button>
        <button type="button" class="btn-save" id="saveSyncConfig">Enregistrer</button>
      </div>
    </div>
  </div>

  <div class="modal-backdrop" id="aiConfigModal">
    <div class="modal" style="max-width:520px;">
      <div class="modal-head">
        <h3>⚙️ Configurer l'analyse IA (privée)</h3>
        <button type="button" class="modal-close" id="closeAiConfig">✕</button>
      </div>
      <p style="font-size:0.82rem;color:var(--muted);margin-bottom:14px;">
        Votre clé est enregistrée <strong>uniquement dans ce navigateur</strong> (<code>localStorage</code>) — elle n'est jamais envoyée sur GitHub. Option gratuite recommandée : <strong>Google Gemini</strong> via <em>aistudio.google.com</em>.
      </p>
      <div class="form-grid">
        <div class="field">
          <label for="aiProvider">Fournisseur &amp; modèle IA</label>
          <select id="aiProvider">
            <option value="custom_openai:gemini-4-neon">OpenAI Compatible — gemini-4-neon</option>
            <option value="custom_openai:gemini-4-carbon">OpenAI Compatible — gemini-4-carbon</option>
            <option value="custom_openai:gemini-4-argon">OpenAI Compatible — gemini-4-argon</option>
            <option value="custom_openai:gemini-4-hydrogen">OpenAI Compatible — gemini-4-hydrogen</option>
            <option value="custom_openai:custom">OpenAI Compatible — autre modèle</option>
            <option value="gemini:gemini-2.5-pro">Google Gemini officiel — 2.5 Pro</option>
            <option value="gemini:gemini-2.5-flash">Google Gemini officiel — 2.5 Flash</option>
            <option value="openai:gpt-4o-mini">OpenAI officiel — gpt-4o-mini</option>
          </select>
        </div>
        <div class="field" id="aiBaseUrlWrap" style="display:none;">
          <label for="aiBaseUrl">Base URL (OpenAI-compatible)</label>
          <input type="url" id="aiBaseUrl" placeholder="https://api.vibi.top/v1" />
        </div>
        <div class="field" id="aiCustomModelWrap" style="display:none;">
          <label for="aiCustomModel">Nom exact du modèle</label>
          <input type="text" id="aiCustomModel" placeholder="ex: gemini-4-neon" />
        </div>
        <div class="field">
          <label for="aiApiKey">Clé API</label>
          <input type="password" id="aiApiKey" placeholder="AIza... ou sk-..." />
        </div>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn-cancel" id="clearAiConfig">Effacer la clé</button>
        <button type="button" class="btn-save" id="saveAiConfig">Enregistrer</button>
      </div>
    </div>
  </div>

  <script>
    const DATA = ${safeJsonForScript(payload)};
    const eur = (n) => typeof n === 'number' ? Math.round(n).toLocaleString('fr-FR') + ' €' : 'N/C';
    const km = (n) => typeof n === 'number' ? Math.round(n).toLocaleString('fr-FR') + ' km' : 'N/C';
    const esc = (s) => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');

    const TRIAGE_STORAGE_KEY = 'bmw_g23_triage_v1';
    const DETAILS_STORAGE_KEY = 'bmw_g23_details_v1';
    const UI_STATE_STORAGE_KEY = 'bmw_g23_ui_state_v1';
    const AI_CONFIG_STORAGE_KEY = 'bmw_g23_ai_config_v1';
    const SYNC_CONFIG_STORAGE_KEY = 'bmw_g23_sync_config_v1';
    const MANUAL_OPTIONS_LIST = [
      'BMW Curved Display',
      'BMW OS 8.5 (LCI uniquement)',
      'Pack M Sport Pro',
      'Chauffe-nuque (Air Collar)',
      'Harman Kardon',
      'Affichage tête haute (HUD)',
      'Filet anti-remous',
      'Caméra 360 / Park Assist Plus',
      'Accès Confort',
      'Sièges chauffants',
      'Volant chauffant',
      'ACC+ Stop & Go',
      'Drive Assist Pro',
      'Garantie BMW Premium Selection'
    ];
    let triageMap = {};
    let detailsMap = {};
    let compareKeys = [];
    try {
      triageMap = JSON.parse(localStorage.getItem(TRIAGE_STORAGE_KEY) || '{}') || {};
    } catch { triageMap = {}; }
    try {
      detailsMap = JSON.parse(localStorage.getItem(DETAILS_STORAGE_KEY) || '{}') || {};
    } catch { detailsMap = {}; }
    const saveTriage = () => {
      try { localStorage.setItem(TRIAGE_STORAGE_KEY, JSON.stringify(triageMap)); } catch {}
      scheduleAutoCloudSave();
    };
    const saveDetails = () => {
      try { localStorage.setItem(DETAILS_STORAGE_KEY, JSON.stringify(detailsMap)); } catch {}
      scheduleAutoCloudSave();
    };
    let autoCloudSaveTimer = null;
    const scheduleAutoCloudSave = () => {
      try {
        const cfg = getSyncConfig();
        if (!cfg.token || !cfg.gistId || !cfg.autoSave) return;
      } catch { return; }
      clearTimeout(autoCloudSaveTimer);
      autoCloudSaveTimer = setTimeout(() => {
        if (typeof saveToCloudGist === 'function') saveToCloudGist(true);
      }, 1500);
    };
    const loadStoredUiState = () => {
      try { return JSON.parse(localStorage.getItem(UI_STATE_STORAGE_KEY) || '{}') || {}; } catch { return {}; }
    };
    const buildUiState = () => ({
      activeTriage,
      activeSource,
      onlyDrops,
      onlyRecent,
      onlyUpdates,
      onlyWheels19,
      compFollowFilters,
      compCollapsed,
      filterDrawerOpen,
      sort: document.getElementById('sort')?.value || 'score_desc',
      search: document.getElementById('search')?.value || '',
      selectedOptions: Array.from(selectedOptions),
      maxPriceFilter: maxPriceFilter < maxSliderPrice ? maxPriceFilter : null,
      compareKeys: Array.isArray(compareKeys) ? compareKeys.slice(0, 4) : []
    });
    const saveUiState = (triggerCloud = true) => {
      try { localStorage.setItem(UI_STATE_STORAGE_KEY, JSON.stringify(buildUiState())); } catch {}
      if (triggerCloud) scheduleAutoCloudSave();
    };
    const applyUiState = (st) => {
      if (!st || typeof st !== 'object') return;
      if (typeof st.activeTriage === 'string') activeTriage = st.activeTriage;
      if (typeof st.activeSource === 'string') activeSource = st.activeSource;
      if (typeof st.onlyDrops === 'boolean') onlyDrops = st.onlyDrops;
      if (typeof st.onlyRecent === 'boolean') onlyRecent = st.onlyRecent;
      if (typeof st.onlyUpdates === 'boolean') onlyUpdates = st.onlyUpdates;
      if (typeof st.onlyWheels19 === 'boolean') onlyWheels19 = st.onlyWheels19;
      if (typeof st.compFollowFilters === 'boolean') compFollowFilters = st.compFollowFilters;
      if (typeof st.compCollapsed === 'boolean') compCollapsed = st.compCollapsed;
      if (typeof st.filterDrawerOpen === 'boolean') filterDrawerOpen = st.filterDrawerOpen;
      if (Array.isArray(st.selectedOptions)) {
        selectedOptions = new Set(st.selectedOptions.filter((o) => MANUAL_OPTIONS_LIST.includes(o)));
      }
      if (Array.isArray(st.compareKeys)) {
        const validKeys = allItemsByKey();
        compareKeys = st.compareKeys.filter((k) => validKeys.has(k)).slice(0, 4);
      }
      const sortEl = document.getElementById('sort');
      if (sortEl && typeof st.sort === 'string') sortEl.value = st.sort;
      const searchEl = document.getElementById('search');
      if (searchEl && typeof st.search === 'string') searchEl.value = st.search;
      if (typeof st.maxPriceFilter === 'number' && st.maxPriceFilter > 0) {
        maxPriceFilter = Math.min(maxSliderPrice, Math.max(Number(priceSliderEl.min || 0), st.maxPriceFilter));
        priceSliderEl.value = String(maxPriceFilter);
        priceLabelEl.textContent = eur(maxPriceFilter);
      } else {
        maxPriceFilter = maxSliderPrice;
        priceSliderEl.value = String(maxSliderPrice);
        priceLabelEl.textContent = eur(maxPriceFilter);
      }
      syncControlButtons();
    };
    const syncControlButtons = () => {
      document.querySelectorAll('.pill[data-triage]').forEach((b) => {
        b.classList.toggle('active', b.dataset.triage === activeTriage);
      });
      document.querySelectorAll('.pill[data-source]').forEach((b) => {
        b.classList.toggle('active', b.dataset.source === activeSource);
      });
      document.getElementById('dropOnly')?.classList.toggle('active', onlyDrops);
      document.getElementById('recentOnly')?.classList.toggle('active', onlyRecent);
      document.getElementById('updatesOnly')?.classList.toggle('active', onlyUpdates);
      document.getElementById('wheels19Only')?.classList.toggle('active', onlyWheels19);
      document.getElementById('filterDrawer')?.classList.toggle('open', filterDrawerOpen);
      document.getElementById('toggleFilterDrawer')?.classList.toggle('active', filterDrawerOpen || getActiveFiltersCount() > 0);
      const compSec = document.getElementById('comparatorSection');
      if (compSec) compSec.classList.toggle('collapsed', compCollapsed);
      const compToggle = document.getElementById('toggleComparatorBtn');
      if (compToggle) compToggle.textContent = compCollapsed ? '▸ Afficher' : '▾ Réduire';
    };
    const getActiveFiltersCount = () => {
      let c = 0;
      if (activeSource !== 'all') c++;
      if (onlyDrops) c++;
      if (onlyRecent) c++;
      if (onlyUpdates) c++;
      if (onlyWheels19) c++;
      if (maxPriceFilter < maxSliderPrice) c++;
      c += selectedOptions.size;
      return c;
    };
    const getStatus = (key) => triageMap[key] || '';
    const getDetail = (key) => detailsMap[key] || {};
    const allItemsByKey = () => {
      const m = new Map();
      for (const it of DATA.eligible) m.set(it.key, it);
      for (const it of DATA.watched) m.set(it.key, it);
      return m;
    };
    const effectiveWheels = (item) => {
      const d = getDetail(item.key);
      return d.wheels || item.wheelStatus || 'unknown';
    };
    const effectiveLci = (item) => {
      const d = getDetail(item.key);
      return d.lci || item.lciStatus || 'unknown';
    };
    const effectiveMec = (item) => {
      const d = getDetail(item.key);
      return d.mec || item.firstRegistration;
    };
    const effectiveLocation = (item) => {
      const d = getDetail(item.key);
      return d.location || item.location || '';
    };
    const formatShortDateFr = (iso) => {
      if (!iso) return '';
      try {
        return new Date(iso).toLocaleString('fr-FR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Paris' });
      } catch { return String(iso).slice(0, 10); }
    };
    const parseAnyDateMs = (raw) => {
      if (!raw) return null;
      const s = String(raw).trim();
      if (!s) return null;
      const norm = /^\\d{4}-\\d{2}-\\d{2} \\d{2}:\\d{2}/.test(s) ? s.replace(' ', 'T') : s;
      const ms = Date.parse(norm);
      return Number.isFinite(ms) ? ms : null;
    };
    const getRecencyInfo = (item) => {
      const pubMs = parseAnyDateMs(item.publishedAtRaw);
      const seenMs = parseAnyDateMs(item.firstSeenAt);
      const refMs = pubMs ?? seenMs;
      if (refMs === null) return { isRecent: false, daysAgo: null, label: '', title: '' };
      const diffMs = Math.max(0, Date.now() - refMs);
      const daysAgo = Math.floor(diffMs / 86400000);
      const isRecent = diffMs <= 7 * 86400000;
      const verb = pubMs !== null ? 'Publiée' : 'Vue';
      const rel = daysAgo === 0 ? 'aujourd’hui' : (daysAgo === 1 ? 'hier' : 'il y a ' + daysAgo + ' j');
      return {
        isRecent,
        daysAgo,
        label: '🆕 ' + (daysAgo === 0 ? 'Aujourd’hui' : (daysAgo === 1 ? 'Hier' : 'Il y a ' + daysAgo + ' j')),
        title: verb + ' ' + rel + (pubMs === null ? ' (date de publication non fournie)' : '')
      };
    };
    const effectiveAvailability = (item) => {
      const d = getDetail(item.key);
      if (d.availability && ['active', 'reserved', 'sold', 'disabled'].includes(d.availability)) {
        return { status: d.availability, manual: true, lastSeenAt: item.lastSeenAt || '' };
      }
      if (item.availability === 'unavailable') {
        return { status: 'unavailable', manual: false, lastSeenAt: item.lastSeenAt || '', missingRuns: item.missingRuns || 1 };
      }
      return { status: 'active', manual: false, lastSeenAt: item.lastSeenAt || '' };
    };
    const isUnavailableStatus = (st) => st === 'sold' || st === 'disabled' || st === 'unavailable';
    const availabilityLabel = (av) => {
      if (av.status === 'sold') return '🏷️ VENDUE';
      if (av.status === 'disabled') return '🚫 DÉSACTIVÉE';
      if (av.status === 'reserved') return '🤝 RÉSERVÉE';
      if (av.status === 'unavailable') return '🚫 NON VUE / DÉSACTIVÉE ?';
      return '✅ Disponible';
    };
    const parseAmount = (val) => {
      if (val === '' || val === null || val === undefined) return 0;
      const n = Number(String(val).replace(/\\s+/g, '').replace(',', '.'));
      return Number.isFinite(n) && n > 0 ? Math.round(n) : 0;
    };
    const parseRating = (val) => {
      if (val === '' || val === null || val === undefined) return null;
      const n = Number(String(val).replace(',', '.'));
      if (!Number.isFinite(n)) return null;
      return Math.max(0, Math.min(10, Math.round(n * 10) / 10));
    };
    const parseOptionalAmount = (val) => {
      if (val === '' || val === null || val === undefined) return null;
      const n = Number(String(val).replace(/\\s+/g, '').replace(',', '.'));
      return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
    };
    const getPricingInfo = (item) => {
      const d = getDetail(item.key);
      const listedPrice = Number(item.price || 0);
      const negotiatedPrice = parseOptionalAmount(d.negotiatedPrice);
      const basePrice = negotiatedPrice !== null ? negotiatedPrice : listedPrice;
      const negoDelta = negotiatedPrice !== null ? negotiatedPrice - listedPrice : 0;
      const carteGrise = parseAmount(d.feeCarteGrise);
      const delivery = parseAmount(d.feeDelivery);
      const dealer = parseAmount(d.feeDealer);
      const other = parseAmount(d.feeOther);
      const otherLabel = String(d.feeOtherLabel || '').trim();
      const totalFees = carteGrise + delivery + dealer + other;
      const totalCost = basePrice + totalFees;
      const hasCustomPricing = negotiatedPrice !== null || totalFees > 0;
      const feeParts = [];
      if (carteGrise > 0) feeParts.push('CG ' + eur(carteGrise));
      if (delivery > 0) feeParts.push('Liv. ' + eur(delivery));
      if (dealer > 0) feeParts.push('Conc. ' + eur(dealer));
      if (other > 0) feeParts.push((otherLabel || 'Autres') + ' ' + eur(other));
      return {
        listedPrice,
        negotiatedPrice,
        basePrice,
        negoDelta,
        fees: { carteGrise, delivery, dealer, other, otherLabel, total: totalFees, summary: feeParts.join(' + ') },
        totalCost,
        hasCustomPricing
      };
    };
    const optionMatches = (candidate, targetOpt) => {
      const a = String(candidate || '').toLowerCase();
      const ol = String(targetOpt || '').toLowerCase();
      if (!a || !ol) return false;
      return a === ol
        || (ol.includes('harman') && a.includes('harman'))
        || (ol.includes('air collar') && (a.includes('nuque') || a.includes('air collar')))
        || (ol.includes('hud') && (a.includes('hud') || a.includes('tête haute') || a.includes('tete haute')))
        || (ol.includes('caméra 360') && (a.includes('360') || a.includes('park assist plus')))
        || (ol.includes('anti-remous') && a.includes('remous'))
        || (ol.includes('m sport pro') && a.includes('m sport pro'))
        || (ol.includes('sièges chauffants') && a.includes('chauffant'))
        || (ol.includes('volant chauffant') && a.includes('volant chauffant'))
        || (ol.includes('accès confort') && a.includes('confort'))
        || (ol.includes('stop & go') && (a.includes('stop & go') || a.includes('acc+')))
        || (ol.includes('drive assist pro') && a.includes('drive assist pro'))
        || (ol.includes('os 8.5') && a.includes('os 8.5'))
        || (ol.includes('curved display') && a.includes('curved'))
        || (ol.includes('premium selection') && a.includes('premium selection'));
    };
    const hasOption = (item, targetOpt) => mergedOptions(item).some((o) => optionMatches(o, targetOpt));
    const priceBucketBonus = (price, medianPrice) => {
      if (typeof medianPrice === 'number' && medianPrice > 0) {
        const pct = ((price - medianPrice) / medianPrice) * 100;
        if (pct <= -10) return 2.0;
        if (pct <= -5) return 1.0;
        if (pct < 0) return 0.4;
        return 0;
      }
      if (price <= 45000) return 1.0;
      if (price <= 47500) return 0.5;
      return 0;
    };
    const getAppreciation = (score, effLci) => {
      if (effLci === 'pre_lci') return { label: '⚠️ Pré-LCI', cls: 'low' };
      if (score >= 9.0) return { label: '🔥 Exceptionnelle', cls: 'exc' };
      if (score >= 8.0) return { label: '✅ Très bonne', cls: 'exc' };
      if (score >= 7.0) return { label: '👍 Bonne affaire', cls: 'good' };
      if (score >= 6.0) return { label: '⚖️ Correcte', cls: 'ok' };
      return { label: '⚠️ À négocier', cls: 'low' };
    };
    const computeScoreFromState = (item, d) => {
      const base = Number(item.score || 0);
      let delta = 0;

      // Lissage du kilométrage si l'annonce stockée avait subi l'ancien saut brutal à 40 000 km
      const kmVal = Number(item.mileage);
      if (Number.isFinite(kmVal) && kmVal > 25000 && kmVal < 60000) {
        const oldKmBonus = kmVal <= 40000 ? 0.4 : 0;
        const smoothKmBonus = 1.0 - ((kmVal - 25000) / 35000) * 2.0;
        delta += smoothKmBonus - oldKmBonus;
      }

      // Impact du prix négocié et/ou des frais additionnels sur la note
      const listedPrice = Number(item.price || 0);
      const negPrice = parseOptionalAmount(d.negotiatedPrice);
      const totalFees = parseAmount(d.feeCarteGrise) + parseAmount(d.feeDelivery) + parseAmount(d.feeDealer) + parseAmount(d.feeOther);
      let priceScoreDelta = 0;
      if (negPrice !== null || totalFees > 0) {
        const effCost = (negPrice !== null ? negPrice : listedPrice) + totalFees;
        const netDiff = effCost - listedPrice;
        // Remplace l'ancien palier de prix et ajoute une sensibilité continue (~0.25 pt par 1 000 € gagnés/perdus)
        const bucketShift = priceBucketBonus(effCost, DATA.medianPrice) - priceBucketBonus(listedPrice, DATA.medianPrice);
        const continuousShift = Math.max(-1.5, Math.min(2.0, -netDiff / 4000));
        // On retient le signal le plus représentatif sans double-comptage excessif
        priceScoreDelta = Math.max(-1.8, Math.min(2.2, bucketShift * 0.6 + continuousShift * 0.7));
        delta += priceScoreDelta;
      }

      // Jantes vérifiées manuellement
      if (d.wheels === '19_confirmed' && item.wheelStatus !== '19_confirmed') delta += 0.8;
      else if (d.wheels === '18' || d.wheels === '17') delta -= 1.5;

      // Statut LCI vérifié manuellement
      if (d.lci === 'lci_confirmed' && item.lciStatus !== 'lci_confirmed') delta += 0.4;
      else if (d.lci === 'pre_lci') delta -= 2.0;

      // Durée de garantie vérifiée manuellement
      if (d.warranty) {
        const w = String(d.warranty).toLowerCase();
        const monthsMatch = w.match(/(\\d{2})\\s*mois/);
        const months = monthsMatch ? Number(monthsMatch[1]) : 0;
        if (months >= 36 || /\\b2029\\b|\\b2030\\b/.test(w)) delta += 0.5;
        else if (months >= 24 || /\\b2028\\b/.test(w)) delta += 0.3;
      }

      // Rapport historique
      if (d.histStatus === 'clean') delta += 0.6;
      else if (d.histStatus === 'warn') delta -= 0.5;
      else if (d.histStatus === 'issue') delta -= 2.0;

      // 1ère main
      if (d.owners === '1') delta += 0.3;

      // Options ajoutées manuellement (non déjà détectées automatiquement)
      const autoList = item.options || [];
      let manualOptBonus = 0;
      for (const opt of (Array.isArray(d.options) ? d.options : [])) {
        const alreadyAuto = autoList.some((a) => optionMatches(a, opt));
        if (!alreadyAuto) manualOptBonus += 0.4;
      }
      delta += Math.min(1.5, manualOptBonus);

      let score = Math.max(0, Math.min(10, Math.round((base + delta) * 10) / 10));
      // Plafonne une pré-LCI à 7.0/10 max pour qu'elle ne talonne jamais une vraie LCI
      if (d.lci === 'pre_lci' && score > 7.0) {
        score = 7.0;
      }
      const effLci = d.lci || item.lciStatus || 'unknown';
      const autoScore = score;
      const personalRating = parseRating(d.personalRating);
      const hasPersonalRating = personalRating !== null;
      const globalScore = hasPersonalRating
        ? Math.max(0, Math.min(10, Math.round((autoScore * 0.5 + personalRating * 0.5) * 10) / 10))
        : autoScore;
      const adjusted = Math.abs(autoScore - base) > 0.01 || hasPersonalRating;
      return {
        score: globalScore,
        autoScore,
        personalRating,
        hasPersonalRating,
        baseScore: base,
        adjusted,
        priceScoreDelta: Math.round(priceScoreDelta * 10) / 10,
        appreciation: getAppreciation(globalScore, effLci)
      };
    };
    const effectiveScoreInfo = (item) => computeScoreFromState(item, getDetail(item.key));

    const getAiConfig = () => {
      try { return JSON.parse(localStorage.getItem(AI_CONFIG_STORAGE_KEY) || '{}') || {}; } catch { return {}; }
    };
    const saveAiConfig = (cfg) => {
      try { localStorage.setItem(AI_CONFIG_STORAGE_KEY, JSON.stringify(cfg)); } catch {}
    };
    async function callUserAi(systemPrompt, userPrompt, images = []) {
      const cfg = getAiConfig();
      if (!cfg.apiKey) {
        populateAiConfigModal(cfg);
        document.getElementById('aiConfigModal').classList.add('open');
        throw new Error('NO_KEY');
      }
      const rawProvider = cfg.provider || 'custom_openai:gemini-4-neon';
      const [engine, presetModel] = rawProvider.includes(':') ? rawProvider.split(':') : [rawProvider, rawProvider === 'openai' ? 'gpt-4o-mini' : 'gemini-2.5-flash'];
      const buildOpenAiUserContent = () => {
        if (!images || images.length === 0) return userPrompt;
        return [
          { type: 'text', text: userPrompt },
          ...images.map((img) => ({ type: 'image_url', image_url: { url: img.dataUrl } }))
        ];
      };
      if (engine === 'custom_openai') {
        const baseUrl = String(cfg.baseUrl || 'https://api.vibi.top/v1').trim().replace(/\\/+$/, '');
        const modelId = presetModel === 'custom'
          ? (cfg.customModel || 'gemini-4-carbon').trim()
          : (presetModel || 'gemini-4-carbon').trim();
        const res = await fetch(baseUrl + '/chat/completions', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: 'Bearer ' + cfg.apiKey
          },
          body: JSON.stringify({
            model: modelId,
            temperature: 0.3,
            messages: [
              { role: 'system', content: systemPrompt },
              { role: 'user', content: buildOpenAiUserContent() }
            ]
          })
        });
        if (!res.ok) {
          let detail = '';
          try {
            const errJson = await res.json();
            detail = errJson?.error?.message ? ' — ' + errJson.error.message : '';
          } catch {}
          throw new Error('Custom OpenAI (' + modelId + ') HTTP ' + res.status + detail);
        }
        const data = await res.json();
        return data?.choices?.[0]?.message?.content || 'Aucune réponse.';
      }
      if (engine === 'gemini') {
        let modelId = presetModel === 'custom'
          ? (cfg.customModel || 'gemini-2.5-pro').trim()
          : (presetModel || 'gemini-2.5-pro').trim();
        if (/2\\.5\\s*pro/i.test(modelId) && /google|gemini/i.test(modelId)) modelId = 'gemini-2.5-pro';
        else if (/2\\.5\\s*flash/i.test(modelId) && /google|gemini/i.test(modelId)) modelId = 'gemini-2.5-flash';
        else if (/^models\\//i.test(modelId)) modelId = modelId.replace(/^models\\//i, '');
        const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(modelId) + ':generateContent?key=' + encodeURIComponent(cfg.apiKey);
        const parts = [{ text: userPrompt }];
        for (const img of (images || [])) {
          parts.push({ inlineData: { mimeType: img.mimeType || 'image/jpeg', data: img.base64 } });
        }
        const res = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            systemInstruction: { parts: [{ text: systemPrompt }] },
            contents: [{ role: 'user', parts }],
            generationConfig: { temperature: 0.3 }
          })
        });
        if (!res.ok) {
          let detail = '';
          try {
            const errJson = await res.json();
            detail = errJson?.error?.message ? ' — ' + errJson.error.message : '';
          } catch {}
          throw new Error('Gemini (' + modelId + ') HTTP ' + res.status + detail);
        }
        const data = await res.json();
        return data?.candidates?.[0]?.content?.parts?.[0]?.text || 'Aucune réponse.';
      }
      const res = await fetch('https://api.openai.com/v1/chat/completions', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + cfg.apiKey
        },
        body: JSON.stringify({
          model: presetModel || 'gpt-4o-mini',
          temperature: 0.3,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: buildOpenAiUserContent() }
          ]
        })
      });
      if (!res.ok) throw new Error('OpenAI HTTP ' + res.status);
      const data = await res.json();
      return data?.choices?.[0]?.message?.content || 'Aucune réponse.';
    }

    function updateAiModalFields(selVal) {
      document.getElementById('aiBaseUrlWrap').style.display = selVal.startsWith('custom_openai:') ? 'block' : 'none';
      document.getElementById('aiCustomModelWrap').style.display = (selVal === 'custom_openai:custom' || selVal === 'gemini:custom') ? 'block' : 'none';
    }

    function populateAiConfigModal(cfg) {
      const sel = document.getElementById('aiProvider');
      const val = cfg.provider === 'gemini'
        ? 'gemini:gemini-2.5-flash'
        : (cfg.provider === 'openai' ? 'openai:gpt-4o-mini' : (cfg.provider || 'custom_openai:gemini-4-neon'));
      sel.value = val;
      document.getElementById('aiBaseUrl').value = cfg.baseUrl || 'https://api.vibi.top/v1';
      document.getElementById('aiCustomModel').value = cfg.customModel || '';
      document.getElementById('aiApiKey').value = cfg.apiKey || '';
      updateAiModalFields(val);
    }

    const mergedOptions = (item) => {
      const d = getDetail(item.key);
      const set = new Set([...(item.options || []), ...(Array.isArray(d.options) ? d.options : [])]);
      return Array.from(set);
    };
    const toggleStatus = (key, target) => {
      if (triageMap[key] === target) {
        delete triageMap[key];
      } else {
        triageMap[key] = target;
      }
      saveTriage();
      render();
    };

    let activeTriage = 'active';
    let activeSource = 'all';
    let onlyDrops = false;
    let onlyRecent = false;
    let onlyUpdates = false;
    let onlyWheels19 = false;
    let compFollowFilters = true;
    let compCollapsed = false;
    let filterDrawerOpen = false;
    let selectedOptions = new Set();

    const priceSliderEl = document.getElementById('priceMax');
    const priceLabelEl = document.getElementById('priceMaxLabel');
    const minSliderPrice = DATA.eligible.length
      ? Math.floor(Math.min(...DATA.eligible.map((i) => i.price)) / 500) * 500
      : 35000;
    const baseMaxSliderPrice = Math.ceil((DATA.maxAllowedExclusive || 48000) / 500) * 500;
    let maxSliderPrice = baseMaxSliderPrice;
    priceSliderEl.min = String(minSliderPrice);
    priceSliderEl.max = String(maxSliderPrice);
    priceSliderEl.value = String(maxSliderPrice);
    let maxPriceFilter = maxSliderPrice;
    priceLabelEl.textContent = eur(maxPriceFilter);

    function syncPriceSliderBounds() {
      const allTotals = DATA.eligible.map((i) => getPricingInfo(i).totalCost);
      const allMin = allTotals.length ? Math.floor(Math.min(...allTotals) / 500) * 500 : minSliderPrice;
      const neededMax = allTotals.length ? Math.ceil(Math.max(baseMaxSliderPrice, ...allTotals) / 500) * 500 : baseMaxSliderPrice;
      const wasAtMax = maxPriceFilter >= maxSliderPrice;
      priceSliderEl.min = String(Math.min(minSliderPrice, allMin));
      maxSliderPrice = neededMax;
      priceSliderEl.max = String(maxSliderPrice);
      if (wasAtMax || maxPriceFilter > maxSliderPrice) {
        maxPriceFilter = maxSliderPrice;
        priceSliderEl.value = String(maxSliderPrice);
        priceLabelEl.textContent = eur(maxPriceFilter);
      }
    }

    function renderOptionsFilterBar() {
      const chipsEl = document.getElementById('optionsFilterChips');
      const clearBtn = document.getElementById('clearOptionsFilter');
      const countBadge = document.getElementById('activeFilterCount');
      const resetAllBtn = document.getElementById('resetAllFiltersBtn');
      const activeChipsEl = document.getElementById('activeFilterChips');
      if (!chipsEl) return;

      const activePool = DATA.eligible.filter((i) => getStatus(i.key) !== 'hidden');
      chipsEl.innerHTML = MANUAL_OPTIONS_LIST.map((opt) => {
        const cnt = activePool.filter((i) => hasOption(i, opt)).length;
        const isOn = selectedOptions.has(opt);
        return '<button type="button" class="opt-chip' + (isOn ? ' active' : '') + '" data-opt-filter="' + esc(opt) + '">'
          + esc(opt) + '<span class="opt-cnt">(' + cnt + ')</span></button>';
      }).join('');

      clearBtn.style.display = selectedOptions.size > 0 ? 'inline-block' : 'none';

      const totalFilters = getActiveFiltersCount();
      if (countBadge) countBadge.textContent = totalFilters > 0 ? ' (' + totalFilters + ')' : '';
      if (resetAllBtn) resetAllBtn.style.display = totalFilters > 0 || (document.getElementById('search')?.value || '').trim() ? 'inline-block' : 'none';
      document.getElementById('toggleFilterDrawer')?.classList.toggle('active', filterDrawerOpen || totalFilters > 0);

      if (activeChipsEl) {
        const chips = [];
        if (activeSource !== 'all') chips.push('<button type="button" class="active-chip" data-rm-filter="source">' + esc(activeSource) + ' ×</button>');
        if (onlyUpdates) chips.push('<button type="button" class="active-chip" data-rm-filter="updates">✨ Nouvelles / MÀJ ×</button>');
        if (onlyRecent) chips.push('<button type="button" class="active-chip" data-rm-filter="recent">🆕 &lt; 7 jours ×</button>');
        if (onlyDrops) chips.push('<button type="button" class="active-chip" data-rm-filter="drops">📉 Baisses ×</button>');
        if (onlyWheels19) chips.push('<button type="button" class="active-chip" data-rm-filter="wheels19">🛞 19" confirmées ×</button>');
        if (maxPriceFilter < maxSliderPrice) chips.push('<button type="button" class="active-chip" data-rm-filter="price">≤ ' + esc(eur(maxPriceFilter)) + ' ×</button>');
        for (const opt of selectedOptions) {
          chips.push('<button type="button" class="active-chip" data-rm-opt="' + esc(opt) + '">' + esc(opt) + ' ×</button>');
        }
        activeChipsEl.innerHTML = chips.join('');
        activeChipsEl.classList.toggle('show', chips.length > 0);
      }
    }

    function renderUpdatesSpotlight() {
      const section = document.getElementById('updatesSection');
      const grid = document.getElementById('updatesGrid');
      const badge = document.getElementById('updatesBadgeCount');
      const kpiCnt = document.getElementById('kpiUpdatesCount');
      if (!section || !grid) return;

      const allItems = [...DATA.eligible, ...DATA.watched];
      const changedItems = allItems
        .filter((i) => getStatus(i.key) !== 'hidden' && (i.isNewImport || i.isPriceUpdated))
        .sort((a, b) => {
          const ta = a.isPriceUpdated && a.lastPriceChangeAt ? a.lastPriceChangeAt : a.firstSeenAt;
          const tb = b.isPriceUpdated && b.lastPriceChangeAt ? b.lastPriceChangeAt : b.firstSeenAt;
          return String(tb || '').localeCompare(String(ta || ''));
        });

      const eligibleUpdatesCount = DATA.eligible.filter((i) => getStatus(i.key) !== 'hidden' && (i.isNewImport || i.isPriceUpdated)).length;
      if (kpiCnt) kpiCnt.textContent = String(eligibleUpdatesCount);

      if (changedItems.length === 0) {
        section.style.display = 'none';
        return;
      }

      section.style.display = 'block';
      if (badge) badge.textContent = '(' + changedItems.length + ')';
      grid.innerHTML = changedItems.slice(0, 6).map((item) => {
        const isUpd = Boolean(item.isPriceUpdated);
        const cls = isUpd ? 'is-price-upd' : 'is-new-imp';
        const tag = isUpd
          ? '<span style="color:#fde68a;font-weight:700;">🔄 PRIX MÀJ</span>'
          : '<span style="color:#6ee7b7;font-weight:700;">🆕 NOUVELLE</span>';
        const dateStr = isUpd && item.lastPriceChangeAt
          ? formatShortDateFr(item.lastPriceChangeAt)
          : formatShortDateFr(item.firstSeenAt);
        const priceTxt = isUpd && typeof item.previousPrice === 'number'
          ? esc(eur(item.previousPrice)) + ' → <strong>' + esc(eur(item.price)) + '</strong>'
          : '<strong>' + esc(eur(item.price)) + '</strong>';
        return '<div class="update-item ' + cls + '" data-jump-key="' + esc(item.key) + '">'
          + '<div class="update-item-top">' + tag + '<span style="color:var(--muted);">' + esc(item.source) + ' · ' + esc(dateStr) + '</span></div>'
          + '<div class="update-item-title">' + esc(item.title) + '</div>'
          + '<div class="update-item-meta"><span>' + priceTxt + '</span><span>' + esc(km(item.mileage)) + ' · ' + esc(effectiveMec(item)) + '</span></div>'
          + '</div>';
      }).join('');
    }

    function renderCard(item) {
      const scoreInfo = effectiveScoreInfo(item);
      const scoreClass = scoreInfo.score >= 8.5 ? 'score high' : (scoreInfo.score >= 7 ? 'score' : (scoreInfo.score >= 6 ? 'score mid' : 'score low'));
      const scoreLabel = scoreInfo.score.toFixed(1) + '/10' + (scoreInfo.adjusted ? ' ✦' : '');
      const pricing = getPricingInfo(item);
      const displayPrice = pricing.hasCustomPricing ? pricing.totalCost : pricing.listedPrice;
      const delta = typeof DATA.medianPrice === 'number'
        ? displayPrice - DATA.medianPrice
        : null;
      const deltaTxt = delta === null
        ? ''
        : (delta > 0 ? '+' : '') + eur(delta) + ' vs médiane';
      const dropBadge = item.priceDrop < 0
        ? '<span class="drop">📉 ' + esc(eur(item.priceDrop)) + '</span>'
        : '';
      const negoBadge = pricing.negotiatedPrice !== null
        ? '<span class="price-chip ' + (pricing.negoDelta <= 0 ? 'nego-ok' : 'nego-up') + '">🤝 ' + (pricing.negoDelta > 0 ? '+' : '') + esc(eur(pricing.negoDelta)) + ' négocié</span>'
        : '';
      const feesBadge = pricing.fees.total > 0
        ? '<span class="price-chip fees" title="' + esc(pricing.fees.summary) + '">+' + esc(eur(pricing.fees.total)) + ' frais</span>'
        : '';
      const d = getDetail(item.key);
      const effLci = effectiveLci(item);
      const effWheels = effectiveWheels(item);
      const effMec = effectiveMec(item);
      const lciBadge = effLci === 'lci_confirmed'
        ? '<span class="opt" style="background:rgba(59,130,246,0.18);border-color:rgba(59,130,246,0.42);color:#93c5fd;">✨ LCI</span>'
        : (effLci === 'pre_lci'
          ? '<span class="opt hist-bad">❌ Pré-LCI</span>'
          : '');
      const wheelBadge = effWheels === '19_confirmed'
        ? '<span class="opt" style="background:rgba(16,185,129,0.16);border-color:rgba(16,185,129,0.38);color:#6ee7b7;">🛞 Jantes 19"</span>'
        : (effWheels === '18' || effWheels === '17'
          ? '<span class="opt hist-bad">🛞 Jantes ' + esc(effWheels) + '"</span>'
          : '<span class="opt" style="background:rgba(245,158,11,0.14);border-color:rgba(245,158,11,0.34);color:#fcd34d;">🛞 Jantes à vérifier</span>');
      const histBadge = d.histStatus === 'clean'
        ? '<span class="opt hist-ok">🧾 Hist. OK</span>'
        : (d.histStatus === 'warn'
          ? '<span class="opt hist-warn">⚠️ Hist. à éclaircir</span>'
          : (d.histStatus === 'issue' ? '<span class="opt hist-bad">❌ Hist. alerte</span>' : ''));
      const warrantyBadge = d.warranty
        ? '<span class="opt" style="background:rgba(16,185,129,0.14);border-color:rgba(16,185,129,0.34);color:#6ee7b7;">🛡️ ' + esc(d.warranty) + '</span>'
        : '';
      const opts = [lciBadge, wheelBadge, histBadge, warrantyBadge].filter(Boolean).concat(
        mergedOptions(item).filter((o) => !o.toLowerCase().includes('jantes 19')).slice(0, 4)
          .map((o) => '<span class="opt">' + esc(o) + '</span>')
      ).join('');

      const st = getStatus(item.key);
      const stClass = st ? ' status-' + st : '';
      const av = effectiveAvailability(item);
      const avClass = av.status !== 'active' ? ' avail-' + av.status : '';
      const rec = getRecencyInfo(item);
      const isHighlightedNewImport = Boolean(item.isNewImport) && !isUnavailableStatus(av.status);
      const isHighlightedPriceUpd = Boolean(item.isPriceUpdated) && !isUnavailableStatus(av.status);
      const isHighlightedRecent = rec.isRecent && !isUnavailableStatus(av.status) && !isHighlightedNewImport;
      const recentClass = isHighlightedNewImport
        ? ' is-new-import'
        : (isHighlightedPriceUpd ? ' is-price-updated' : (isHighlightedRecent ? ' is-recent' : ''));
      const recentBadge = isHighlightedRecent
        ? '<span class="new-badge" title="' + esc(rec.title) + '">' + esc(rec.label) + '</span>'
        : '';
      const changeBanner = isHighlightedNewImport
        ? '<div class="change-banner new-import"><span>🆕 NOUVELLE ANNONCE IMPORTÉE</span><small>' + esc(formatShortDateFr(item.firstSeenAt)) + '</small></div>'
        : (isHighlightedPriceUpd
          ? '<div class="change-banner price-updated"><span>🔄 PRIX MIS À JOUR' + (typeof item.previousPrice === 'number' ? ' (' + esc(eur(item.previousPrice)) + ' → ' + esc(eur(item.price)) + ')' : '') + '</span><small>' + esc(formatShortDateFr(item.lastPriceChangeAt)) + '</small></div>'
          : '');
      const availBanner = av.status !== 'active'
        ? '<div class="avail-banner ' + av.status + '">'
            + '<span>' + esc(availabilityLabel(av)) + '</span>'
            + (av.lastSeenAt ? '<small>Vue : ' + esc(formatShortDateFr(av.lastSeenAt)) + '</small>' : '')
          + '</div>'
        : '';
      const keyAttr = esc(item.key);
      const isCompared = compareKeys.includes(item.key);
      const hasCustom = Boolean(d.mec || d.lci || d.wheels || d.warranty || d.histStatus || d.histUrl || d.notes || d.availability || pricing.hasCustomPricing || (d.options && d.options.length));

      return '<article class="card' + stClass + avClass + recentClass + '" data-card-key="' + keyAttr + '">'
        + changeBanner
        + availBanner
        + '<div class="card-top">'
        +   '<div class="source-group"><span class="source-tag">' + esc(item.source) + '</span>' + recentBadge + '</div>'
        +   '<div class="score-group">'
        +     '<span class="appreciation-badge ' + scoreInfo.appreciation.cls + '">' + esc(scoreInfo.appreciation.label) + '</span>'
        +     '<span class="' + scoreClass + '" title="' + (scoreInfo.hasPersonalRating ? 'Note globale (50% IA ' + scoreInfo.autoScore.toFixed(1) + ' + 50% Perso ' + scoreInfo.personalRating.toFixed(1) + ')' : (scoreInfo.adjusted ? 'Note recalculée (base ' + scoreInfo.baseScore.toFixed(1) + '/10)' : 'Note automatique')) + '">' + scoreLabel + '</span>'
        +   '</div>'
        + '</div>'
        + (scoreInfo.hasPersonalRating
          ? '<div style="font-size:0.74rem;color:var(--muted);text-align:right;margin-top:-6px;">IA ' + scoreInfo.autoScore.toFixed(1) + ' · Perso ' + scoreInfo.personalRating.toFixed(1) + ' → <strong style="color:var(--text);">Global ' + scoreInfo.score.toFixed(1) + '/10</strong></div>'
          : '')
        + '<a class="card-title" href="' + esc(item.url) + '" target="_blank" rel="noopener noreferrer">' + esc(item.title) + '</a>'
        + (effectiveLocation(item) ? '<div style="font-size:0.8rem;color:var(--muted);">📍 ' + esc(effectiveLocation(item)) + '</div>' : '')
        + '<div class="price-row">'
        +   '<span class="price">' + esc(eur(displayPrice)) + '</span>'
        +   (pricing.hasCustomPricing ? '<span class="price-strike" title="Prix affiché d’origine">' + esc(eur(pricing.listedPrice)) + '</span>' : '')
        +   dropBadge
        +   (deltaTxt ? '<span class="delta">' + esc(deltaTxt) + '</span>' : '')
        + '</div>'
        + (pricing.hasCustomPricing
          ? '<div class="price-subline">' + negoBadge + feesBadge + (pricing.fees.summary ? '<span>' + esc(pricing.fees.summary) + '</span>' : '') + '</div>'
          : '')
        + '<div class="meta">'
        +   '<div>1ère MEC<strong>' + esc(effMec) + '</strong></div>'
        +   '<div>Kilométrage<strong>' + esc(km(item.mileage)) + '</strong></div>'
        +   '<div>Moteur<strong>' + esc(item.engine) + '</strong></div>'
        + '</div>'
        + (opts ? '<div class="options">' + opts + '</div>' : '')
        + (d.histUrl ? '<div style="font-size:0.78rem;"><a class="cmp-link" href="' + esc(d.histUrl) + '" target="_blank" rel="noopener noreferrer">🧾 Ouvrir le rapport historique →</a></div>' : '')
        + (d.aiSummary ? '<div style="font-size:0.76rem;color:#c4b5fd;">🤖 Analyse IA enregistrée</div>' : '')
        + (d.notes ? '<div style="font-size:0.78rem;color:var(--muted);font-style:italic;">' + esc(d.notes.slice(0, 120)) + '</div>' : '')
        + '<div class="card-actions">'
        +   '<button type="button" class="act-btn' + (st === 'approved' ? ' active-approved' : '') + '" data-key="' + keyAttr + '" data-action="approved">⭐ Valider</button>'
        +   '<button type="button" class="act-btn' + (st === 'saved' ? ' active-saved' : '') + '" data-key="' + keyAttr + '" data-action="saved">⏸️ De côté</button>'
        +   '<button type="button" class="act-btn' + (st === 'hidden' ? ' active-hidden' : '') + '" data-key="' + keyAttr + '" data-action="hidden">' + (st === 'hidden' ? '↩ Restaurer' : '🗑️ Masquer') + '</button>'
        + '</div>'
        + '<div class="card-tools">'
        +   '<button type="button" class="tool-btn" data-edit-key="' + keyAttr + '">📝 Fiche / Options' + (hasCustom ? ' •' : '') + '</button>'
        +   '<button type="button" class="tool-btn' + (isCompared ? ' active-compare' : '') + '" data-compare-key="' + keyAttr + '">' + (isCompared ? '✓ Comparé' : '⚖️ Comparer') + '</button>'
        + '</div>'
        + '<a class="cta" href="' + esc(item.url) + '" target="_blank" rel="noopener noreferrer">Voir l’annonce →</a>'
        + '</article>';
    }

    function renderComparator() {
      const section = document.getElementById('comparatorSection');
      const grid = document.getElementById('comparatorGrid');
      const subEl = document.getElementById('compSub');
      const followBtn = document.getElementById('compFollowFilters');
      if (!section || !grid) return;

      const q = (document.getElementById('search')?.value || '').trim().toLowerCase();
      const activeCriteria = [];
      if (activeSource !== 'all') activeCriteria.push(activeSource);
      if (onlyUpdates) activeCriteria.push('Nouvelles / MÀJ');
      if (onlyDrops) activeCriteria.push('Baisses');
      if (onlyRecent) activeCriteria.push('< 7 jours');
      if (onlyWheels19) activeCriteria.push('19" confirmées');
      if (maxPriceFilter < maxSliderPrice) activeCriteria.push('≤ ' + eur(maxPriceFilter));
      for (const opt of selectedOptions) activeCriteria.push(opt);
      if (q) activeCriteria.push('« ' + q + ' »');

      // Exclut toujours les annonces masquées manuellement ou vendues/désactivées/absentes
      let pool = DATA.eligible.filter((i) => getStatus(i.key) !== 'hidden' && !isUnavailableStatus(effectiveAvailability(i).status));
      const allAvailableCount = pool.length;

      if (compFollowFilters) {
        pool = pool.filter((item) => {
          if (activeSource !== 'all' && item.source !== activeSource) return false;
          if (onlyUpdates && !(item.isNewImport || item.isPriceUpdated)) return false;
          if (onlyDrops && item.priceDrop >= 0) return false;
          if (onlyRecent && !getRecencyInfo(item).isRecent) return false;
          if (onlyWheels19 && effectiveWheels(item) !== '19_confirmed') return false;
          if (selectedOptions.size > 0) {
            for (const opt of selectedOptions) {
              if (!hasOption(item, opt)) return false;
            }
          }
          if (getPricingInfo(item).totalCost > maxPriceFilter) return false;
          if (!q) return true;
          const hay = (item.title + ' ' + item.engine + ' ' + item.source + ' ' + effectiveLocation(item) + ' ' + mergedOptions(item).join(' ')).toLowerCase();
          return hay.includes(q);
        });
      }

      // Si des non pré-LCI existent, on privilégie les vraies LCI / non exclues pour les podiums
      const lciPool = pool.filter((i) => effectiveLci(i) !== 'pre_lci');
      if (lciPool.length > 0) pool = lciPool;

      if (followBtn) {
        followBtn.classList.toggle('active', compFollowFilters);
        followBtn.textContent = compFollowFilters
          ? '🎯 Selon mes filtres (' + pool.length + ')'
          : '🌐 Toutes les actives (' + allAvailableCount + ')';
      }

      if (subEl) {
        if (compFollowFilters && activeCriteria.length > 0) {
          subEl.textContent = 'Basé sur vos critères : ' + activeCriteria.join(' · ') + ' — ' + pool.length + ' annonce(s) en lice';
        } else {
          subEl.textContent = 'Mis à jour en direct avec vos fiches, options, notes, prix négociés et annonces masquées (' + pool.length + ' annonce(s) en lice)';
        }
      }

      section.style.display = 'block';
      if (pool.length === 0) {
        grid.innerHTML = '<div class="empty" style="grid-column:1/-1;">Aucune annonce disponible ne correspond à tous vos critères indispensables. Assouplissez un filtre ou cliquez sur <strong>🎯 Selon mes filtres</strong> pour comparer toutes les annonces actives.</div>';
        return;
      }

      const medianPrice = DATA.medianPrice;
      const minPrice = Math.min(...pool.map((r) => getPricingInfo(r).totalCost));
      const maxPrice = Math.max(...pool.map((r) => getPricingInfo(r).totalCost), minPrice + 1);
      const maxKm = Math.max(...pool.map((r) => r.mileage || 0), 1);

      const analyze = (item) => {
        const d = getDetail(item.key);
        const pricing = getPricingInfo(item);
        const effLci = effectiveLci(item);
        const effWheels = effectiveWheels(item);
        const effMec = effectiveMec(item);
        const opts = mergedOptions(item);
        const pros = [];
        const checks = [];

        if (pricing.negotiatedPrice !== null && pricing.negoDelta < 0) {
          pros.push('Prix négocié : ' + eur(pricing.negoDelta));
        }
        if (typeof medianPrice === 'number' && pricing.totalCost < medianPrice) {
          const diff = medianPrice - pricing.totalCost;
          if (diff >= 500) pros.push(eur(diff) + ' sous la médiane (-' + Math.round((diff / medianPrice) * 100) + '%)');
        }
        if (item.priceDrop < 0) pros.push('Baisse récente de ' + eur(item.priceDrop));
        const rec = getRecencyInfo(item);
        if (rec.isRecent) pros.push(rec.title);
        if (typeof item.mileage === 'number' && item.mileage <= 20000) pros.push('Très faible km (' + km(item.mileage) + ')');
        if (effLci === 'lci_confirmed') pros.push('LCI confirmé');
        if (effWheels === '19_confirmed') pros.push('Jantes 19" confirmées');
        if (d.warranty) pros.push('Garantie : ' + d.warranty);
        if (d.histStatus === 'clean') pros.push('Rapport historique clean');
        if (d.owners === '1') pros.push('1ère main');
        if (opts.length > 0) pros.push(opts.length + ' option(s) clé(s)');

        if (pricing.fees.total > 0) checks.push('Inclut +' + eur(pricing.fees.total) + ' de frais (' + pricing.fees.summary + ')');
        if (effWheels !== '19_confirmed' && effWheels !== '18' && effWheels !== '17') {
          checks.push('Vérifier si jantes 19" (non précisé)');
        }
        if (String(effMec).includes('mois N/C')) checks.push('Préciser le mois exact de 1ère MEC');
        if (effLci !== 'lci_confirmed') checks.push('Confirmer le statut LCI (volant méplat / OS 8.5)');
        if (!d.histStatus) checks.push('Vérifier le rapport historique');
        if (d.histStatus === 'warn' || d.histStatus === 'issue') checks.push('Point de vigilance sur l’historique');
        if (checks.length === 0) checks.push('Tout semble validé — prêt à contacter le vendeur');

        return { pros: pros.slice(0, 3), checks: checks.slice(0, 2) };
      };

      const picks = [];
      const addPick = (badge, reason, item) => {
        if (!item) return;
        const a = analyze(item);
        picks.push({ badge, reason, item, pros: a.pros, checks: a.checks });
      };

      const bestOverall = [...pool].sort((a, b) => effectiveScoreInfo(b).score - effectiveScoreInfo(a).score || getPricingInfo(a).totalCost - getPricingInfo(b).totalCost || (a.mileage ?? 9e9) - (b.mileage ?? 9e9))[0];
      const bestOverallScore = effectiveScoreInfo(bestOverall);
      addPick('🏆 Meilleur choix global', 'Score le plus élevé (' + bestOverallScore.score.toFixed(1) + '/10' + (bestOverallScore.adjusted ? ' ✦' : '') + ' · ' + bestOverallScore.appreciation.label + ') parmi les ' + pool.length + ' annonces', bestOverall);

      const kmPool = pool.filter((r) => typeof r.mileage === 'number' && r.mileage > 0);
      const bestValue = [...(kmPool.length ? kmPool : pool)].sort((a, b) => {
        const pa = getPricingInfo(a).totalCost;
        const pb = getPricingInfo(b).totalCost;
        const va = (1 - (pa - minPrice) / Math.max(1, maxPrice - minPrice)) * 0.45 + (1 - (a.mileage ?? maxKm) / maxKm) * 0.35 + (effectiveScoreInfo(a).score / 10) * 0.2;
        const vb = (1 - (pb - minPrice) / Math.max(1, maxPrice - minPrice)) * 0.45 + (1 - (b.mileage ?? maxKm) / maxKm) * 0.35 + (effectiveScoreInfo(b).score / 10) * 0.2;
        return vb - va || pa - pb;
      })[0];
      addPick('💎 Meilleur rapport prix / km', 'Compromis optimal entre coût réel (' + eur(getPricingInfo(bestValue).totalCost) + '), km (' + km(bestValue.mileage) + ') et note', bestValue);

      const cheapest = [...pool].sort((a, b) => getPricingInfo(a).totalCost - getPricingInfo(b).totalCost || (a.mileage ?? 9e9) - (b.mileage ?? 9e9))[0];
      const cheapestCost = getPricingInfo(cheapest).totalCost;
      addPick('💰 Prix le plus bas', typeof medianPrice === 'number' ? eur(medianPrice - cheapestCost) + ' sous la médiane du marché' : 'Tarif d’entrée de la sélection', cheapest);

      if (kmPool.length > 0) {
        const lowestKm = [...kmPool].sort((a, b) => a.mileage - b.mileage || getPricingInfo(a).totalCost - getPricingInfo(b).totalCost)[0];
        addPick('🛣️ Plus faible kilométrage', 'Seulement ' + km(lowestKm.mileage) + ' au compteur', lowestKm);
      }

      const newest = [...pool].sort((a, b) => String(effectiveMec(b)).localeCompare(String(effectiveMec(a))) || getPricingInfo(a).totalCost - getPricingInfo(b).totalCost)[0];
      addPick('✨ Plus récente', '1ère mise en circulation : ' + effectiveMec(newest), newest);

      const mostEquipped = [...pool].sort((a, b) => mergedOptions(b).length - mergedOptions(a).length || effectiveScoreInfo(b).score - effectiveScoreInfo(a).score || getPricingInfo(a).totalCost - getPricingInfo(b).totalCost)[0];
      const optCnt = mergedOptions(mostEquipped).length;
      if (optCnt > 0) {
        addPick('🎁 Mieux équipée', optCnt + ' option(s) détectée(s) ou validée(s)', mostEquipped);
      }

      grid.innerHTML = picks.map((p) => {
        const item = p.item;
        const si = effectiveScoreInfo(item);
        const pr = getPricingInfo(item);
        const delta = typeof medianPrice === 'number' ? pr.totalCost - medianPrice : null;
        const deltaLabel = delta === null ? '' : (delta > 0 ? '+' : '') + eur(delta) + ' vs médiane';
        return '<article class="comp-card">'
          + '<div class="comp-badge">' + esc(p.badge) + '</div>'
          + '<a class="comp-title" href="' + esc(item.url) + '" target="_blank" rel="noopener noreferrer">' + esc(item.title) + '</a>'
          + '<div class="comp-reason">' + esc(p.reason) + '</div>'
          + '<div class="comp-stats">'
          +   '<span><strong>' + esc(eur(pr.totalCost)) + '</strong>' + (pr.hasCustomPricing ? ' <small>(clé en main)</small>' : '') + (deltaLabel ? ' <small>' + esc(deltaLabel) + '</small>' : '') + '</span>'
          +   '<span>' + esc(effectiveMec(item)) + ' · ' + esc(km(item.mileage)) + ' · <strong>' + si.score.toFixed(1) + '/10' + (si.adjusted ? ' ✦' : '') + '</strong></span>'
          +   (effectiveLocation(item) ? '<small>📍 ' + esc(effectiveLocation(item)) + '</small>' : '')
          + '</div>'
          + (p.pros.length ? '<div class="comp-list pros">' + p.pros.map((x) => '<div>✅ ' + esc(x) + '</div>').join('') + '</div>' : '')
          + (p.checks.length ? '<div class="comp-list checks">' + p.checks.map((x) => '<div>🔎 ' + esc(x) + '</div>').join('') + '</div>' : '')
          + '<a class="comp-cta" href="' + esc(item.url) + '" target="_blank" rel="noopener noreferrer">Ouvrir sur ' + esc(item.source) + ' →</a>'
          + '</article>';
      }).join('');
    }

    function render() {
      syncPriceSliderBounds();
      renderUpdatesSpotlight();
      renderOptionsFilterBar();
      renderComparator();
      const q = document.getElementById('search').value.trim().toLowerCase();
      const sort = document.getElementById('sort').value;

      let cntApproved = 0, cntSaved = 0, cntHidden = 0, cntPending = 0, cntUnavailable = 0, cntRecent = 0, cntUpdates = 0;
      for (const item of DATA.eligible) {
        const s = getStatus(item.key);
        const av = effectiveAvailability(item);
        if (s === 'approved') cntApproved++;
        else if (s === 'saved') cntSaved++;
        else if (s === 'hidden') cntHidden++;
        else cntPending++;
        if (s !== 'hidden' && isUnavailableStatus(av.status)) cntUnavailable++;
        if (s !== 'hidden' && !isUnavailableStatus(av.status) && getRecencyInfo(item).isRecent) cntRecent++;
        if (s !== 'hidden' && (item.isNewImport || item.isPriceUpdated)) cntUpdates++;
      }
      document.getElementById('cntActive').textContent = String(DATA.eligible.length - cntHidden);
      document.getElementById('cntApproved').textContent = String(cntApproved);
      document.getElementById('cntSaved').textContent = String(cntSaved);
      document.getElementById('cntPending').textContent = String(cntPending);
      document.getElementById('cntUnavailable').textContent = String(cntUnavailable);
      document.getElementById('cntHidden').textContent = String(cntHidden);
      const cntRecentEl = document.getElementById('cntRecent');
      if (cntRecentEl) cntRecentEl.textContent = String(cntRecent);
      const cntUpdatesEl = document.getElementById('cntUpdates');
      if (cntUpdatesEl) cntUpdatesEl.textContent = String(cntUpdates);
      document.getElementById('triageUnavailableBtn').classList.toggle('warn-pill', cntUnavailable > 0);

      let list = DATA.eligible.filter((item) => {
        const st = getStatus(item.key);
        const av = effectiveAvailability(item);
        if (activeTriage === 'active' && st === 'hidden') return false;
        if (activeTriage === 'approved' && st !== 'approved') return false;
        if (activeTriage === 'saved' && st !== 'saved') return false;
        if (activeTriage === 'pending' && st !== '') return false;
        if (activeTriage === 'unavailable' && (st === 'hidden' || !isUnavailableStatus(av.status))) return false;
        if (activeTriage === 'hidden' && st !== 'hidden') return false;
        if (activeSource !== 'all' && item.source !== activeSource) return false;
        if (onlyUpdates && !(item.isNewImport || item.isPriceUpdated)) return false;
        if (onlyDrops && item.priceDrop >= 0) return false;
        if (onlyRecent && !getRecencyInfo(item).isRecent) return false;
        if (onlyWheels19 && effectiveWheels(item) !== '19_confirmed') return false;
        if (selectedOptions.size > 0) {
          for (const opt of selectedOptions) {
            if (!hasOption(item, opt)) return false;
          }
        }
        if (getPricingInfo(item).totalCost > maxPriceFilter) return false;
        if (!q) return true;
        const hay = (item.title + ' ' + item.engine + ' ' + item.source + ' ' + effectiveLocation(item) + ' ' + mergedOptions(item).join(' ')).toLowerCase();
        return hay.includes(q);
      });

      list.sort((a, b) => {
        const ua = isUnavailableStatus(effectiveAvailability(a).status) ? 1 : 0;
        const ub = isUnavailableStatus(effectiveAvailability(b).status) ? 1 : 0;
        if (activeTriage !== 'unavailable' && ua !== ub) return ua - ub;
        if (sort === 'updates_first') {
          const ca = (a.isNewImport || a.isPriceUpdated) ? 1 : 0;
          const cb = (b.isNewImport || b.isPriceUpdated) ? 1 : 0;
          if (ca !== cb) return cb - ca;
          const ta = a.isPriceUpdated && a.lastPriceChangeAt ? a.lastPriceChangeAt : a.firstSeenAt;
          const tb = b.isPriceUpdated && b.lastPriceChangeAt ? b.lastPriceChangeAt : b.firstSeenAt;
          return String(tb || '').localeCompare(String(ta || ''));
        }
        if (sort === 'price_asc') return getPricingInfo(a).totalCost - getPricingInfo(b).totalCost;
        if (sort === 'mileage_asc') return (a.mileage ?? 9e9) - (b.mileage ?? 9e9);
        if (sort === 'reg_desc') return String(effectiveMec(b)).localeCompare(String(effectiveMec(a)));
        if (sort === 'date_desc') return String(b.publishedAt).localeCompare(String(a.publishedAt));
        return effectiveScoreInfo(b).score - effectiveScoreInfo(a).score || getPricingInfo(a).totalCost - getPricingInfo(b).totalCost;
      });

      document.getElementById('countLine').textContent = list.length + ' annonce(s) affichée(s) sur ' + DATA.eligible.length
        + (selectedOptions.size > 0 ? ' · ' + selectedOptions.size + ' filtre(s) option actif(s)' : '');
      document.getElementById('grid').innerHTML = list.length
        ? list.map(renderCard).join('')
        : '<div class="empty">Aucune annonce ne correspond à ces filtres.</div>';

      if (DATA.watched.length > 0) {
        document.getElementById('watchedSection').style.display = 'block';
        document.getElementById('watchedGrid').innerHTML = DATA.watched.map(renderCard).join('');
      }

      const cmpBar = document.getElementById('compareBar');
      cmpBar.classList.toggle('show', compareKeys.length > 0);
      document.getElementById('compareCount').textContent = compareKeys.length + ' / 4 modèle(s) sélectionné(s)';
    }

    const dOptionsGrid = document.getElementById('dOptionsGrid');
    dOptionsGrid.innerHTML = MANUAL_OPTIONS_LIST.map((opt) =>
      '<label class="check-item"><input type="checkbox" value="' + esc(opt) + '" /> ' + esc(opt) + '</label>'
    ).join('');

    function updateBudgetPreview() {
      const key = document.getElementById('dKey').value;
      const item = allItemsByKey().get(key);
      const box = document.getElementById('dBudgetPreview');
      if (!item || !box) return;
      const checkedOptions = Array.from(dOptionsGrid.querySelectorAll('input[type="checkbox"]:checked')).map((cb) => cb.value);
      const draft = {
        ...getDetail(key),
        lci: document.getElementById('dLci').value,
        wheels: document.getElementById('dWheels').value,
        warranty: document.getElementById('dWarranty').value.trim(),
        histStatus: document.getElementById('dHistStatus').value,
        owners: document.getElementById('dOwners').value,
        negotiatedPrice: document.getElementById('dNegotiatedPrice').value,
        feeCarteGrise: document.getElementById('dFeeCarteGrise').value,
        feeDelivery: document.getElementById('dFeeDelivery').value,
        feeDealer: document.getElementById('dFeeDealer').value,
        feeOther: document.getElementById('dFeeOther').value,
        feeOtherLabel: document.getElementById('dFeeOtherLabel').value.trim(),
        personalRating: document.getElementById('dPersonalRating').value,
        options: checkedOptions
      };
      const listed = Number(item.price || 0);
      const neg = parseOptionalAmount(draft.negotiatedPrice);
      const base = neg !== null ? neg : listed;
      const totalFees = parseAmount(draft.feeCarteGrise) + parseAmount(draft.feeDelivery) + parseAmount(draft.feeDealer) + parseAmount(draft.feeOther);
      const total = base + totalFees;
      const netVsListed = total - listed;
      const si = computeScoreFromState(item, draft);
      const deltaScore = Math.round((si.score - si.baseScore) * 10) / 10;
      const scoreSub = si.hasPersonalRating
        ? 'IA ' + si.autoScore.toFixed(1) + ' · Perso ' + si.personalRating.toFixed(1) + ' · ' + si.appreciation.label
        : si.appreciation.label;
      box.innerHTML =
        '<div><div class="bp-label">Prix affiché</div><div class="bp-val">' + esc(eur(listed)) + '</div></div>'
        + '<div><div class="bp-label">Total des frais</div><div class="bp-val ' + (totalFees > 0 ? 'neg' : '') + '">' + (totalFees > 0 ? '+' : '') + esc(eur(totalFees)) + '</div></div>'
        + '<div><div class="bp-label">Coût total clé en main</div><div class="bp-val ' + (netVsListed < 0 ? 'pos' : (netVsListed > 0 ? 'neg' : '')) + '">' + esc(eur(total)) + '</div></div>'
        + '<div><div class="bp-label">' + (si.hasPersonalRating ? 'Note globale (50/50)' : 'Note IA &amp; avis') + '</div><div class="bp-val ' + (deltaScore > 0 ? 'pos' : (deltaScore < 0 ? 'neg' : '')) + '">'
        +   si.score.toFixed(1) + '/10' + (deltaScore !== 0 ? ' (' + (deltaScore > 0 ? '+' : '') + deltaScore.toFixed(1) + ')' : '')
        +   '<div style="font-size:0.74rem;font-weight:600;margin-top:2px;">' + esc(scoreSub) + '</div>'
        + '</div></div>';
    }

    function openDetailsModal(key) {
      const item = allItemsByKey().get(key);
      if (!item) return;
      const d = getDetail(key);
      document.getElementById('dKey').value = key;
      document.getElementById('detailsTitle').textContent = item.title;
      document.getElementById('detailsSub').textContent = eur(item.price) + ' · ' + km(item.mileage) + ' · ' + item.source;
      document.getElementById('dMec').value = d.mec || '';
      document.getElementById('dLci').value = d.lci || '';
      document.getElementById('dWheels').value = d.wheels || '';
      document.getElementById('dColor').value = d.color || '';
      document.getElementById('dWarranty').value = d.warranty || '';
      document.getElementById('dLocation').value = d.location || '';
      document.getElementById('dAvailability').value = d.availability || '';
      document.getElementById('dNegotiatedPrice').value = d.negotiatedPrice ?? '';
      document.getElementById('dFeeCarteGrise').value = d.feeCarteGrise ?? '';
      document.getElementById('dFeeDelivery').value = d.feeDelivery ?? '';
      document.getElementById('dFeeDealer').value = d.feeDealer ?? '';
      document.getElementById('dFeeOther').value = d.feeOther ?? '';
      document.getElementById('dFeeOtherLabel').value = d.feeOtherLabel || '';
      document.getElementById('dPersonalRating').value = d.personalRating ?? '';
      document.getElementById('dHistStatus').value = d.histStatus || '';
      document.getElementById('dOwners').value = d.owners || '';
      document.getElementById('dOrigin').value = d.origin || '';
      document.getElementById('dHistUrl').value = d.histUrl || '';
      document.getElementById('dRawPaste').value = d.rawPasted || '';
      attachedImages = [];
      renderAttachedImages();
      const afStatus = document.getElementById('dAutoFillStatus');
      afStatus.style.display = 'none';
      afStatus.textContent = '';
      document.getElementById('dNotes').value = d.notes || '';
      const activeOpts = new Set(Array.isArray(d.options) ? d.options : []);
      dOptionsGrid.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        cb.checked = activeOpts.has(cb.value);
      });
      syncOs85Availability();
      updateBudgetPreview();
      const aiOut = document.getElementById('dAiOutput');
      if (d.aiSummary) {
        aiOut.classList.remove('error');
        aiOut.style.display = 'block';
        aiOut.textContent = d.aiSummary;
      } else {
        aiOut.style.display = 'none';
        aiOut.textContent = '';
      }
      document.getElementById('detailsModal').classList.add('open');
    }

    function openCompareModal() {
      const map = allItemsByKey();
      const selected = compareKeys.map((k) => map.get(k)).filter(Boolean);
      if (selected.length === 0) return;

      const minPrice = Math.min(...selected.map((i) => getPricingInfo(i).totalCost));
      const kmVals = selected.map((i) => i.mileage).filter((v) => typeof v === 'number');
      const minKm = kmVals.length ? Math.min(...kmVals) : null;

      const histLabel = (d) => {
        if (d.histStatus === 'clean') return '✅ Clean (RAS)';
        if (d.histStatus === 'warn') return '⚠️ À éclaircir';
        if (d.histStatus === 'issue') return '❌ Problème / Accident';
        return 'Non vérifié';
      };

      const rows = [
        ['Disponibilité', (i) => {
          const av = effectiveAvailability(i);
          const cls = av.status === 'active' ? 'cmp-best' : '';
          const seen = av.lastSeenAt ? '<br><small style="color:var(--muted);">Vue : ' + esc(formatShortDateFr(av.lastSeenAt)) + '</small>' : '';
          return '<span class="' + cls + '">' + esc(availabilityLabel(av)) + '</span>' + seen;
        }],
        ['Prix affiché', (i) => esc(eur(i.price))],
        ['Prix négocié', (i) => {
          const pr = getPricingInfo(i);
          if (pr.negotiatedPrice === null) return '—';
          return '<span class="' + (pr.negoDelta <= 0 ? 'cmp-best' : '') + '">' + esc(eur(pr.negotiatedPrice)) + ' (' + (pr.negoDelta > 0 ? '+' : '') + esc(eur(pr.negoDelta)) + ')</span>';
        }],
        ['Frais additionnels', (i) => {
          const pr = getPricingInfo(i);
          return pr.fees.total > 0 ? '+' + esc(eur(pr.fees.total)) + '<br><small style="color:var(--muted);">' + esc(pr.fees.summary) + '</small>' : '—';
        }],
        ['Coût total clé en main', (i) => {
          const total = getPricingInfo(i).totalCost;
          return '<span class="' + (total === minPrice ? 'cmp-best' : '') + '">' + esc(eur(total)) + '</span>';
        }],
        ['Écart médiane', (i) => {
          const total = getPricingInfo(i).totalCost;
          return typeof DATA.medianPrice === 'number' ? esc((total - DATA.medianPrice > 0 ? '+' : '') + eur(total - DATA.medianPrice)) : 'N/C';
        }],
        ['1ère MEC', (i) => esc(effectiveMec(i))],
        ['Kilométrage', (i) => '<span class="' + (minKm !== null && i.mileage === minKm ? 'cmp-best' : '') + '">' + esc(km(i.mileage)) + '</span>'],
        ['Moteur / Source', (i) => esc(i.engine + ' · ' + i.source)],
        ['Lieu du vendeur', (i) => esc(effectiveLocation(i) || 'N/C')],
        ['LCI', (i) => effectiveLci(i) === 'lci_confirmed' ? '✅ LCI confirmé' : (effectiveLci(i) === 'pre_lci' ? '❌ Pré-LCI' : 'À vérifier')],
        ['Jantes', (i) => effectiveWheels(i) === '19_confirmed' ? '✅ 19" confirmées' : (effectiveWheels(i) === '18' || effectiveWheels(i) === '17' ? '❌ ' + esc(effectiveWheels(i)) + '"' : 'À vérifier')],
        ['Couleur', (i) => esc(getDetail(i.key).color || i.color || 'Noir')],
        ['Garantie', (i) => esc(getDetail(i.key).warranty || 'N/C')],
        ['Note auto / IA', (i) => effectiveScoreInfo(i).autoScore.toFixed(1) + '/10'],
        ['Ma note perso', (i) => { const si = effectiveScoreInfo(i); return si.hasPersonalRating ? si.personalRating.toFixed(1) + '/10' : '—'; }],
        ['Note globale &amp; avis', (i) => { const si = effectiveScoreInfo(i); return '<strong>' + si.score.toFixed(1) + '/10' + (si.adjusted ? ' ✦' : '') + '</strong><br><span class="appreciation-badge ' + si.appreciation.cls + '">' + esc(si.appreciation.label) + '</span>'; }],
        ['Rapport historique', (i) => {
          const d = getDetail(i.key);
          const extra = [d.owners ? 'Prop: ' + d.owners : '', d.origin ? 'Origine: ' + d.origin : ''].filter(Boolean).join(' · ');
          const link = d.histUrl ? '<br><a class="cmp-link" href="' + esc(d.histUrl) + '" target="_blank" rel="noopener noreferrer">Ouvrir rapport →</a>' : '';
          return histLabel(d) + (extra ? '<br><small>' + esc(extra) + '</small>' : '') + link;
        }]
      ];

      for (const opt of MANUAL_OPTIONS_LIST) {
        rows.push([opt, (i) => hasOption(i, opt) ? '✅ Oui' : '—']);
      }
      rows.push(['Notes perso', (i) => esc(getDetail(i.key).notes || '—')]);
      rows.push(['Annonce', (i) => '<a class="cmp-link" href="' + esc(i.url) + '" target="_blank" rel="noopener noreferrer">Voir l’annonce →</a>']);

      let html = '<table class="cmp-table"><thead><tr><th class="label-col">Critère</th>';
      for (const i of selected) html += '<th>' + esc(i.title) + '</th>';
      html += '</tr></thead><tbody>';
      for (const [label, fn] of rows) {
        html += '<tr><td class="label-col">' + esc(label) + '</td>';
        for (const i of selected) html += '<td>' + fn(i) + '</td>';
        html += '</tr>';
      }
      html += '</tbody></table>';
      document.getElementById('compareBody').innerHTML = html;
      document.getElementById('compareAiOutput').style.display = 'none';
      document.getElementById('compareAiOutput').textContent = '';
      document.getElementById('compareModal').classList.add('open');
    }

    document.querySelectorAll('.pill[data-triage]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.pill[data-triage]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        activeTriage = btn.dataset.triage;
        saveUiState();
        render();
      });
    });

    document.addEventListener('click', (e) => {
      const jumpCard = e.target.closest('.update-item[data-jump-key]');
      if (jumpCard) {
        const targetKey = jumpCard.dataset.jumpKey;
        const cardEl = document.querySelector('article.card[data-card-key="' + CSS.escape(targetKey) + '"]');
        if (cardEl) {
          cardEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
          cardEl.classList.remove('flash-focus');
          void cardEl.offsetWidth;
          cardEl.classList.add('flash-focus');
          setTimeout(() => cardEl.classList.remove('flash-focus'), 1600);
        }
        return;
      }
      const rmFilter = e.target.closest('.active-chip[data-rm-filter]');
      if (rmFilter) {
        const f = rmFilter.dataset.rmFilter;
        if (f === 'source') activeSource = 'all';
        else if (f === 'updates') onlyUpdates = false;
        else if (f === 'recent') onlyRecent = false;
        else if (f === 'drops') onlyDrops = false;
        else if (f === 'wheels19') onlyWheels19 = false;
        else if (f === 'price') {
          maxPriceFilter = maxSliderPrice;
          priceSliderEl.value = String(maxSliderPrice);
          priceLabelEl.textContent = eur(maxPriceFilter);
        }
        syncControlButtons();
        saveUiState();
        render();
        return;
      }
      const rmOpt = e.target.closest('.active-chip[data-rm-opt]');
      if (rmOpt) {
        selectedOptions.delete(rmOpt.dataset.rmOpt);
        saveUiState();
        render();
        return;
      }
      const btn = e.target.closest('.act-btn[data-key][data-action]');
      if (btn) {
        toggleStatus(btn.dataset.key, btn.dataset.action);
        return;
      }
      const editBtn = e.target.closest('.tool-btn[data-edit-key]');
      if (editBtn) {
        openDetailsModal(editBtn.dataset.editKey);
        return;
      }
      const cmpBtn = e.target.closest('.tool-btn[data-compare-key]');
      if (cmpBtn) {
        const k = cmpBtn.dataset.compareKey;
        if (compareKeys.includes(k)) {
          compareKeys = compareKeys.filter((x) => x !== k);
        } else if (compareKeys.length < 4) {
          compareKeys.push(k);
        } else {
          alert('Maximum 4 modèles simultanément dans le comparatif.');
        }
        saveUiState();
        render();
      }
    });

    function syncOs85Availability() {
      const isPreLci = document.getElementById('dLci').value === 'pre_lci';
      dOptionsGrid.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
        if (cb.value.includes('OS 8.5')) {
          cb.disabled = isPreLci;
          if (isPreLci) cb.checked = false;
          cb.parentElement.style.opacity = isPreLci ? '0.45' : '1';
          cb.parentElement.title = isPreLci ? 'Impossible sur une pré-LCI : OS 8 uniquement' : '';
        }
      });
    }
    document.getElementById('dLci').addEventListener('change', () => { syncOs85Availability(); updateBudgetPreview(); });
    ['dNegotiatedPrice', 'dFeeCarteGrise', 'dFeeDelivery', 'dFeeDealer', 'dFeeOther', 'dFeeOtherLabel', 'dPersonalRating', 'dWarranty'].forEach((id) => {
      document.getElementById(id).addEventListener('input', updateBudgetPreview);
    });
    ['dWheels', 'dHistStatus', 'dOwners'].forEach((id) => {
      document.getElementById(id).addEventListener('change', updateBudgetPreview);
    });
    dOptionsGrid.addEventListener('change', updateBudgetPreview);

    document.getElementById('closeDetails').addEventListener('click', () => document.getElementById('detailsModal').classList.remove('open'));
    document.getElementById('cancelDetails').addEventListener('click', () => document.getElementById('detailsModal').classList.remove('open'));
    document.getElementById('closeCompare').addEventListener('click', () => document.getElementById('compareModal').classList.remove('open'));
    document.getElementById('openCompare').addEventListener('click', openCompareModal);
    document.getElementById('clearCompare').addEventListener('click', () => { compareKeys = []; saveUiState(); render(); });
    document.getElementById('detailsModal').addEventListener('click', (e) => { if (e.target.id === 'detailsModal') e.currentTarget.classList.remove('open'); });
    document.getElementById('compareModal').addEventListener('click', (e) => { if (e.target.id === 'compareModal') e.currentTarget.classList.remove('open'); });

    document.getElementById('openAiConfig').addEventListener('click', () => {
      populateAiConfigModal(getAiConfig());
      document.getElementById('aiConfigModal').classList.add('open');
    });
    document.getElementById('aiProvider').addEventListener('change', (e) => {
      updateAiModalFields(e.target.value);
    });
    document.getElementById('closeAiConfig').addEventListener('click', () => document.getElementById('aiConfigModal').classList.remove('open'));
    document.getElementById('aiConfigModal').addEventListener('click', (e) => { if (e.target.id === 'aiConfigModal') e.currentTarget.classList.remove('open'); });
    document.getElementById('saveAiConfig').addEventListener('click', () => {
      const provider = document.getElementById('aiProvider').value;
      const baseUrl = document.getElementById('aiBaseUrl').value.trim();
      const customModel = document.getElementById('aiCustomModel').value.trim();
      const apiKey = document.getElementById('aiApiKey').value.trim();
      saveAiConfig({ provider, baseUrl, customModel, apiKey });
      document.getElementById('aiConfigModal').classList.remove('open');
    });
    document.getElementById('clearAiConfig').addEventListener('click', () => {
      saveAiConfig({});
      document.getElementById('aiApiKey').value = '';
      document.getElementById('aiConfigModal').classList.remove('open');
    });

    let attachedImages = [];
    function renderAttachedImages() {
      const box = document.getElementById('dImgThumbs');
      box.innerHTML = attachedImages.map((img, idx) =>
        '<div class="img-thumb"><img src="' + img.dataUrl + '" alt="capture" /><button type="button" class="img-remove" data-rm-img="' + idx + '">×</button></div>'
      ).join('');
    }
    function addImageFiles(files) {
      const list = Array.from(files || []).filter((f) => f.type && f.type.startsWith('image/'));
      for (const file of list) {
        if (attachedImages.length >= 4) break;
        const reader = new FileReader();
        reader.onload = () => {
          const img = new Image();
          img.onload = () => {
            const maxDim = 1400;
            let w = img.width, h = img.height;
            if (w > maxDim || h > maxDim) {
              if (w >= h) { h = Math.round((h * maxDim) / w); w = maxDim; }
              else { w = Math.round((w * maxDim) / h); h = maxDim; }
            }
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            canvas.getContext('2d').drawImage(img, 0, 0, w, h);
            const dataUrl = canvas.toDataURL('image/jpeg', 0.82);
            const base64 = dataUrl.split(',')[1] || '';
            if (attachedImages.length < 4) {
              attachedImages.push({ dataUrl, base64, mimeType: 'image/jpeg' });
              renderAttachedImages();
            }
          };
          img.src = String(reader.result || '');
        };
        reader.readAsDataURL(file);
      }
    }
    const dropzone = document.getElementById('dImgDropzone');
    const imgInput = document.getElementById('dImgInput');
    dropzone.addEventListener('click', () => imgInput.click());
    imgInput.addEventListener('change', (e) => { addImageFiles(e.target.files); e.target.value = ''; });
    dropzone.addEventListener('dragover', (e) => { e.preventDefault(); dropzone.classList.add('dragover'); });
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
    dropzone.addEventListener('drop', (e) => { e.preventDefault(); dropzone.classList.remove('dragover'); addImageFiles(e.dataTransfer?.files); });
    document.getElementById('dImgThumbs').addEventListener('click', (e) => {
      const btn = e.target.closest('.img-remove[data-rm-img]');
      if (!btn) return;
      attachedImages.splice(Number(btn.dataset.rmImg), 1);
      renderAttachedImages();
    });
    document.addEventListener('paste', (e) => {
      if (!document.getElementById('detailsModal').classList.contains('open')) return;
      const items = Array.from(e.clipboardData?.items || []);
      const imgFiles = items.filter((it) => it.type && it.type.startsWith('image/')).map((it) => it.getAsFile()).filter(Boolean);
      if (imgFiles.length > 0) addImageFiles(imgFiles);
    });

    document.getElementById('runAutoFillAi').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const statusEl = document.getElementById('dAutoFillStatus');
      const rawText = document.getElementById('dRawPaste').value.trim();
      if (!rawText && attachedImages.length === 0) {
        statusEl.style.display = 'block';
        statusEl.style.color = '#fcd34d';
        statusEl.textContent = 'Collez du texte ou ajoutez au moins une capture d’écran ci-dessus.';
        return;
      }
      btn.disabled = true;
      statusEl.style.display = 'block';
      statusEl.style.color = '#93c5fd';
      statusEl.textContent = 'Analyse IA' + (attachedImages.length ? ' (+ ' + attachedImages.length + ' image(s))' : '') + ' et pré-remplissage en cours...';
      try {
        const sys = 'Tu es un extracteur de données strict spécialisé BMW Série 4 Cabriolet G23 LCI. Règle clé : une pré-LCI peut avoir le Curved Display (OS 8) mais JAMAIS OS 8.5 (exclusif LCI mars 2024+). Analyse le texte et/ou les captures d’écran fournies (fiche technique, intérieur, jantes, décodage VIN, Histovec/CarVertical/Autoviza) et réponds EXCLUSIVEMENT avec un objet JSON valide (aucun texte autour) respectant ce schéma exact :'
          + '{"mec":"YYYY-MM ou null","lci":"lci_confirmed|pre_lci|null","wheels":"19_confirmed|18|17|null","color":"string ou null","warranty":"durée ou date fin garantie ou null","location":"ville (CP/dép.) ou null","histStatus":"clean|warn|issue|null","owners":"1|2|3+|null","origin":"FR|DE|BE|OTHER|null","histUrl":"URL ou null","options":["liste exacte parmi: ' + MANUAL_OPTIONS_LIST.join(', ') + '"],"notesSummary":"1 phrase utile max 160 car ou null"}';
        const userTxt = rawText ? rawText.slice(0, 12000) : 'Analyse uniquement les captures d’écran jointes.';
        const reply = await callUserAi(sys, userTxt, attachedImages);
        const cleaned = String(reply || '').trim().replace(/^\\x60{3}(?:json)?\\s*/i, '').replace(/\\s*\\x60{3}$/i, '').trim();
        const jsonMatch = cleaned.match(/\\{[\\s\\S]*\\}/);
        const parsed = JSON.parse(jsonMatch ? jsonMatch[0] : cleaned);

        let updatedCount = 0;
        if (parsed.mec && /^\\d{4}-\\d{2}$/.test(String(parsed.mec).trim())) {
          document.getElementById('dMec').value = String(parsed.mec).trim();
          updatedCount++;
        }
        if (['lci_confirmed', 'pre_lci'].includes(parsed.lci)) {
          document.getElementById('dLci').value = parsed.lci;
          updatedCount++;
        }
        if (['19_confirmed', '18', '17'].includes(parsed.wheels)) {
          document.getElementById('dWheels').value = parsed.wheels;
          updatedCount++;
        }
        if (parsed.color && String(parsed.color).trim()) {
          document.getElementById('dColor').value = String(parsed.color).trim();
          updatedCount++;
        }
        if (parsed.warranty && String(parsed.warranty).trim()) {
          document.getElementById('dWarranty').value = String(parsed.warranty).trim();
          updatedCount++;
        }
        if (parsed.location && String(parsed.location).trim()) {
          document.getElementById('dLocation').value = String(parsed.location).trim();
          updatedCount++;
        }
        if (['clean', 'warn', 'issue'].includes(parsed.histStatus)) {
          document.getElementById('dHistStatus').value = parsed.histStatus;
          updatedCount++;
        }
        if (['1', '2', '3+'].includes(String(parsed.owners))) {
          document.getElementById('dOwners').value = String(parsed.owners);
          updatedCount++;
        }
        if (['FR', 'DE', 'BE', 'OTHER'].includes(parsed.origin)) {
          document.getElementById('dOrigin').value = parsed.origin;
          updatedCount++;
        }
        if (parsed.histUrl && /^https?:\\/\\//i.test(String(parsed.histUrl).trim())) {
          document.getElementById('dHistUrl').value = String(parsed.histUrl).trim();
          updatedCount++;
        }
        if (Array.isArray(parsed.options) && parsed.options.length > 0) {
          const isPreLci = document.getElementById('dLci').value === 'pre_lci';
          const wanted = new Set(parsed.options.map((o) => String(o).toLowerCase().trim()));
          dOptionsGrid.querySelectorAll('input[type="checkbox"]').forEach((cb) => {
            if (isPreLci && cb.value.includes('OS 8.5')) return;
            if (wanted.has(cb.value.toLowerCase())) {
              if (!cb.checked) updatedCount++;
              cb.checked = true;
            }
          });
        }
        syncOs85Availability();
        if (parsed.notesSummary && String(parsed.notesSummary).trim()) {
          const noteEl = document.getElementById('dNotes');
          const addition = String(parsed.notesSummary).trim();
          if (!noteEl.value.includes(addition)) {
            noteEl.value = noteEl.value.trim() ? noteEl.value.trim() + '\\n' + addition : addition;
            updatedCount++;
          }
        }

        statusEl.style.color = '#6ee7b7';
        statusEl.textContent = '✅ ' + updatedCount + ' champ(s) / option(s) pré-remplis — vérifiez puis cliquez Enregistrer.';
      } catch (err) {
        if (err.message === 'NO_KEY') {
          statusEl.style.display = 'none';
        } else {
          statusEl.style.color = '#fca5a5';
          statusEl.textContent = 'Erreur auto-remplissage : ' + err.message;
        }
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('runListingAi').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const key = document.getElementById('dKey').value;
      const item = allItemsByKey().get(key);
      if (!item) return;
      const out = document.getElementById('dAiOutput');
      btn.disabled = true;
      out.classList.remove('error');
      out.style.display = 'block';
      out.textContent = 'Analyse IA en cours...';
      try {
        const d = getDetail(key);
        const pr = getPricingInfo(item);
        const si = effectiveScoreInfo(item);
        const prompt = JSON.stringify({
          titre: item.title,
          disponibilite: availabilityLabel(effectiveAvailability(item)),
          prixAfficheEur: item.price,
          prixNegocieEur: pr.negotiatedPrice,
          fraisAdditionnelsEur: pr.fees,
          coutTotalCleEnMainEur: pr.totalCost,
          noteAutoIA: si.autoScore,
          notePersonnelle: si.personalRating,
          noteGlobale: si.score,
          appreciation: si.appreciation.label,
          prixMedianMarcheEur: DATA.medianPrice,
          kilometrageKm: item.mileage,
          premiereMEC: effectiveMec(item),
          moteur: item.engine,
          source: item.source,
          couleur: d.color || item.color,
          garantie: d.warranty || 'N/C',
          statutLci: effectiveLci(item),
          statutJantes: effectiveWheels(item),
          optionsDetecteesOuValidees: mergedOptions(item),
          rapportHistorique: { statut: d.histStatus || 'non_verifie', proprietaires: d.owners || 'N/C', origine: d.origin || 'N/C' },
          notesUtilisateur: d.notes || '',
          texteLibreAjoute: document.getElementById('dRawPaste').value.trim().slice(0, 4000),
          descriptionComplete: item.description || ''
        }, null, 2);
        const sys = 'Tu es un expert acheteur BMW indépendant spécialisé Série 4 Cabriolet G23 LCI. Règle clé : le Curved Display existe sur les dernières pré-LCI (OS 8) ET sur les LCI (OS 8.5) ; une pré-LCI ne peut JAMAIS avoir OS 8.5. Analyse l\\'annonce complète et les éventuelles captures d\\'écran jointes (intérieur, jantes, rapport historique) de façon concise et pragmatique en français avec 4 sections courtes : 1) Verdict global (/10 et positionnement prix/km vs médiane), 2) Points forts réels, 3) Risques / points suspects ou manquants (pré-LCI, OS 8 vs OS 8.5, jantes, import, frais cachés, historique), 4) 3 questions précises à poser au vendeur.';
        const reply = await callUserAi(sys, prompt, attachedImages);
        out.textContent = reply;
        detailsMap[key] = { ...getDetail(key), aiSummary: reply };
        saveDetails();
        render();
      } catch (err) {
        if (err.message === 'NO_KEY') {
          out.style.display = 'none';
        } else {
          out.classList.add('error');
          out.textContent = 'Erreur IA : ' + err.message;
        }
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('runCompareAi').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const map = allItemsByKey();
      const selected = compareKeys.map((k) => map.get(k)).filter(Boolean);
      if (selected.length < 2) return;
      const out = document.getElementById('compareAiOutput');
      btn.disabled = true;
      out.classList.remove('error');
      out.style.display = 'block';
      out.textContent = 'Comparaison IA en cours...';
      try {
        const payloadCmp = selected.map((item, idx) => {
          const d = getDetail(item.key);
          const pr = getPricingInfo(item);
          const si = effectiveScoreInfo(item);
          return {
            numero: idx + 1,
            titre: item.title,
            disponibilite: availabilityLabel(effectiveAvailability(item)),
            prixAfficheEur: item.price,
            prixNegocieEur: pr.negotiatedPrice,
            fraisAdditionnelsEur: pr.fees.total,
            detailFrais: pr.fees.summary || null,
            coutTotalCleEnMainEur: pr.totalCost,
            kilometrageKm: item.mileage,
            premiereMEC: effectiveMec(item),
            moteur: item.engine,
            source: item.source,
            noteAutoIA: si.autoScore,
            notePersonnelle: si.personalRating,
            noteGlobale: si.score,
            appreciation: si.appreciation.label,
            lci: effectiveLci(item),
            jantes: effectiveWheels(item),
            garantie: d.warranty || 'N/C',
            options: mergedOptions(item),
            rapportHistorique: { statut: d.histStatus || 'non_verifie', proprietaires: d.owners || 'N/C', origine: d.origin || 'N/C' },
            notes: d.notes || '',
            description: (item.description || '').slice(0, 700)
          };
        });
        const sys = 'Tu es un expert acheteur BMW indépendant spécialisé Série 4 Cabriolet G23 LCI. Règle clé : le Curved Display existe sur pré-LCI (OS 8) et LCI (OS 8.5), mais OS 8.5 est exclusif aux LCI (mars 2024+). Compare ces modèles de façon claire, directe et utile en français : 1) Classement recommandé (#1, #2...) avec justification chiffrée (prix, km, année, options, historique), 2) Laquelle choisir selon la priorité (meilleur rapport qualité/prix vs la mieux équipée vs la plus récente), 3) Points de négociation ou pièges à vérifier avant l\\'achat.';
        const reply = await callUserAi(sys, JSON.stringify({ prixMedianMarcheEur: DATA.medianPrice, modeles: payloadCmp }, null, 2));
        out.textContent = reply;
      } catch (err) {
        if (err.message === 'NO_KEY') {
          out.style.display = 'none';
        } else {
          out.classList.add('error');
          out.textContent = 'Erreur IA : ' + err.message;
        }
      } finally {
        btn.disabled = false;
      }
    });

    document.getElementById('detailsForm').addEventListener('submit', (e) => {
      e.preventDefault();
      const key = document.getElementById('dKey').value;
      const checkedOptions = Array.from(dOptionsGrid.querySelectorAll('input[type="checkbox"]:checked')).map((cb) => cb.value);
      detailsMap[key] = {
        ...getDetail(key),
        mec: document.getElementById('dMec').value.trim(),
        lci: document.getElementById('dLci').value,
        wheels: document.getElementById('dWheels').value,
        color: document.getElementById('dColor').value.trim(),
        warranty: document.getElementById('dWarranty').value.trim(),
        location: document.getElementById('dLocation').value.trim(),
        availability: document.getElementById('dAvailability').value,
        negotiatedPrice: parseOptionalAmount(document.getElementById('dNegotiatedPrice').value),
        feeCarteGrise: parseAmount(document.getElementById('dFeeCarteGrise').value),
        feeDelivery: parseAmount(document.getElementById('dFeeDelivery').value),
        feeDealer: parseAmount(document.getElementById('dFeeDealer').value),
        feeOther: parseAmount(document.getElementById('dFeeOther').value),
        feeOtherLabel: document.getElementById('dFeeOtherLabel').value.trim(),
        personalRating: parseRating(document.getElementById('dPersonalRating').value),
        histStatus: document.getElementById('dHistStatus').value,
        owners: document.getElementById('dOwners').value,
        origin: document.getElementById('dOrigin').value,
        histUrl: document.getElementById('dHistUrl').value.trim(),
        rawPasted: document.getElementById('dRawPaste').value.trim(),
        notes: document.getElementById('dNotes').value.trim(),
        options: checkedOptions
      };
      saveDetails();
      document.getElementById('detailsModal').classList.remove('open');
      render();
    });

    document.getElementById('exportTriage').addEventListener('click', () => {
      const payloadExport = { version: 3, triage: triageMap, details: detailsMap, uiState: buildUiState() };
      const blob = new Blob([JSON.stringify(payloadExport, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'bmw-g23-selection.json';
      a.click();
      URL.revokeObjectURL(a.href);
    });
    document.getElementById('importTriage').addEventListener('click', () => {
      document.getElementById('importTriageFile').click();
    });
    document.getElementById('importTriageFile').addEventListener('change', (e) => {
      const file = e.target.files?.[0];
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        try {
          const parsed = JSON.parse(String(reader.result || '{}'));
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            if (parsed.triage && typeof parsed.triage === 'object') {
              triageMap = parsed.triage;
              detailsMap = parsed.details && typeof parsed.details === 'object' ? parsed.details : {};
              saveTriage();
              saveDetails();
              if (parsed.uiState && typeof parsed.uiState === 'object') {
                applyUiState(parsed.uiState);
                saveUiState(false);
              }
            } else {
              triageMap = parsed;
              saveTriage();
            }
            render();
          }
        } catch {}
      };
      reader.readAsText(file);
      e.target.value = '';
    });

    document.getElementById('search').addEventListener('input', () => { saveUiState(); render(); });
    document.getElementById('sort').addEventListener('change', () => { saveUiState(); render(); });
    document.querySelectorAll('.pill[data-source]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.pill[data-source]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        activeSource = btn.dataset.source;
        saveUiState();
        render();
      });
    });
    document.getElementById('updatesOnly').addEventListener('click', (e) => {
      onlyUpdates = !onlyUpdates;
      e.currentTarget.classList.toggle('active', onlyUpdates);
      saveUiState();
      render();
    });
    document.getElementById('kpiUpdatesBtn').addEventListener('click', () => {
      onlyUpdates = !onlyUpdates;
      syncControlButtons();
      saveUiState();
      render();
    });
    document.getElementById('dropOnly').addEventListener('click', (e) => {
      onlyDrops = !onlyDrops;
      e.currentTarget.classList.toggle('active', onlyDrops);
      saveUiState();
      render();
    });
    document.getElementById('recentOnly').addEventListener('click', (e) => {
      onlyRecent = !onlyRecent;
      e.currentTarget.classList.toggle('active', onlyRecent);
      saveUiState();
      render();
    });
    document.getElementById('wheels19Only').addEventListener('click', (e) => {
      onlyWheels19 = !onlyWheels19;
      e.currentTarget.classList.toggle('active', onlyWheels19);
      saveUiState();
      render();
    });
    document.getElementById('toggleFilterDrawer').addEventListener('click', () => {
      filterDrawerOpen = !filterDrawerOpen;
      syncControlButtons();
      saveUiState();
    });
    document.getElementById('resetAllFiltersBtn').addEventListener('click', () => {
      activeSource = 'all';
      onlyDrops = false;
      onlyRecent = false;
      onlyUpdates = false;
      onlyWheels19 = false;
      selectedOptions.clear();
      document.getElementById('search').value = '';
      maxPriceFilter = maxSliderPrice;
      priceSliderEl.value = String(maxSliderPrice);
      priceLabelEl.textContent = eur(maxPriceFilter);
      syncControlButtons();
      saveUiState();
      render();
    });
    document.getElementById('optionsFilterChips').addEventListener('click', (e) => {
      const chip = e.target.closest('.opt-chip[data-opt-filter]');
      if (!chip) return;
      const opt = chip.dataset.optFilter;
      if (selectedOptions.has(opt)) selectedOptions.delete(opt);
      else selectedOptions.add(opt);
      saveUiState();
      render();
    });
    document.getElementById('clearOptionsFilter').addEventListener('click', () => {
      selectedOptions.clear();
      saveUiState();
      render();
    });
    const compFollowBtn = document.getElementById('compFollowFilters');
    if (compFollowBtn) {
      compFollowBtn.addEventListener('click', () => {
        compFollowFilters = !compFollowFilters;
        saveUiState();
        render();
      });
    }
    const compToggleBtn = document.getElementById('toggleComparatorBtn');
    if (compToggleBtn) {
      compToggleBtn.addEventListener('click', () => {
        compCollapsed = !compCollapsed;
        syncControlButtons();
        saveUiState();
      });
    }

    const GIST_FILENAME = 'bmw-g23-selection.json';
    const getSyncConfig = () => {
      try {
        const raw = JSON.parse(localStorage.getItem(SYNC_CONFIG_STORAGE_KEY) || '{}') || {};
        return {
          repo: (raw.repo || 'webyo-dev/bmw-g23-watcher').trim(),
          workflow: (raw.workflow || 'watch.yml').trim(),
          branch: (raw.branch || 'main').trim(),
          token: (raw.token || '').trim(),
          gistId: (raw.gistId || '').trim(),
          autoLoad: raw.autoLoad !== false,
          autoSave: raw.autoSave !== false,
          lastCloudSyncAt: raw.lastCloudSyncAt || ''
        };
      } catch {
        return { repo: 'webyo-dev/bmw-g23-watcher', workflow: 'watch.yml', branch: 'main', token: '', gistId: '', autoLoad: true, autoSave: true, lastCloudSyncAt: '' };
      }
    };
    const showCloudHint = (text) => {
      const el = document.getElementById('cloudSaveHint');
      if (!el) return;
      el.textContent = text;
      el.classList.toggle('show', Boolean(text));
    };
    const saveSyncConfig = (cfg) => {
      try { localStorage.setItem(SYNC_CONFIG_STORAGE_KEY, JSON.stringify(cfg)); } catch {}
    };
    const setSyncStatus = (text, kind = '') => {
      const el = document.getElementById('syncStatus');
      if (!el) return;
      if (!text) {
        el.className = 'sync-status';
        el.textContent = '';
        return;
      }
      el.textContent = text;
      el.className = 'sync-status show' + (kind ? ' ' + kind : '');
    };
    const openSyncConfigModal = () => {
      const cfg = getSyncConfig();
      document.getElementById('syncRepo').value = cfg.repo;
      document.getElementById('syncWorkflow').value = cfg.workflow;
      document.getElementById('syncBranch').value = cfg.branch;
      document.getElementById('syncToken').value = cfg.token;
      document.getElementById('syncGistId').value = cfg.gistId;
      document.getElementById('syncAutoLoad').checked = cfg.autoLoad;
      document.getElementById('syncAutoSave').checked = cfg.autoSave;
      const meta = document.getElementById('syncGistMeta');
      if (meta) {
        meta.textContent = cfg.lastCloudSyncAt
          ? 'Dernière synchro cloud : ' + formatShortDateFr(cfg.lastCloudSyncAt)
          : '';
      }
      document.getElementById('syncActionsFallbackLink').href = 'https://github.com/' + cfg.repo + '/actions/workflows/' + cfg.workflow;
      document.getElementById('syncConfigModal').classList.add('open');
    };
    document.getElementById('openSyncConfig').addEventListener('click', openSyncConfigModal);
    document.getElementById('closeSyncConfig').addEventListener('click', () => document.getElementById('syncConfigModal').classList.remove('open'));
    document.getElementById('syncConfigModal').addEventListener('click', (e) => { if (e.target.id === 'syncConfigModal') e.currentTarget.classList.remove('open'); });
    document.getElementById('copyGistIdBtn').addEventListener('click', async () => {
      const val = document.getElementById('syncGistId').value.trim();
      if (!val) return;
      try {
        await navigator.clipboard.writeText(val);
        const btn = document.getElementById('copyGistIdBtn');
        btn.textContent = 'Copié !';
        setTimeout(() => { btn.textContent = 'Copier'; }, 1500);
      } catch {}
    });
    document.getElementById('saveSyncConfig').addEventListener('click', () => {
      const prev = getSyncConfig();
      saveSyncConfig({
        repo: document.getElementById('syncRepo').value.trim() || 'webyo-dev/bmw-g23-watcher',
        workflow: document.getElementById('syncWorkflow').value.trim() || 'watch.yml',
        branch: document.getElementById('syncBranch').value.trim() || 'main',
        token: document.getElementById('syncToken').value.trim(),
        gistId: document.getElementById('syncGistId').value.trim(),
        autoLoad: document.getElementById('syncAutoLoad').checked,
        autoSave: document.getElementById('syncAutoSave').checked,
        lastCloudSyncAt: prev.lastCloudSyncAt || ''
      });
      document.getElementById('syncConfigModal').classList.remove('open');
      setSyncStatus('✅ Synchro configurée', 'ok');
      setTimeout(() => setSyncStatus(''), 3000);
    });
    document.getElementById('clearSyncConfig').addEventListener('click', () => {
      const cfg = getSyncConfig();
      saveSyncConfig({ ...cfg, token: '' });
      document.getElementById('syncToken').value = '';
      document.getElementById('syncConfigModal').classList.remove('open');
      setSyncStatus('');
    });

    const saveToCloudGist = async (silent = false) => {
      const cfg = getSyncConfig();
      if (!cfg.token) {
        if (!silent) openSyncConfigModal();
        return;
      }
      const btn = document.getElementById('cloudSaveBtn');
      const headers = {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + cfg.token,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json'
      };
      const nowIso = new Date().toISOString();
      const content = JSON.stringify({ version: 3, updatedAt: nowIso, triage: triageMap, details: detailsMap, uiState: buildUiState() }, null, 2);
      if (!silent) {
        btn.disabled = true;
        setSyncStatus('☁️ Sauvegarde en cours…');
      } else {
        showCloudHint('☁️ Synchro…');
      }
      try {
        const isUpdate = Boolean(cfg.gistId);
        const url = isUpdate
          ? 'https://api.github.com/gists/' + encodeURIComponent(cfg.gistId)
          : 'https://api.github.com/gists';
        const body = isUpdate
          ? { files: { [GIST_FILENAME]: { content } } }
          : {
              description: 'BMW G23 Watcher — sauvegarde privée (tris, filtres, options, notes, prix négociés)',
              public: false,
              files: { [GIST_FILENAME]: { content } }
            };
        const res = await fetch(url, {
          method: isUpdate ? 'PATCH' : 'POST',
          headers,
          body: JSON.stringify(body)
        });
        if (!res.ok) {
          let msg = 'HTTP ' + res.status;
          try { const j = await res.json(); if (j?.message) msg += ' — ' + j.message; } catch {}
          throw new Error(msg);
        }
        const data = await res.json();
        const savedGistId = data.id || cfg.gistId;
        saveSyncConfig({ ...cfg, gistId: savedGistId, lastCloudSyncAt: nowIso });
        if (silent) {
          showCloudHint('☁️ Enregistré ' + formatShortDateFr(nowIso));
        } else if (!isUpdate) {
          setSyncStatus('☁️ Gist privé créé & sauvegardé !', 'ok');
          openSyncConfigModal();
        } else {
          setSyncStatus('☁️ Sauvegardé sur le Gist privé', 'ok');
          showCloudHint('☁️ Enregistré ' + formatShortDateFr(nowIso));
          setTimeout(() => setSyncStatus(''), 4000);
        }
      } catch (err) {
        if (!silent) setSyncStatus('❌ Gist : ' + err.message, 'err');
        else showCloudHint('⚠️ Échec auto-sauvegarde');
      } finally {
        if (!silent) btn.disabled = false;
      }
    };

    const loadFromCloudGist = async (silent = false) => {
      const cfg = getSyncConfig();
      if (!cfg.token || !cfg.gistId) {
        if (!silent) openSyncConfigModal();
        return;
      }
      const btn = document.getElementById('cloudLoadBtn');
      const headers = {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + cfg.token,
        'X-GitHub-Api-Version': '2022-11-28'
      };
      btn.disabled = true;
      if (!silent) setSyncStatus('☁️ Chargement…');
      try {
        const res = await fetch('https://api.github.com/gists/' + encodeURIComponent(cfg.gistId), { headers });
        if (!res.ok) {
          let msg = 'HTTP ' + res.status;
          try { const j = await res.json(); if (j?.message) msg += ' — ' + j.message; } catch {}
          throw new Error(msg);
        }
        const data = await res.json();
        const fileObj = data?.files?.[GIST_FILENAME];
        if (!fileObj) throw new Error('Fichier ' + GIST_FILENAME + ' introuvable dans ce Gist');
        let rawContent = fileObj.content;
        if (fileObj.truncated && fileObj.raw_url) {
          const r2 = await fetch(fileObj.raw_url, { headers });
          rawContent = await r2.text();
        }
        const parsed = JSON.parse(String(rawContent || '{}'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (parsed.triage && typeof parsed.triage === 'object') {
            triageMap = parsed.triage;
            detailsMap = parsed.details && typeof parsed.details === 'object' ? parsed.details : {};
          } else {
            triageMap = parsed;
          }
          try { localStorage.setItem(TRIAGE_STORAGE_KEY, JSON.stringify(triageMap)); } catch {}
          try { localStorage.setItem(DETAILS_STORAGE_KEY, JSON.stringify(detailsMap)); } catch {}
          if (parsed.uiState && typeof parsed.uiState === 'object') {
            applyUiState(parsed.uiState);
            saveUiState(false);
          }
          saveSyncConfig({ ...cfg, lastCloudSyncAt: parsed.updatedAt || new Date().toISOString() });
          render();
          const detailCount = Object.keys(detailsMap || {}).length;
          showCloudHint('☁️ Chargé ' + formatShortDateFr(parsed.updatedAt || new Date().toISOString()));
          setSyncStatus('☁️ Chargé (' + detailCount + ' fiche(s))', 'ok');
          setTimeout(() => setSyncStatus(''), 3500);
        }
      } catch (err) {
        if (!silent) setSyncStatus('❌ Gist : ' + err.message, 'err');
      } finally {
        btn.disabled = false;
      }
    };

    document.getElementById('cloudSaveBtn').addEventListener('click', () => saveToCloudGist(false));
    document.getElementById('cloudLoadBtn').addEventListener('click', () => loadFromCloudGist(false));

    let syncPolling = false;
    document.getElementById('runSyncBtn').addEventListener('click', async () => {
      if (syncPolling) return;
      const cfg = getSyncConfig();
      if (!cfg.token) {
        openSyncConfigModal();
        return;
      }
      const btn = document.getElementById('runSyncBtn');
      const headers = {
        Accept: 'application/vnd.github+json',
        Authorization: 'Bearer ' + cfg.token,
        'X-GitHub-Api-Version': '2022-11-28',
        'Content-Type': 'application/json'
      };
      const baseApi = 'https://api.github.com/repos/' + cfg.repo + '/actions/workflows/' + cfg.workflow;
      btn.disabled = true;
      syncPolling = true;
      setSyncStatus('⏳ Déclenchement…');
      const dispatchedAt = Date.now() - 5000;
      try {
        const res = await fetch(baseApi + '/dispatches', {
          method: 'POST',
          headers,
          body: JSON.stringify({ ref: cfg.branch })
        });
        if (!res.ok) {
          let msg = 'HTTP ' + res.status;
          try { const j = await res.json(); if (j?.message) msg += ' — ' + j.message; } catch {}
          throw new Error(msg);
        }

        const startedAt = Date.now();
        const maxWaitMs = 5 * 60 * 1000;
        let runUrl = '';
        while (Date.now() - startedAt < maxWaitMs) {
          await new Promise((r) => setTimeout(r, 8000));
          const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
          setSyncStatus('🔄 Synchro en cours (' + elapsedSec + 's)…');
          const runsRes = await fetch(baseApi + '/runs?per_page=5', { headers });
          if (!runsRes.ok) continue;
          const runsData = await runsRes.json();
          const matching = (runsData.workflow_runs || []).find((r) => Date.parse(r.created_at) >= dispatchedAt);
          if (!matching) continue;
          runUrl = matching.html_url || '';
          if (matching.status === 'completed') {
            if (matching.conclusion === 'success') {
              setSyncStatus('✅ Synchro terminée ! Rechargement…', 'ok');
              setTimeout(() => {
                const u = new URL(window.location.href);
                u.searchParams.set('sync', String(Date.now()));
                window.location.href = u.toString();
              }, 2500);
              return;
            }
            throw new Error('Workflow terminé : ' + (matching.conclusion || 'échec'));
          }
        }
        setSyncStatus('⏳ Toujours en cours' + (runUrl ? ' — voir GitHub Actions' : ''), 'ok');
      } catch (err) {
        setSyncStatus('❌ ' + err.message, 'err');
      } finally {
        btn.disabled = false;
        syncPolling = false;
      }
    });
    priceSliderEl.addEventListener('input', () => {
      maxPriceFilter = Number(priceSliderEl.value);
      priceLabelEl.textContent = eur(maxPriceFilter);
      saveUiState();
      render();
    });

    syncPriceSliderBounds();
    applyUiState(loadStoredUiState());
    render();
    {
      const bootCfg = getSyncConfig();
      if (bootCfg.lastCloudSyncAt) {
        showCloudHint('☁️ Sync ' + formatShortDateFr(bootCfg.lastCloudSyncAt));
      }
      if (bootCfg.token && bootCfg.gistId && bootCfg.autoLoad) {
        loadFromCloudGist(true);
      }
    }
  </script>
</body>
</html>
`;
}

/**
 * Exporte la base SQLite en `data/annonces.html` (dashboard interactif)
 * et `ANNONCES.md` (tableau lisible directement sur GitHub mobile & desktop).
 */
function main() {
  loadDotEnv();
  const searchConfig = loadSearchConfig();
  const maxAllowedExclusive =
    Number(searchConfig.budget.maxPriceExclusive || 50000) +
    Number(searchConfig.budget.priceToleranceEur || 0);

  const db = openDatabase();
  try {
    const repo = createListingsRepository(db);
    const allListings = repo.getAllListings();
    const baseline = repo.getMarketBaseline(maxAllowedExclusive);
    const generatedAt = new Date().toISOString();
    const nowMs = Date.parse(generatedAt) || Date.now();

    // Calcul des métadonnées de nouveauté et de mise à jour de prix à partir de SQLite + price_history
    const firstSeenValues = allListings
      .map((r) => parseDateMs(r.first_seen_at))
      .filter((v) => v !== null);
    const initialBackfillMs = firstSeenValues.length ? Math.min(...firstSeenValues) : 0;
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;

    for (const row of allListings) {
      const hist = repo.getPriceHistory(row.id) || [];
      const firstMs = parseDateMs(row.first_seen_at);
      const isNewImport =
        firstMs !== null &&
        firstMs > initialBackfillMs + 6 * 60 * 60 * 1000 &&
        nowMs - firstMs <= sevenDaysMs;

      const lastHist = hist.length > 0 ? hist[hist.length - 1] : null;
      const prevHist = hist.length > 1 ? hist[hist.length - 2] : null;
      const lastChangeMs = prevHist && lastHist ? parseDateMs(lastHist.recorded_at) : null;
      const isPriceUpdated =
        hist.length > 1 &&
        lastChangeMs !== null &&
        nowMs - lastChangeMs <= sevenDaysMs;

      row._changeMeta = {
        isNewImport,
        isPriceUpdated,
        priceHistoryCount: hist.length,
        lastPriceChangeAt: lastHist && hist.length > 1 ? lastHist.recorded_at : null,
        previousPrice: prevHist ? prevHist.price : null
      };
    }

    const latestSeenBySource = {};
    for (const row of allListings) {
      const ts = row.last_seen_at || '';
      if (!ts) continue;
      if (!latestSeenBySource[row.source] || ts > latestSeenBySource[row.source]) {
        latestSeenBySource[row.source] = ts;
      }
    }

    const eligibleListings = allListings
      .filter((row) => row.parsedOptions?.overBudgetWatch !== true && row.price < maxAllowedExclusive)
      .sort((a, b) => Number(b.score) - Number(a.score) || a.price - b.price);

    const watchedListings = allListings
      .filter((row) => row.parsedOptions?.overBudgetWatch === true || row.price >= maxAllowedExclusive)
      .sort((a, b) => a.price - b.price);

    const availableEligibleForComp = eligibleListings.filter(
      (row) => resolveListingAvailability(row, latestSeenBySource).availability === 'active'
    );
    const comparator = buildComparatorHighlights(
      availableEligibleForComp.length > 0 ? availableEligibleForComp : eligibleListings,
      baseline
    );

    const htmlContent = buildHtmlDashboard({
      eligibleListings,
      watchedListings,
      baseline,
      comparator,
      maxAllowedExclusive,
      generatedAt,
      latestSeenBySource
    });

    const htmlPath = path.resolve(process.cwd(), './data/annonces.html');
    fs.mkdirSync(path.dirname(htmlPath), { recursive: true });
    fs.writeFileSync(htmlPath, htmlContent, 'utf8');

    const docsHtmlPath = path.resolve(process.cwd(), './docs/index.html');
    fs.mkdirSync(path.dirname(docsHtmlPath), { recursive: true });
    fs.writeFileSync(docsHtmlPath, htmlContent, 'utf8');

    const mdPath = path.resolve(process.cwd(), './ANNONCES.md');
    fs.writeFileSync(
      mdPath,
      buildMarkdownReport({
        eligibleListings,
        watchedListings,
        baseline,
        comparator,
        maxAllowedExclusive,
        generatedAt,
        latestSeenBySource
      }),
      'utf8'
    );

    logger.info('Exports générés avec succès', {
      html: 'data/annonces.html',
      pages: 'docs/index.html',
      markdown: 'ANNONCES.md',
      eligible: eligibleListings.length,
      watched: watchedListings.length
    });
  } finally {
    db.close();
  }
}

main();
