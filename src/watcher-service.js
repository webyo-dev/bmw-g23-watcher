import { applyDeterministicFilter } from './filters/deterministic-filter.js';
import { applyLlmSemanticFilter } from './filters/llm-filter.js';
import { computeListingScore } from './filters/scoring.js';
import { dispatchAlert } from './notifiers/index.js';
import { logger } from './utils/logger.js';

/**
 * Construit le statut lisible du BMW Curved Display pour les alertes.
 *
 * @param {object} deterministicResult - Résultat du filtre déterministe.
 * @param {object} llmResult - Résultat du filtre sémantique LLM.
 * @returns {string}
 */
function formatCurvedDisplayStatus(deterministicResult, llmResult) {
  if (deterministicResult.extracted.curvedDisplayMentioned && llmResult?.hasCurvedDisplay) {
    return 'Confirmé (mention explicite OS 8/8.5)';
  }
  if (llmResult && !llmResult.skipped && llmResult.hasCurvedDisplay) {
    return 'Confirmé par analyse sémantique LLM';
  }
  if (llmResult && !llmResult.skipped && !llmResult.hasCurvedDisplay) {
    return 'Non confirmé (rejeté LLM)';
  }
  return 'Probable (MEC >= 10/2023) — à vérifier sur photo';
}

/**
 * Construit le statut lisible du Pack M Sport pour les alertes.
 *
 * @param {object} deterministicResult - Résultat du filtre déterministe.
 * @param {object} llmResult - Résultat du filtre sémantique LLM.
 * @returns {string}
 */
function formatMSportStatus(deterministicResult, llmResult) {
  if (deterministicResult.extracted.mSportProMentioned) {
    return 'Validé (Pack M Sport Pro)';
  }
  if (llmResult && !llmResult.skipped && llmResult.hasTrueMSportPackage) {
    return 'Validé (Pack M Sport confirmé LLM)';
  }
  return 'Validé (Pack M Sport détecté)';
}

/**
 * Évalue une annonce candidate (double passe déterministe + LLM, scoring vs médiane,
 * persistance idempotente SQLite, suivi `price_history` et alertes temps réel).
 *
 * @param {object} params - Dépendances et annonce à traiter.
 * @param {object} params.candidate - Annonce normalisée issue d'un provider.
 * @param {object} params.repo - Repository SQLite.
 * @param {object} params.searchConfig - Configuration `config/search.json`.
 * @param {string} params.mode - `'backfill'` ou `'watch'`.
 * @param {object} params.baseline - Baseline de marché courante.
 * @param {object} [params.llmOptions] - Options pour le filtre LLM.
 * @param {object} [params.notifierOptions] - Options pour l'envoi des alertes.
 * @returns {Promise<{ outcome: string, listing?: object, alert?: object, reasons?: Array<string> }>}
 */
export async function processCandidate({
  candidate,
  repo,
  searchConfig,
  mode,
  baseline,
  llmOptions = {},
  notifierOptions = {}
}) {
  const deterministic = applyDeterministicFilter(candidate, searchConfig);
  const existing = repo.findByExternalId(candidate.source, candidate.externalId);
  const minDropEur = Number(searchConfig.budget?.minPriceDropAlertEur ?? 500);
  const maxAllowedExclusive = deterministic.effectiveMaxPriceExclusive;

  // Cas 1 : Véhicule éligible mais légèrement au-dessus de 50 000 € (ex: 50 500 €)
  // On le mémorise silencieusement pour pouvoir alerter s'il passe sous 50 000 € plus tard.
  if (deterministic.shouldWatchOverBudget) {
    const watchOptions = {
      eligible: false,
      overBudgetWatch: true,
      curvedDisplayMentioned: deterministic.extracted.curvedDisplayMentioned,
      mSportProMentioned: deterministic.extracted.mSportProMentioned,
      lciStatus: deterministic.extracted.lciStatus,
      lciMentioned: deterministic.extracted.lciMentioned,
      wheelStatus: deterministic.extracted.wheelStatus,
      desirableOptions: deterministic.extracted.desirableOptions,
      availability: 'active',
      missingRuns: 0,
      inactiveSince: null
    };

    if (!existing) {
      repo.insertListing({
        ...candidate,
        firstRegistration: deterministic.extracted.normalizedRegistration,
        engine: deterministic.extracted.engine,
        score: 0,
        matchedOptions: watchOptions
      });
      return { outcome: 'watched_over_budget_new', reasons: deterministic.reasons };
    }

    const priceChanged = candidate.price !== existing.price;
    repo.updateListing(
      existing.id,
      {
        ...candidate,
        firstRegistration: deterministic.extracted.normalizedRegistration,
        engine: deterministic.extracted.engine,
        score: existing.score,
        matchedOptions: watchOptions
      },
      priceChanged
    );
    return { outcome: 'watched_over_budget_updated', reasons: deterministic.reasons };
  }

  // Cas 2 : Rejet strict au filtre déterministe
  if (!deterministic.passed) {
    return { outcome: 'rejected_deterministic', reasons: deterministic.reasons };
  }

  // Passe 2 : Filtre sémantique optionnel par LLM
  const llmResult = await applyLlmSemanticFilter(candidate, deterministic, llmOptions);
  if (!llmResult.approved) {
    return {
      outcome: 'rejected_llm',
      reasons: [`REJET_LLM: ${llmResult.summary || 'Critères non confirmés'}`]
    };
  }

  const scoreDetails = computeListingScore(
    candidate,
    deterministic,
    llmResult,
    searchConfig,
    baseline
  );

  const matchedOptions = {
    eligible: true,
    overBudgetWatch: false,
    curvedDisplayMentioned: deterministic.extracted.curvedDisplayMentioned,
    mSportProMentioned: deterministic.extracted.mSportProMentioned,
    lciStatus: deterministic.extracted.lciStatus,
    lciMentioned: deterministic.extracted.lciMentioned,
    wheelStatus: deterministic.extracted.wheelStatus,
    desirableOptions: deterministic.extracted.desirableOptions,
    llm: {
      enabled: llmResult.enabled,
      skipped: llmResult.skipped,
      hasCurvedDisplay: llmResult.hasCurvedDisplay,
      hasTrueMSportPackage: llmResult.hasTrueMSportPackage,
      hasBlackExterior: llmResult.hasBlackExterior,
      llmScore: llmResult.llmScore,
      summary: llmResult.summary
    },
    priceDeltaEur: scoreDetails.priceDeltaEur,
    priceDeltaPct: scoreDetails.priceDeltaPct,
    availability: 'active',
    missingRuns: 0,
    inactiveSince: null
  };

  const payloadForDb = {
    ...candidate,
    firstRegistration: deterministic.extracted.normalizedRegistration,
    engine: deterministic.extracted.engine,
    score: scoreDetails.score,
    matchedOptions
  };

  // Cas 3 : Nouvelle annonce éligible (< 50 000 €)
  if (!existing) {
    const saved = repo.insertListing(payloadForDb);

    if (mode === 'watch') {
      const event = {
        type: 'new_listing',
        listing: {
          ...payloadForDb,
          id: saved.id
        },
        previousPrice: null,
        priceDeltaEur: scoreDetails.priceDeltaEur,
        priceDeltaPct: scoreDetails.priceDeltaPct,
        medianPrice: baseline?.medianPrice ?? null,
        curvedDisplayStatus: formatCurvedDisplayStatus(deterministic, llmResult),
        mSportStatus: formatMSportStatus(deterministic, llmResult),
        summary: llmResult.summary
      };
      const alertResult = await dispatchAlert(event, notifierOptions);
      return { outcome: 'alert_new_listing', listing: saved, alert: event, alertResult };
    }

    return { outcome: 'inserted_backfill', listing: saved };
  }

  // Cas 4 : Annonce déjà connue — vérifier le passage bonus sous 50 000 € ou une baisse de prix
  const previousPrice = existing.price;
  const wasOverBudget =
    existing.parsedOptions?.overBudgetWatch === true || previousPrice >= maxAllowedExclusive;
  const priceChanged = candidate.price !== previousPrice;
  const priceDropEur = previousPrice - candidate.price;

  const updated = repo.updateListing(existing.id, payloadForDb, priceChanged);

  // Cas bonus : annonce initialement >= 50 000 € (ex: 50 500 €) qui passe sous 50 000 €
  if (wasOverBudget && candidate.price < maxAllowedExclusive) {
    if (mode === 'watch') {
      const event = {
        type: 'threshold_crossed',
        listing: {
          ...payloadForDb,
          id: updated.id
        },
        previousPrice,
        priceDeltaEur: scoreDetails.priceDeltaEur,
        priceDeltaPct: scoreDetails.priceDeltaPct,
        medianPrice: baseline?.medianPrice ?? null,
        curvedDisplayStatus: formatCurvedDisplayStatus(deterministic, llmResult),
        mSportStatus: formatMSportStatus(deterministic, llmResult),
        summary: llmResult.summary
      };
      const alertResult = await dispatchAlert(event, notifierOptions);
      return { outcome: 'alert_threshold_crossed', listing: updated, alert: event, alertResult };
    }
    return { outcome: 'updated_threshold_crossed_backfill', listing: updated };
  }

  // Cas baisse de prix franche (ex: >= 500 €)
  if (priceDropEur >= minDropEur) {
    if (mode === 'watch') {
      const event = {
        type: 'price_drop',
        listing: {
          ...payloadForDb,
          id: updated.id
        },
        previousPrice,
        priceDeltaEur: scoreDetails.priceDeltaEur,
        priceDeltaPct: scoreDetails.priceDeltaPct,
        medianPrice: baseline?.medianPrice ?? null,
        curvedDisplayStatus: formatCurvedDisplayStatus(deterministic, llmResult),
        mSportStatus: formatMSportStatus(deterministic, llmResult),
        summary: llmResult.summary
      };
      const alertResult = await dispatchAlert(event, notifierOptions);
      return { outcome: 'alert_price_drop', listing: updated, alert: event, alertResult };
    }
    return { outcome: 'updated_price_drop_backfill', listing: updated };
  }

  return {
    outcome: priceChanged ? 'updated_minor_change' : 'unchanged',
    listing: updated
  };
}

/**
 * Exécute un cycle complet `backfill` ou `watch` sur tous les providers configurés.
 *
 * @param {object} params - Dépendances du cycle.
 * @param {'backfill'|'watch'} params.mode - Mode d'exécution.
 * @param {number} [params.months=6] - Profondeur d'historique pour le backfill.
 * @param {Array<object>} params.providers - Liste de providers instanciés.
 * @param {object} params.repo - Repository SQLite.
 * @param {object} params.searchConfig - Configuration de recherche.
 * @param {object} [params.llmOptions] - Options pour le filtre LLM.
 * @param {object} [params.notifierOptions] - Options pour les notifiers.
 * @returns {Promise<object>} Rapport détaillé d'exécution + nouvelle baseline marché.
 */
export async function runIngestionCycle({
  mode,
  months = 6,
  providers,
  repo,
  searchConfig,
  llmOptions = {},
  notifierOptions = {}
}) {
  const maxAllowedExclusive =
    Number(searchConfig.budget?.maxPriceExclusive || 50000) +
    Number(searchConfig.budget?.priceToleranceEur || 0);

  const summary = {
    mode,
    months: mode === 'backfill' ? months : null,
    seen: 0,
    inserted: 0,
    watchedOverBudget: 0,
    rejectedDeterministic: 0,
    rejectedLlm: 0,
    unchanged: 0,
    updatedMinor: 0,
    markedUnavailable: 0,
    alertsSent: 0,
    alerts: [],
    providerErrors: []
  };

  const seenBySource = new Map();
  const failedSources = new Set();

  for (const provider of providers) {
    logger.info(`Interrogation du provider "${provider.name}" (mode=${mode})`);
    let providerHadError = false;
    try {
      for await (const pageBatch of provider.fetchPages({ mode, months })) {
        logger.debug(`Page ${pageBatch.page}${pageBatch.totalPages ? `/${pageBatch.totalPages}` : ''} reçue`, {
          provider: provider.name,
          count: pageBatch.items.length
        });

        const currentBaseline = repo.getMarketBaseline(maxAllowedExclusive);

        for (const candidate of pageBatch.items) {
          summary.seen += 1;
          if (!seenBySource.has(candidate.source)) {
            seenBySource.set(candidate.source, new Set());
          }
          seenBySource.get(candidate.source).add(String(candidate.externalId));

          const result = await processCandidate({
            candidate,
            repo,
            searchConfig,
            mode,
            baseline: currentBaseline,
            llmOptions,
            notifierOptions
          });

          switch (result.outcome) {
            case 'inserted_backfill':
              summary.inserted += 1;
              break;
            case 'watched_over_budget_new':
            case 'watched_over_budget_updated':
              summary.watchedOverBudget += 1;
              break;
            case 'rejected_deterministic':
              summary.rejectedDeterministic += 1;
              logger.debug(`Rejet déterministe : ${candidate.externalId}`, {
                reasons: result.reasons
              });
              break;
            case 'rejected_llm':
              summary.rejectedLlm += 1;
              logger.debug(`Rejet LLM : ${candidate.externalId}`, {
                reasons: result.reasons
              });
              break;
            case 'alert_new_listing':
              summary.inserted += 1;
              summary.alertsSent += 1;
              summary.alerts.push(result.alert);
              break;
            case 'alert_price_drop':
            case 'alert_threshold_crossed':
              summary.alertsSent += 1;
              summary.alerts.push(result.alert);
              break;
            case 'updated_minor_change':
            case 'updated_price_drop_backfill':
            case 'updated_threshold_crossed_backfill':
              summary.updatedMinor += 1;
              break;
            default:
              summary.unchanged += 1;
              break;
          }
        }
      }
    } catch (error) {
      providerHadError = true;
      failedSources.add(provider.name);
      logger.error(`Erreur sur le provider "${provider.name}" : ${error.message}`);
      summary.providerErrors.push({ provider: provider.name, error: error.message });
    }
    if (providerHadError) {
      for (const source of [...seenBySource.keys()]) {
        if (source === provider.name) {
          failedSources.add(source);
        }
      }
    }
  }

  // En mode watch, marque les annonces absentes des sources qui ont répondu sans erreur
  if (mode === 'watch' && typeof repo.markMissingListings === 'function') {
    const safeSeenBySource = new Map();
    for (const [source, ids] of seenBySource.entries()) {
      if (!failedSources.has(source) && ids.size > 0) {
        safeSeenBySource.set(source, ids);
      }
    }
    if (safeSeenBySource.size > 0) {
      summary.markedUnavailable = repo.markMissingListings({ seenBySource: safeSeenBySource });
      if (summary.markedUnavailable > 0) {
        logger.info(`${summary.markedUnavailable} annonce(s) absente(s) marquée(s) indisponible(s)`);
      }
    }
  }

  summary.baseline = repo.getMarketBaseline(maxAllowedExclusive);
  return summary;
}
