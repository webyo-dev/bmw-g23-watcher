/**
 * Calcule le score global sur 10 d'une annonce BMW Série 4 Cabriolet (G23)
 * en croisant ses équipements, son kilométrage, son positionnement face au prix médian
 * de la baseline SQLite et l'évaluation sémantique éventuelle du LLM.
 *
 * @param {object} listing - Annonce normalisée.
 * @param {object} deterministicResult - Résultat de la 1ère passe déterministe.
 * @param {object} llmResult - Résultat de la 2nde passe sémantique LLM.
 * @param {object} searchConfig - Configuration `config/search.json`.
 * @param {object|null} marketBaseline - Baseline SQLite actuelle (`medianPrice`, etc.).
 * @returns {object} Score sur 10 (`score`) et détails (`priceDeltaEur`, `priceDeltaPct`).
 */
export function computeListingScore(
  listing,
  deterministicResult,
  llmResult,
  searchConfig,
  marketBaseline = null
) {
  const cfg = searchConfig.scoring || {};
  let heuristicScore = Number(cfg.baseScore ?? 5.0);

  if (deterministicResult.extracted.curvedDisplayMentioned || llmResult?.hasCurvedDisplay) {
    heuristicScore += deterministicResult.extracted.curvedDisplayMentioned
      ? Number(cfg.curvedDisplayConfirmedBonus ?? 1.5)
      : 0.8;
  }

  if (deterministicResult.extracted.mSportProMentioned) {
    heuristicScore += Number(cfg.mSportProBonus ?? 0.5);
  }

  const mileage = Number(listing.mileage);
  if (Number.isFinite(mileage) && mileage > 0) {
    const lowKm = Number(cfg.lowMileageThresholdKm ?? 25000);
    const highKm = Number(cfg.highMileageThresholdKm ?? 60000);
    const lowBonus = Number(cfg.lowMileageBonus ?? 1.0);
    const highPenalty = Number(cfg.highMileagePenalty ?? -1.0);
    if (mileage <= lowKm) {
      heuristicScore += lowBonus;
    } else if (mileage >= highKm) {
      heuristicScore += highPenalty;
    } else {
      // Interpolation linéaire continue pour éviter les effets de seuil brutaux (ex: 39 990 vs 40 100 km)
      const ratio = (mileage - lowKm) / Math.max(1, highKm - lowKm);
      heuristicScore += lowBonus + ratio * (highPenalty - lowBonus);
    }
  }

  // Bonus équipements cabriolet prisés (Chauffe-nuque, Harman Kardon, HUD, Filet anti-remous...)
  const fullText = `${listing.title || ''}\n${listing.description || ''}`;
  let optionsBonus = 0;
  for (const opt of cfg.desirableOptions || []) {
    if (new RegExp(opt.pattern, 'i').test(fullText)) {
      optionsBonus += Number(opt.bonus || 0.3);
    }
  }
  heuristicScore += Math.min(2.0, optionsBonus);

  // Bonus motorisation supérieure (430i/430d/M440i/M440d sous 50k€ = rareté)
  const engine = deterministicResult.extracted.engine || '';
  if (/m440/i.test(engine)) {
    heuristicScore += 1.2;
  } else if (/430/i.test(engine)) {
    heuristicScore += 0.6;
  }

  // Positionnement par rapport au prix médian de la baseline SQLite
  let priceDeltaEur = null;
  let priceDeltaPct = null;
  if (marketBaseline?.medianPrice && marketBaseline.count >= 2) {
    priceDeltaEur = Math.round(listing.price - marketBaseline.medianPrice);
    priceDeltaPct = Number(
      (((listing.price - marketBaseline.medianPrice) / marketBaseline.medianPrice) * 100).toFixed(1)
    );

    if (priceDeltaPct <= -10) {
      heuristicScore += Number(cfg.belowMedianPrice10PctBonus ?? 2.0);
    } else if (priceDeltaPct <= -5) {
      heuristicScore += Number(cfg.belowMedianPrice5PctBonus ?? 1.0);
    } else if (priceDeltaPct < 0) {
      heuristicScore += 0.4;
    }
  } else if (listing.price <= 45000) {
    heuristicScore += 1.0;
  } else if (listing.price <= 47500) {
    heuristicScore += 0.5;
  }

  heuristicScore = Math.max(0, Math.min(10, heuristicScore));

  // Fusion pondérée si le LLM a fourni une note explicite
  const finalScore =
    typeof llmResult?.llmScore === 'number'
      ? Number((heuristicScore * 0.6 + llmResult.llmScore * 0.4).toFixed(1))
      : Number(heuristicScore.toFixed(1));

  return {
    score: Math.max(0, Math.min(10, finalScore)),
    heuristicScore: Number(heuristicScore.toFixed(1)),
    priceDeltaEur,
    priceDeltaPct
  };
}
