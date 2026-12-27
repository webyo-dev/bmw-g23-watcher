/**
 * Normalise une date de première mise en circulation au format canonique `YYYY-MM`.
 * Supporte `YYYY-MM`, `YYYY-MM-DD`, `MM/YYYY`, `DD/MM/YYYY`, ou une année `YYYY`.
 *
 * @param {string|number|null|undefined} rawDate - Date brute fournie par le provider.
 * @param {number|string|null|undefined} [fallbackYear] - Année de secours éventuelle.
 * @returns {string|null} Date au format `YYYY-MM` ou `null` si invalide.
 */
export function normalizeFirstRegistration(rawDate, fallbackYear) {
  const input = String(rawDate ?? fallbackYear ?? '').trim();
  if (!input) {
    return null;
  }

  let match = input.match(/^(\d{4})[-/.](\d{1,2})(?:[-/.]\d{1,2})?/);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    if (year >= 1990 && year <= 2100 && month >= 1 && month <= 12) {
      return `${year}-${String(month).padStart(2, '0')}`;
    }
  }

  match = input.match(/^(?:\d{1,2}[-/.])?(\d{1,2})[-/.](\d{4})$/);
  if (match) {
    const month = Number(match[1]);
    const year = Number(match[2]);
    if (year >= 1990 && year <= 2100 && month >= 1 && month <= 12) {
      return `${year}-${String(month).padStart(2, '0')}`;
    }
  }

  match = input.match(/^(\d{4})$/);
  if (match) {
    const year = Number(match[1]);
    if (year >= 1990 && year <= 2100) {
      return `${year}-01`;
    }
  }

  return null;
}

/**
 * Extrait la motorisation BMW Série 4 (ex: `420i`, `420d`, `430i`, `430d`, `M440i`, `M440d`).
 *
 * @param {string} text - Texte combiné de l'annonce.
 * @param {string} [explicitEngine] - Champ motorisation éventuel du provider.
 * @returns {string|null} Motorisation normalisée.
 */
export function extractEngine(text, explicitEngine) {
  const source = `${explicitEngine || ''} ${text || ''}`;
  const match = source.match(/\b(m440[id]|430[id]|420[id]|418[id])a?(?:\s*xdrive)?\b/i);
  if (!match) {
    return explicitEngine ? String(explicitEngine).trim() : null;
  }
  const base = match[1].toLowerCase();
  const formattedBase = base.startsWith('m') ? `M${base.slice(1)}` : base;
  const hasXDrive = /\bxdrive\b/i.test(match[0]);
  return hasXDrive ? `${formattedBase} xDrive` : formattedBase;
}

/**
 * Supprime du texte les mentions "noir" qui se rapportent uniquement à l'intérieur,
 * à la sellerie cuir, à la capote, aux jantes ou aux inserts, afin d'éviter
 * les faux positifs sur la couleur extérieure.
 *
 * @param {string} text - Texte brut à nettoyer.
 * @returns {string} Texte expurgé des mentions de noir non-carrosserie.
 */
function stripNonExteriorBlackMentions(text) {
  return text
    .replace(
      /\b(int[eé]rieur|cuir|sellerie|vernasca|merino|sensatec|alcantara|ciel\s+de\s+pavillon|pavillon|capote|toit\s+souple|jantes?|calandre|inserts?|[eé]triers?|shadow\s*line|r[eé]troviseurs?)\b[^.,;\n]{0,35}?\b(noire?s?|black|schwarz)\b/gi,
      ' '
    )
    .replace(
      /\b(noire?s?|black|schwarz)\b[^.,;\n]{0,15}?\b(cuir|sellerie|capote|int[eé]rieur)\b/gi,
      ' '
    );
}

/**
 * Supprime les mentions d'accessoires M isolés (volant M, jantes M, tapis M...)
 * afin de vérifier la présence réelle de la finition / Pack M Sport.
 *
 * @param {string} text - Texte brut.
 * @returns {string} Texte nettoyé des accessoires M isolés.
 */
function stripAccessoryOnlyMTokens(text) {
  return text.replace(
    /\b(volant|jantes?|[eé]triers?|tapis|seuils?\s+de\s+portes?|p[eé]dalier|ceintures?|suspension|ch[aâ]ssis|diff[eé]rentiel|freins?)\s+m(?:[\s-]?sport)?\b/gi,
    ' '
  );
}

/**
 * Compile une liste d'expressions régulières insensibles à la casse.
 *
 * @param {Array<string>} patterns - Motifs Regex sous forme de chaînes.
 * @returns {Array<RegExp>}
 */
function compilePatterns(patterns = []) {
  return patterns.map((p) => new RegExp(p, 'i'));
}

/**
 * Applique la première passe de filtrage déterministe ultra-strict pour la BMW Série 4 Cabriolet (G23).
 *
 * Distingue l'éligibilité intrinsèque du véhicule (`isVehicleEligible`) et l'éligibilité budgétaire
 * (`isWithinBudget`), ce qui permet de surveiller silencieusement une vraie G23 M Sport Noire >= 10/2023
 * affichée juste au-dessus de 50 000 € (ex: 50 500 €) afin de déclencher une alerte dès qu'elle
 * passe sous la barre des 50 000 €.
 *
 * @param {object} listing - Annonce normalisée issue d'un provider.
 * @param {object} searchConfig - Configuration chargée depuis `config/search.json`.
 * @returns {object} Résultat détaillé du filtre déterministe.
 */
export function applyDeterministicFilter(listing, searchConfig) {
  const reasons = [];
  const rules = searchConfig.rules;
  const budget = searchConfig.budget;

  const title = String(listing.title || '');
  const description = String(listing.description || '');
  const colorField = String(listing.color || '');
  const trimField = String(listing.trim || '');
  const fullText = `${title}\n${trimField}\n${colorField}\n${description}`;
  const fullTextLower = fullText.toLowerCase();

  // 1. Validation du modèle BMW Série 4
  const hasModelToken = (rules.requiredModelTokens || []).some((token) =>
    fullTextLower.includes(token.toLowerCase())
  );
  if (!hasModelToken) {
    reasons.push('MODELE_NON_SERIE_4');
  }

  // 2. Exclusion stricte des châssis Coupé (G22), Gran Coupé (G26), anciennes générations (F33) et M4
  // On protège l'expression cabriolet courante "coupe-vent" pour ne pas la confondre avec "Coupé".
  const textWithoutWindscreen = fullText.replace(/\bcoupe[\s-]vent\b/gi, 'windschott');
  const excludedBodyRegexes = compilePatterns(rules.excludedChassisAndBodyPatterns);
  for (const regex of excludedBodyRegexes) {
    if (regex.test(textWithoutWindscreen)) {
      reasons.push(`CARROSSERIE_OU_CHASSIS_EXCLU (${regex.source})`);
      break;
    }
  }

  // 3. Présence obligatoire de Cabriolet / G23
  const cabrioletRegexes = compilePatterns(rules.requiredCabrioletPatterns);
  if (!cabrioletRegexes.some((rx) => rx.test(fullText))) {
    reasons.push('CARROSSERIE_NON_CABRIOLET_G23');
  }

  // 4. Exclusion des véhicules accidentés, épaves ou destinés à l'export
  const excludedConditionRegexes = compilePatterns(rules.excludedConditionPatterns);
  for (const regex of excludedConditionRegexes) {
    if (regex.test(fullText)) {
      reasons.push(`ETAT_EXCLU (${regex.source})`);
      break;
    }
  }

  // 5. Validation stricte de la date de 1ère MEC et du restylage LCI (production mars 2024+, livraisons mi-2024+)
  const normalizedRegistration = normalizeFirstRegistration(
    listing.firstRegistration,
    listing.year
  );
  const rawRegStr = String(listing.firstRegistration ?? listing.year ?? '').trim();
  const isYearOnlyRegistration = /^\d{4}$/.test(rawRegStr);
  const minRegistration = searchConfig.target.minFirstRegistration || '2024-03';
  const lciConfirmedFrom = searchConfig.target.lciConfirmedFrom || '2024-07';
  const minYear = minRegistration.slice(0, 4);

  const lciMentioned = compilePatterns(rules.lciPositivePatterns).some((rx) => rx.test(fullText));
  const preLciMentioned = compilePatterns(rules.preLciAntiPatterns).some((rx) => rx.test(fullText));

  let lciStatus = 'unknown';
  if (!normalizedRegistration) {
    reasons.push('DATE_MEC_MANQUANTE_OU_INVALIDE');
  } else if (preLciMentioned) {
    lciStatus = 'pre_lci';
    reasons.push('PRE_LCI_DETECTE');
  } else if (normalizedRegistration >= lciConfirmedFrom) {
    lciStatus = 'lci_confirmed';
  } else if (
    normalizedRegistration >= minRegistration ||
    (isYearOnlyRegistration && normalizedRegistration.slice(0, 4) === minYear)
  ) {
    // Période de transition (ex: 03/2024–06/2024) ou année seule (La Centrale 2024) :
    // on exige un marqueur LCI explicite (LCI, Phase 2, (G23) (2), restylée, OS 8.5, méplat)
    if (lciMentioned) {
      lciStatus = 'lci_confirmed';
    } else {
      lciStatus = 'lci_unconfirmed';
      reasons.push(`LCI_NON_CONFIRME_TRANSITION (${normalizedRegistration})`);
    }
  } else {
    lciStatus = 'pre_lci';
    reasons.push(`DATE_MEC_TROP_ANCIENNE (${normalizedRegistration} < ${minRegistration})`);
  }

  // 6. Vérification d'anti-patterns Curved Display (ex: stock 2022 immatriculé tardivement en iDrive 7)
  const curvedAntiRegexes = compilePatterns(rules.excludedCurvedDisplayAntiPatterns);
  if (
    curvedAntiRegexes.some((rx) => rx.test(fullText)) ||
    /\b(ann[eé]e[\s-]mod[eè]le|production|fabrication)\s+202[0-2]\b/i.test(fullText)
  ) {
    reasons.push('SANS_CURVED_DISPLAY_IDRIVE7_DETECTE');
  }

  // 7. Validation stricte de la finition Pack M Sport (exclure Lounge, Luxury, Business, Sport simple ou Volant M seul)
  const excludedTrimRegexes = compilePatterns(rules.excludedTrimPatterns);
  if (excludedTrimRegexes.some((rx) => rx.test(`${title}\n${trimField}\n${description}`))) {
    reasons.push('FINITION_EXCLUE_NON_M_SPORT');
  }

  const textForTrim = stripAccessoryOnlyMTokens(`${title}\n${trimField}\n${description}`);
  const requiredTrimRegexes = compilePatterns(rules.requiredTrimPatterns);
  if (!requiredTrimRegexes.some((rx) => rx.test(textForTrim))) {
    reasons.push('PACK_M_SPORT_ABSENT');
  }

  // 8. Validation stricte de la couleur extérieure NOIRE uniquement
  const excludedColorRegexes = compilePatterns(rules.excludedExteriorColorPatterns);
  const blackRegexes = compilePatterns(rules.acceptedExteriorBlackPatterns);
  const genericNonBlackColorFieldRx =
    /\b(gris|grey|grau|bleu|blue|blau|blanc|white|weiss|vert|green|gr[uü]n|rouge|red|rot|argent|silver|silber|beige|marron|jaune|orange)\b/i;

  const exteriorContextText = `${title}\n${colorField}`;
  const hasExcludedPaintInTitleOrColor = excludedColorRegexes.some((rx) =>
    rx.test(exteriorContextText)
  );

  // Neutralise les mentions d'inserts / ciel de pavillon anthracite (équipement intérieur BMW M Sport)
  // ainsi que la ligne catalogue standard "Teinte de carrosserie unie (Alpinweiss)" lorsque le champ
  // couleur structuré (ex: Leboncoin `vehicule_color`) est déjà explicitement noir.
  let sanitizedDescriptionForColor = description
    .replace(
      /\b(inserts?|ciel\s+de\s+pavillon|pavillon|rhombicle|aluminium|boiseries?|sellerie|cuir|si[eè]ges?|int[eé]rieur|alcantara|tissu|jantes?)\b[^\n]{0,60}?\banthracite\b/gi,
      ' '
    )
    .replace(/\b(teinte\s+de\s+carrosserie\s+unie\s*\(\s*alpin\s*weiss\s*\))/gi, ' ');

  const colorFieldIsExplicitlyBlack =
    Boolean(colorField.trim()) &&
    !genericNonBlackColorFieldRx.test(colorField) &&
    blackRegexes.some((rx) => rx.test(colorField));

  const descConfirmsSapphireBlack = /\b(saphirschwarz|black\s+sapphire|noir\s+saphir)\b/i.test(
    description
  );
  if (colorFieldIsExplicitlyBlack && descConfirmsSapphireBlack) {
    // Ignore les lignes de catalogue standard "- Alpinweiss" quand la teinte réelle noire est confirmée
    sanitizedDescriptionForColor = sanitizedDescriptionForColor.replace(
      /^\s*[-•*]?\s*alpin\s*(weiss|white|blanc)\s*$/gim,
      ' '
    );
  }

  const hasSpecificNonBlackPaintInDesc = excludedColorRegexes.some((rx) => {
    // Les teintes nommées BMW (Dravitgrau, Tansanitblau, Brooklyn Grau, Carbonschwarz...) disqualifient l'annonce
    return rx.test(sanitizedDescriptionForColor);
  });

  if (
    hasExcludedPaintInTitleOrColor ||
    hasSpecificNonBlackPaintInDesc ||
    (colorField && genericNonBlackColorFieldRx.test(colorField))
  ) {
    reasons.push('COULEUR_EXTERIEURE_EXCLUE_NON_NOIRE');
  } else if (colorField.trim()) {
    if (!blackRegexes.some((rx) => rx.test(colorField))) {
      reasons.push('CHAMP_COULEUR_NON_NOIR');
    }
  } else {
    const cleanedExteriorText = stripNonExteriorBlackMentions(`${title}\n${description}`);
    if (!blackRegexes.some((rx) => rx.test(cleanedExteriorText))) {
      reasons.push('COULEUR_EXTERIEURE_NOIRE_NON_CONFIRMEE');
    }
  }

  // 8b. Filtre jantes 19" (mode malin : rejette 17"/18" confirmées, conserve 19" confirmées et non précisées)
  const wheel19Regexes = compilePatterns(rules.accepted19InchWheelPatterns);
  const wheelExcludedRegexes = compilePatterns(rules.excludedWheelPatterns);
  const has19InchWheels = wheel19Regexes.some((rx) => rx.test(fullText));
  const hasExcludedWheels = wheelExcludedRegexes.some((rx) => rx.test(fullText));
  const wheelStatus = has19InchWheels
    ? '19_confirmed'
    : hasExcludedWheels
      ? 'excluded_17_18'
      : 'unknown';

  if (wheelStatus === 'excluded_17_18') {
    reasons.push('JANTES_17_OU_18_EXCLUES');
  }

  const isVehicleEligible = reasons.length === 0;

  // 9. Validation stricte du budget (< 50 000 € + tolérance 0 par défaut)
  const numericPrice = Number(listing.price);
  const effectiveMaxPriceExclusive =
    Number(budget.maxPriceExclusive || 50000) + Number(budget.priceToleranceEur || 0);
  const minValidPrice = Number(budget.minValidPriceEur || 20000);
  const overBudgetWatchCeiling = Number(budget.overBudgetWatchCeilingEur || 58000);

  let isWithinBudget = true;
  if (!Number.isFinite(numericPrice) || numericPrice < minValidPrice) {
    isWithinBudget = false;
    reasons.push(`PRIX_INVALIDE_OU_LOYER (${listing.price})`);
  } else if (numericPrice >= effectiveMaxPriceExclusive) {
    isWithinBudget = false;
    reasons.push(`PRIX_HORS_BUDGET (${numericPrice} € >= ${effectiveMaxPriceExclusive} €)`);
  }

  const shouldWatchOverBudget =
    isVehicleEligible &&
    !isWithinBudget &&
    Number.isFinite(numericPrice) &&
    numericPrice >= effectiveMaxPriceExclusive &&
    numericPrice <= overBudgetWatchCeiling;

  // Extraction d'attributs métier pour le scoring et les alertes
  const curvedPositiveRegexes = compilePatterns(rules.curvedDisplayPositivePatterns);
  const curvedDisplayMentioned = curvedPositiveRegexes.some((rx) => rx.test(fullText));
  const mSportProMentioned = /\bm[\s-]?sport\s+pro\b/i.test(fullText);
  const engine = extractEngine(fullText, listing.engine);

  const desirableOptions = [];
  for (const opt of searchConfig.scoring?.desirableOptions || []) {
    if (new RegExp(opt.pattern, 'i').test(fullText)) {
      desirableOptions.push(opt.label);
    }
  }

  return {
    passed: isVehicleEligible && isWithinBudget,
    isVehicleEligible,
    isWithinBudget,
    shouldWatchOverBudget,
    effectiveMaxPriceExclusive,
    reasons,
    extracted: {
      normalizedRegistration,
      engine,
      curvedDisplayMentioned,
      mSportProMentioned,
      lciStatus,
      lciMentioned,
      wheelStatus,
      desirableOptions
    }
  };
}
