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
  generatedAt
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
    '| Score | Prix | Écart médiane | 1ère MEC | Km | Moteur | Source | Annonce |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |'
  );

  for (const row of eligibleListings) {
    const drop = row.price < row.initial_price ? ` *(📉 ${formatEur(row.price - row.initial_price)})*` : '';
    const delta =
      typeof baseline.medianPrice === 'number'
        ? `${row.price - baseline.medianPrice > 0 ? '+' : ''}${formatEur(row.price - baseline.medianPrice)}`
        : 'N/C';
    lines.push(
      `| **${Number(row.score).toFixed(1)}/10** | **${formatEur(row.price)}**${drop} | ${delta} | ${escapeMd(formatRegistration(row))} | ${formatKm(row.mileage)} | ${escapeMd(row.engine || 'N/C')} | \`${escapeMd(row.source)}\` | [${escapeMd(row.title)}](${row.url}) |`
    );
  }

  if (watchedListings.length > 0) {
    lines.push(
      '',
      `## Sous surveillance (≥ ${formatEur(maxAllowedExclusive)})`,
      '',
      '| Score | Prix | 1ère MEC | Km | Moteur | Source | Annonce |',
      '| --- | --- | --- | --- | --- | --- | --- |'
    );
    for (const row of watchedListings) {
      lines.push(
        `| ${Number(row.score).toFixed(1)}/10 | ${formatEur(row.price)} | ${escapeMd(formatRegistration(row))} | ${formatKm(row.mileage)} | ${escapeMd(row.engine || 'N/C')} | \`${escapeMd(row.source)}\` | [${escapeMd(row.title)}](${row.url}) |`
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
  generatedAt
}) {
  const updatedStr = new Date(generatedAt).toLocaleString('fr-FR', {
    timeZone: 'Europe/Paris'
  });

  const comparatorHtml =
    comparator.length > 0
      ? `
    <section class="comparator">
      <div class="comp-header">
        <h2>Comparatif automatique — Meilleures affaires</h2>
        <span class="comp-sub">Calculé gratuitement à chaque mise à jour (score, prix/km, récence, options)</span>
      </div>
      <div class="comp-grid">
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

  const payload = {
    medianPrice: baseline.medianPrice,
    maxAllowedExclusive,
    eligible: eligibleListings.map((row) => ({
      key: `${row.source}:${row.external_id}`,
      id: row.id,
      source: row.source,
      url: row.url,
      title: row.title,
      price: row.price,
      initialPrice: row.initial_price,
      priceDrop: row.price < row.initial_price ? row.price - row.initial_price : 0,
      mileage: row.mileage,
      firstRegistration: formatRegistration(row),
      engine: row.engine || 'N/C',
      color: row.color || 'Noir',
      score: Number(row.score || 0),
      wheelStatus: row.parsedOptions?.wheelStatus || 'unknown',
      lciStatus: row.parsedOptions?.lciStatus || 'unknown',
      options: row.parsedOptions?.desirableOptions || [],
      publishedAt: row.published_at || row.first_seen_at
    })),
    watched: watchedListings.map((row) => ({
      key: `${row.source}:${row.external_id}`,
      id: row.id,
      source: row.source,
      url: row.url,
      title: row.title,
      price: row.price,
      initialPrice: row.initial_price,
      priceDrop: row.price < row.initial_price ? row.price - row.initial_price : 0,
      mileage: row.mileage,
      firstRegistration: formatRegistration(row),
      engine: row.engine || 'N/C',
      color: row.color || 'Noir',
      score: Number(row.score || 0),
      wheelStatus: row.parsedOptions?.wheelStatus || 'unknown',
      lciStatus: row.parsedOptions?.lciStatus || 'unknown',
      options: row.parsedOptions?.desirableOptions || [],
      publishedAt: row.published_at || row.first_seen_at
    }))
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
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>BMW Série 4 Cabriolet (G23) — Veille</h1>
        <div class="subtitle">G23 Cabriolet LCI · &ge; 2024-03 · Pack M Sport · Noir · &lt; ${escapeHtml(formatEur(maxAllowedExclusive))}</div>
      </div>
      <div class="badge-updated">Mis à jour : ${escapeHtml(updatedStr)} (Paris)</div>
    </header>

    <div class="kpis">
      <div class="kpi"><div class="kpi-label">Annonces éligibles</div><div class="kpi-value">${baseline.count}</div></div>
      <div class="kpi"><div class="kpi-label">Prix médian</div><div class="kpi-value">${escapeHtml(formatEur(baseline.medianPrice))}</div></div>
      <div class="kpi"><div class="kpi-label">Prix min</div><div class="kpi-value">${escapeHtml(formatEur(baseline.minPrice))}</div></div>
      <div class="kpi"><div class="kpi-label">Km moyen</div><div class="kpi-value">${escapeHtml(formatKm(baseline.avgMileage))}</div></div>
      <div class="kpi"><div class="kpi-label">Score moyen</div><div class="kpi-value">${baseline.avgScore}/10</div></div>
      <div class="kpi"><div class="kpi-label">Baisses détectées</div><div class="kpi-value">${baseline.priceDropsCount}</div></div>
    </div>

    ${comparatorHtml}

    <div class="triage-bar">
      <button class="pill active" data-triage="active">Actives (<span id="cntActive">0</span>)</button>
      <button class="pill" data-triage="approved">⭐ Validées (<span id="cntApproved">0</span>)</button>
      <button class="pill" data-triage="saved">⏸️ De côté (<span id="cntSaved">0</span>)</button>
      <button class="pill" data-triage="pending">À trier (<span id="cntPending">0</span>)</button>
      <button class="pill" data-triage="hidden">🗑️ Masquées (<span id="cntHidden">0</span>)</button>
      <span class="triage-spacer"></span>
      <button class="triage-io" id="exportTriage" title="Exporter mes choix en JSON">⬇ Export</button>
      <button class="triage-io" id="importTriage" title="Importer un fichier de choix JSON">⬆ Import</button>
      <input type="file" id="importTriageFile" accept="application/json" style="display:none;" />
    </div>

    <div class="controls">
      <input type="search" id="search" placeholder="Rechercher (titre, motorisation, option, ville...)" />
      <select id="sort">
        <option value="score_desc">Tri : Score décroissant</option>
        <option value="price_asc">Tri : Prix croissant</option>
        <option value="mileage_asc">Tri : Kilométrage croissant</option>
        <option value="reg_desc">Tri : 1ère MEC récente</option>
        <option value="date_desc">Tri : Plus récentes</option>
      </select>
      <button class="pill active" data-source="all">Toutes</button>
      ${sources.map((src) => `<button class="pill" data-source="${escapeHtml(src)}">${escapeHtml(src)}</button>`).join('')}
      <button class="pill" id="dropOnly">📉 Baisses</button>
      <button class="pill" id="wheels19Only">🛞 19" confirmées</button>
      <div class="price-slider">
        <span>Prix max :</span>
        <input type="range" id="priceMax" step="500" />
        <strong id="priceMaxLabel"></strong>
      </div>
    </div>

    <div class="count-line" id="countLine"></div>
    <div class="grid" id="grid"></div>

    <section id="watchedSection" style="display:none;">
      <h2>Sous surveillance (&ge; ${escapeHtml(formatEur(maxAllowedExclusive))})</h2>
      <div class="grid" id="watchedGrid"></div>
    </section>
  </div>

  <script>
    const DATA = ${safeJsonForScript(payload)};
    const eur = (n) => typeof n === 'number' ? Math.round(n).toLocaleString('fr-FR') + ' €' : 'N/C';
    const km = (n) => typeof n === 'number' ? Math.round(n).toLocaleString('fr-FR') + ' km' : 'N/C';
    const esc = (s) => String(s ?? '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');

    const TRIAGE_STORAGE_KEY = 'bmw_g23_triage_v1';
    let triageMap = {};
    try {
      triageMap = JSON.parse(localStorage.getItem(TRIAGE_STORAGE_KEY) || '{}') || {};
    } catch {
      triageMap = {};
    }
    const saveTriage = () => {
      try { localStorage.setItem(TRIAGE_STORAGE_KEY, JSON.stringify(triageMap)); } catch {}
    };
    const getStatus = (key) => triageMap[key] || '';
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
    let onlyWheels19 = false;

    const priceSliderEl = document.getElementById('priceMax');
    const priceLabelEl = document.getElementById('priceMaxLabel');
    const minSliderPrice = DATA.eligible.length
      ? Math.floor(Math.min(...DATA.eligible.map((i) => i.price)) / 500) * 500
      : 35000;
    const maxSliderPrice = Math.ceil((DATA.maxAllowedExclusive || 48000) / 500) * 500;
    priceSliderEl.min = String(minSliderPrice);
    priceSliderEl.max = String(maxSliderPrice);
    priceSliderEl.value = String(maxSliderPrice);
    let maxPriceFilter = maxSliderPrice;
    priceLabelEl.textContent = eur(maxPriceFilter);

    function renderCard(item) {
      const scoreClass = item.score >= 8 ? 'score' : 'score mid';
      const delta = typeof DATA.medianPrice === 'number'
        ? item.price - DATA.medianPrice
        : null;
      const deltaTxt = delta === null
        ? ''
        : (delta > 0 ? '+' : '') + eur(delta) + ' vs médiane';
      const dropBadge = item.priceDrop < 0
        ? '<span class="drop">📉 ' + esc(eur(item.priceDrop)) + '</span>'
        : '';
      const lciBadge = item.lciStatus === 'lci_confirmed'
        ? '<span class="opt" style="background:rgba(59,130,246,0.18);border-color:rgba(59,130,246,0.42);color:#93c5fd;">✨ LCI</span>'
        : '';
      const wheelBadge = item.wheelStatus === '19_confirmed'
        ? '<span class="opt" style="background:rgba(16,185,129,0.16);border-color:rgba(16,185,129,0.38);color:#6ee7b7;">🛞 Jantes 19"</span>'
        : '<span class="opt" style="background:rgba(245,158,11,0.14);border-color:rgba(245,158,11,0.34);color:#fcd34d;">🛞 Jantes à vérifier</span>';
      const opts = [lciBadge, wheelBadge].filter(Boolean).concat((item.options || []).filter((o) => !o.toLowerCase().includes('jantes 19')).slice(0, 4)
        .map((o) => '<span class="opt">' + esc(o) + '</span>'))
        .join('');

      const st = getStatus(item.key);
      const stClass = st ? ' status-' + st : '';
      const keyAttr = esc(item.key);

      return '<article class="card' + stClass + '">'
        + '<div class="card-top">'
        +   '<span class="source-tag">' + esc(item.source) + '</span>'
        +   '<span class="' + scoreClass + '">' + item.score.toFixed(1) + '/10</span>'
        + '</div>'
        + '<a class="card-title" href="' + esc(item.url) + '" target="_blank" rel="noopener noreferrer">' + esc(item.title) + '</a>'
        + '<div class="price-row">'
        +   '<span class="price">' + esc(eur(item.price)) + '</span>'
        +   dropBadge
        +   (deltaTxt ? '<span class="delta">' + esc(deltaTxt) + '</span>' : '')
        + '</div>'
        + '<div class="meta">'
        +   '<div>1ère MEC<strong>' + esc(item.firstRegistration) + '</strong></div>'
        +   '<div>Kilométrage<strong>' + esc(km(item.mileage)) + '</strong></div>'
        +   '<div>Moteur<strong>' + esc(item.engine) + '</strong></div>'
        + '</div>'
        + (opts ? '<div class="options">' + opts + '</div>' : '')
        + '<div class="card-actions">'
        +   '<button type="button" class="act-btn' + (st === 'approved' ? ' active-approved' : '') + '" data-key="' + keyAttr + '" data-action="approved">⭐ Valider</button>'
        +   '<button type="button" class="act-btn' + (st === 'saved' ? ' active-saved' : '') + '" data-key="' + keyAttr + '" data-action="saved">⏸️ De côté</button>'
        +   '<button type="button" class="act-btn' + (st === 'hidden' ? ' active-hidden' : '') + '" data-key="' + keyAttr + '" data-action="hidden">' + (st === 'hidden' ? '↩ Restaurer' : '🗑️ Masquer') + '</button>'
        + '</div>'
        + '<a class="cta" href="' + esc(item.url) + '" target="_blank" rel="noopener noreferrer">Voir l’annonce →</a>'
        + '</article>';
    }

    function render() {
      const q = document.getElementById('search').value.trim().toLowerCase();
      const sort = document.getElementById('sort').value;

      let cntApproved = 0, cntSaved = 0, cntHidden = 0, cntPending = 0;
      for (const item of DATA.eligible) {
        const s = getStatus(item.key);
        if (s === 'approved') cntApproved++;
        else if (s === 'saved') cntSaved++;
        else if (s === 'hidden') cntHidden++;
        else cntPending++;
      }
      document.getElementById('cntActive').textContent = String(DATA.eligible.length - cntHidden);
      document.getElementById('cntApproved').textContent = String(cntApproved);
      document.getElementById('cntSaved').textContent = String(cntSaved);
      document.getElementById('cntPending').textContent = String(cntPending);
      document.getElementById('cntHidden').textContent = String(cntHidden);

      let list = DATA.eligible.filter((item) => {
        const st = getStatus(item.key);
        if (activeTriage === 'active' && st === 'hidden') return false;
        if (activeTriage === 'approved' && st !== 'approved') return false;
        if (activeTriage === 'saved' && st !== 'saved') return false;
        if (activeTriage === 'pending' && st !== '') return false;
        if (activeTriage === 'hidden' && st !== 'hidden') return false;
        if (activeSource !== 'all' && item.source !== activeSource) return false;
        if (onlyDrops && item.priceDrop >= 0) return false;
        if (onlyWheels19 && item.wheelStatus !== '19_confirmed') return false;
        if (item.price > maxPriceFilter) return false;
        if (!q) return true;
        const hay = (item.title + ' ' + item.engine + ' ' + item.source + ' ' + (item.options || []).join(' ')).toLowerCase();
        return hay.includes(q);
      });

      list.sort((a, b) => {
        if (sort === 'price_asc') return a.price - b.price;
        if (sort === 'mileage_asc') return (a.mileage ?? 9e9) - (b.mileage ?? 9e9);
        if (sort === 'reg_desc') return String(b.firstRegistration).localeCompare(String(a.firstRegistration));
        if (sort === 'date_desc') return String(b.publishedAt).localeCompare(String(a.publishedAt));
        return b.score - a.score || a.price - b.price;
      });

      document.getElementById('countLine').textContent = list.length + ' annonce(s) affichée(s) sur ' + DATA.eligible.length;
      document.getElementById('grid').innerHTML = list.length
        ? list.map(renderCard).join('')
        : '<div class="empty">Aucune annonce ne correspond à ces filtres.</div>';

      if (DATA.watched.length > 0) {
        document.getElementById('watchedSection').style.display = 'block';
        document.getElementById('watchedGrid').innerHTML = DATA.watched.map(renderCard).join('');
      }
    }

    document.querySelectorAll('.pill[data-triage]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.pill[data-triage]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        activeTriage = btn.dataset.triage;
        render();
      });
    });

    document.addEventListener('click', (e) => {
      const btn = e.target.closest('.act-btn[data-key][data-action]');
      if (!btn) return;
      toggleStatus(btn.dataset.key, btn.dataset.action);
    });

    document.getElementById('exportTriage').addEventListener('click', () => {
      const blob = new Blob([JSON.stringify(triageMap, null, 2)], { type: 'application/json' });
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
            triageMap = parsed;
            saveTriage();
            render();
          }
        } catch {}
      };
      reader.readAsText(file);
      e.target.value = '';
    });

    document.getElementById('search').addEventListener('input', render);
    document.getElementById('sort').addEventListener('change', render);
    document.querySelectorAll('.pill[data-source]').forEach((btn) => {
      btn.addEventListener('click', () => {
        document.querySelectorAll('.pill[data-source]').forEach((b) => b.classList.remove('active'));
        btn.classList.add('active');
        activeSource = btn.dataset.source;
        render();
      });
    });
    document.getElementById('dropOnly').addEventListener('click', (e) => {
      onlyDrops = !onlyDrops;
      e.currentTarget.classList.toggle('active', onlyDrops);
      render();
    });
    document.getElementById('wheels19Only').addEventListener('click', (e) => {
      onlyWheels19 = !onlyWheels19;
      e.currentTarget.classList.toggle('active', onlyWheels19);
      render();
    });
    priceSliderEl.addEventListener('input', () => {
      maxPriceFilter = Number(priceSliderEl.value);
      priceLabelEl.textContent = eur(maxPriceFilter);
      render();
    });

    render();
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

    const eligibleListings = allListings
      .filter((row) => row.parsedOptions?.overBudgetWatch !== true && row.price < maxAllowedExclusive)
      .sort((a, b) => Number(b.score) - Number(a.score) || a.price - b.price);

    const watchedListings = allListings
      .filter((row) => row.parsedOptions?.overBudgetWatch === true || row.price >= maxAllowedExclusive)
      .sort((a, b) => a.price - b.price);

    const generatedAt = new Date().toISOString();
    const comparator = buildComparatorHighlights(eligibleListings, baseline);

    const htmlContent = buildHtmlDashboard({
      eligibleListings,
      watchedListings,
      baseline,
      comparator,
      maxAllowedExclusive,
      generatedAt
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
        generatedAt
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
