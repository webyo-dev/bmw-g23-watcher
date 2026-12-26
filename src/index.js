import { loadDotEnv, loadSearchConfig } from './utils/config-loader.js';
import { logger } from './utils/logger.js';
import { openDatabase } from './db/database.js';
import { createListingsRepository } from './db/listings-repo.js';
import { resolveProviders } from './providers/index.js';
import { runIngestionCycle } from './watcher-service.js';
import { formatEur, formatKm } from './notifiers/formatter.js';

/**
 * Parse les arguments CLI (`--backfill`, `--watch`, `--stats`, `--months=6`, `--providers=...`).
 *
 * @param {Array<string>} argv - Arguments `process.argv.slice(2)`.
 * @returns {{ mode: string, months: number, providers?: string }}
 */
function parseCliArgs(argv) {
  let mode = 'watch';
  let months = 6;
  let providers;

  for (const arg of argv) {
    if (arg === '--backfill') {
      mode = 'backfill';
    } else if (arg === '--watch') {
      mode = 'watch';
    } else if (arg === '--stats') {
      mode = 'stats';
    } else if (arg.startsWith('--months=')) {
      const parsed = Number(arg.split('=')[1]);
      if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 24) {
        months = Math.round(parsed);
      }
    } else if (arg.startsWith('--providers=')) {
      providers = arg.split('=')[1];
    }
  }

  return { mode, months, providers };
}

/**
 * Affiche proprement la baseline de marché et le top 5 des opportunités BMW G23.
 *
 * @param {object} baseline - Statistiques issues de `repo.getMarketBaseline()`.
 * @param {number} maxAllowedExclusive - Plafond strict configuré.
 */
function printMarketStats(baseline, maxAllowedExclusive) {
  console.log('\n================================================================');
  console.log('  BMW Série 4 Cabriolet (G23) — Baseline de marché SQLite');
  console.log('================================================================');
  console.log(`  Critères stricts    : G23 Cabriolet | >= 2023-10 | M Sport | Noir | < ${formatEur(maxAllowedExclusive)}`);
  console.log(`  Annonces éligibles  : ${baseline.count}`);
  console.log(`  Sous surveillance   : ${baseline.overBudgetWatchCount} (éligibles >= ${formatEur(maxAllowedExclusive)})`);
  console.log(`  Baisses enregistrées: ${baseline.priceDropsCount}`);
  console.log(`  Prix médian         : ${formatEur(baseline.medianPrice)}`);
  console.log(`  Prix moyen          : ${formatEur(baseline.avgPrice)}`);
  console.log(`  Fourchette          : ${formatEur(baseline.minPrice)} — ${formatEur(baseline.maxPrice)}`);
  console.log(`  Kilométrage moyen   : ${formatKm(baseline.avgMileage)}`);
  console.log(`  Score moyen         : ${baseline.avgScore !== null ? `${baseline.avgScore}/10` : 'N/C'}`);

  const engines = Object.entries(baseline.byEngine || {});
  if (engines.length > 0) {
    console.log('\n  Répartition par motorisation :');
    for (const [engine, count] of engines) {
      console.log(`    - ${engine} : ${count} annonce(s)`);
    }
  }

  if (baseline.topDeals && baseline.topDeals.length > 0) {
    console.log('\n  Top 5 opportunités actuelles :');
    for (const deal of baseline.topDeals) {
      const dropInfo =
        deal.price < deal.initialPrice
          ? ` (baisse de -${formatEur(deal.initialPrice - deal.price)})`
          : '';
      console.log(
        `    [${deal.score.toFixed(1)}/10] ${formatEur(deal.price)}${dropInfo} | ${deal.firstRegistration} | ${formatKm(deal.mileage)} | ${deal.engine || 'N/C'} | ${deal.title}`
      );
      console.log(`           -> ${deal.url}`);
    }
  }
  console.log('================================================================\n');
}

/**
 * Point d'entrée principal de l'application CLI.
 */
async function main() {
  loadDotEnv();
  const args = parseCliArgs(process.argv.slice(2));
  const searchConfig = loadSearchConfig();

  const maxAllowedExclusive =
    Number(searchConfig.budget?.maxPriceExclusive || 50000) +
    Number(searchConfig.budget?.priceToleranceEur || 0);

  const db = openDatabase();
  const repo = createListingsRepository(db);

  try {
    if (args.mode === 'stats') {
      const baseline = repo.getMarketBaseline(maxAllowedExclusive);
      printMarketStats(baseline, maxAllowedExclusive);
      return;
    }

    const providers = resolveProviders(args.providers);
    const report = await runIngestionCycle({
      mode: args.mode,
      months: args.months,
      providers,
      repo,
      searchConfig
    });

    logger.info(`Cycle "${args.mode}" terminé`, {
      seen: report.seen,
      inserted: report.inserted,
      watchedOverBudget: report.watchedOverBudget,
      rejectedDeterministic: report.rejectedDeterministic,
      rejectedLlm: report.rejectedLlm,
      updatedMinor: report.updatedMinor,
      unchanged: report.unchanged,
      alertsSent: report.alertsSent,
      providerErrors: report.providerErrors.length
    });

    printMarketStats(report.baseline, maxAllowedExclusive);

    if (report.providerErrors.length > 0) {
      process.exitCode = 1;
    }
  } finally {
    db.close();
  }
}

main().catch((error) => {
  logger.error(`Erreur fatale : ${error.message}`);
  process.exit(1);
});
