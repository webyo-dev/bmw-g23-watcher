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
 * Construit le rapport Markdown `ANNONCES.md` lisible directement sur GitHub (desktop & mobile).
 *
 * @param {object} params - Données de marché et annonces.
 * @returns {string} Contenu Markdown complet.
 */
function buildMarkdownReport({
  eligibleListings,
  watchedListings,
  baseline,
  maxAllowedExclusive,
  generatedAt
}) {
  const updatedStr = new Date(generatedAt).toLocaleString('fr-FR', {
    timeZone: 'Europe/Paris'
  });

  const lines = [
    '# BMW Série 4 Cabriolet (G23) — Toutes les annonces',
    '',
    `> Mis à jour le **${updatedStr}** (heure de Paris) · Critères : G23 Cabriolet · \`>= 2023-10\` · Pack M Sport · Noir · \`< ${formatEur(maxAllowedExclusive)}\``,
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
    `| **Baisses détectées** | ${baseline.priceDropsCount} |`,
    '',
    '## Annonces éligibles (triées par score)',
    '',
    '| Score | Prix | Écart médiane | 1ère MEC | Km | Moteur | Source | Annonce |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |'
  ];

  for (const row of eligibleListings) {
    const drop = row.price < row.initial_price ? ` *(📉 ${formatEur(row.price - row.initial_price)})*` : '';
    const delta =
      typeof baseline.medianPrice === 'number'
        ? `${row.price - baseline.medianPrice > 0 ? '+' : ''}${formatEur(row.price - baseline.medianPrice)}`
        : 'N/C';
    lines.push(
      `| **${Number(row.score).toFixed(1)}/10** | **${formatEur(row.price)}**${drop} | ${delta} | ${escapeMd(row.first_registration)} | ${formatKm(row.mileage)} | ${escapeMd(row.engine || 'N/C')} | \`${escapeMd(row.source)}\` | [${escapeMd(row.title)}](${row.url}) |`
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
        `| ${Number(row.score).toFixed(1)}/10 | ${formatEur(row.price)} | ${escapeMd(row.first_registration)} | ${formatKm(row.mileage)} | ${escapeMd(row.engine || 'N/C')} | \`${escapeMd(row.source)}\` | [${escapeMd(row.title)}](${row.url}) |`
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
  maxAllowedExclusive,
  generatedAt
}) {
  const updatedStr = new Date(generatedAt).toLocaleString('fr-FR', {
    timeZone: 'Europe/Paris'
  });

  const payload = {
    medianPrice: baseline.medianPrice,
    maxAllowedExclusive,
    eligible: eligibleListings.map((row) => ({
      id: row.id,
      source: row.source,
      url: row.url,
      title: row.title,
      price: row.price,
      initialPrice: row.initial_price,
      priceDrop: row.price < row.initial_price ? row.price - row.initial_price : 0,
      mileage: row.mileage,
      firstRegistration: row.first_registration,
      engine: row.engine || 'N/C',
      color: row.color || 'Noir',
      score: Number(row.score || 0),
      options: row.parsedOptions?.desirableOptions || [],
      publishedAt: row.published_at || row.first_seen_at
    })),
    watched: watchedListings.map((row) => ({
      id: row.id,
      source: row.source,
      url: row.url,
      title: row.title,
      price: row.price,
      initialPrice: row.initial_price,
      priceDrop: row.price < row.initial_price ? row.price - row.initial_price : 0,
      mileage: row.mileage,
      firstRegistration: row.first_registration,
      engine: row.engine || 'N/C',
      color: row.color || 'Noir',
      score: Number(row.score || 0),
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
    section h2 { font-size: 1.15rem; margin: 28px 0 12px; }
    .empty { color: var(--muted); font-size: 0.92rem; padding: 18px; text-align: center; background: var(--surface); border-radius: 12px; }
    .count-line { color: var(--muted); font-size: 0.85rem; margin-bottom: 12px; }
  </style>
</head>
<body>
  <div class="container">
    <header>
      <div>
        <h1>BMW Série 4 Cabriolet (G23) — Veille</h1>
        <div class="subtitle">G23 Cabriolet · &ge; 2023-10 · Pack M Sport · Noir · &lt; ${escapeHtml(formatEur(maxAllowedExclusive))}</div>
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

    let activeSource = 'all';
    let onlyDrops = false;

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
      const opts = (item.options || []).slice(0, 5)
        .map((o) => '<span class="opt">' + esc(o) + '</span>')
        .join('');

      return '<article class="card">'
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
        + '<a class="cta" href="' + esc(item.url) + '" target="_blank" rel="noopener noreferrer">Voir l’annonce →</a>'
        + '</article>';
    }

    function render() {
      const q = document.getElementById('search').value.trim().toLowerCase();
      const sort = document.getElementById('sort').value;

      let list = DATA.eligible.filter((item) => {
        if (activeSource !== 'all' && item.source !== activeSource) return false;
        if (onlyDrops && item.priceDrop >= 0) return false;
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

    const htmlContent = buildHtmlDashboard({
      eligibleListings,
      watchedListings,
      baseline,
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
