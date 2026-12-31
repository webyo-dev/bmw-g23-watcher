/**
 * Parse en toute sécurité la colonne JSON `matched_options`.
 *
 * @param {string} raw - Chaîne JSON stockée en base.
 * @returns {object} Objet parsé.
 */
function parseMatchedOptions(raw) {
  try {
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

/**
 * Crée le repository de persistance et d'analyse de marché pour les annonces BMW G23.
 *
 * @param {import('node:sqlite').DatabaseSync} db - Instance SQLite ouverte.
 * @returns {object} Méthodes CRUD, suivi d'historique de prix et baseline de marché.
 */
export function createListingsRepository(db) {
  const findByExternalKeyStmt = db.prepare(`
    SELECT *
    FROM listings
    WHERE source = ? AND external_id = ?
  `);

  const insertListingStmt = db.prepare(`
    INSERT INTO listings (
      source,
      external_id,
      url,
      title,
      description,
      price,
      initial_price,
      mileage,
      first_registration,
      engine,
      color,
      score,
      matched_options,
      published_at,
      first_seen_at,
      last_seen_at,
      raw_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  const updateListingStmt = db.prepare(`
    UPDATE listings
    SET
      url = ?,
      title = ?,
      description = ?,
      price = ?,
      mileage = ?,
      first_registration = ?,
      engine = ?,
      color = ?,
      score = ?,
      matched_options = ?,
      published_at = COALESCE(?, published_at),
      last_seen_at = ?,
      raw_json = ?
    WHERE id = ?
  `);

  const insertPriceHistoryStmt = db.prepare(`
    INSERT INTO price_history (listing_id, price, recorded_at)
    VALUES (?, ?, ?)
  `);

  const listAllListingsStmt = db.prepare(`
    SELECT *
    FROM listings
    ORDER BY price ASC, last_seen_at DESC
  `);

  const getPriceHistoryStmt = db.prepare(`
    SELECT id, listing_id, price, recorded_at
    FROM price_history
    WHERE listing_id = ?
    ORDER BY recorded_at ASC, id ASC
  `);

  const countPriceDropsStmt = db.prepare(`
    SELECT COUNT(*) AS count
    FROM listings
    WHERE price < initial_price
  `);

  /**
   * Recherche une annonce existante par couple `(source, external_id)`.
   *
   * @param {string} source - Identifiant du provider/site source.
   * @param {string} externalId - Identifiant externe de l'annonce.
   * @returns {object|null} Ligne de base enrichie de `parsedOptions`, ou `null`.
   */
  function findByExternalId(source, externalId) {
    const row = findByExternalKeyStmt.get(source, String(externalId));
    if (!row) {
      return null;
    }
    return {
      ...row,
      parsedOptions: parseMatchedOptions(row.matched_options)
    };
  }

  /**
   * Insère une nouvelle annonce ainsi que son prix initial dans `price_history`.
   *
   * @param {object} listing - Données normalisées et scorées de l'annonce.
   * @returns {object} Annonce insérée avec son `id`.
   */
  function insertListing(listing) {
    const nowIso = listing.nowIso || new Date().toISOString();
    const matchedOptionsJson = JSON.stringify(listing.matchedOptions || {});
    const rawJson =
      typeof listing.rawJson === 'string'
        ? listing.rawJson
        : JSON.stringify(listing.rawJson || {});

    db.exec('BEGIN');
    try {
      const result = insertListingStmt.run(
        listing.source,
        String(listing.externalId),
        listing.url,
        listing.title,
        listing.description || '',
        Math.round(listing.price),
        Math.round(listing.initialPrice ?? listing.price),
        listing.mileage ?? null,
        listing.firstRegistration,
        listing.engine || null,
        listing.color || null,
        Number(listing.score ?? 0),
        matchedOptionsJson,
        listing.publishedAt || null,
        nowIso,
        nowIso,
        rawJson
      );

      const listingId = Number(result.lastInsertRowid);
      insertPriceHistoryStmt.run(listingId, Math.round(listing.price), nowIso);
      db.exec('COMMIT');

      return findById(listingId);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  /**
   * Met à jour une annonce connue et ajoute une entrée dans `price_history` si le prix a changé.
   *
   * @param {number} id - Identifiant interne SQLite.
   * @param {object} updates - Champs mis à jour.
   * @param {boolean} [recordPriceChange=false] - Si vrai, insère dans `price_history`.
   * @returns {object} Annonce mise à jour.
   */
  function updateListing(id, updates, recordPriceChange = false) {
    const nowIso = updates.nowIso || new Date().toISOString();
    const matchedOptionsJson = JSON.stringify(updates.matchedOptions || {});
    const rawJson =
      typeof updates.rawJson === 'string'
        ? updates.rawJson
        : JSON.stringify(updates.rawJson || {});

    db.exec('BEGIN');
    try {
      updateListingStmt.run(
        updates.url,
        updates.title,
        updates.description || '',
        Math.round(updates.price),
        updates.mileage ?? null,
        updates.firstRegistration,
        updates.engine || null,
        updates.color || null,
        Number(updates.score ?? 0),
        matchedOptionsJson,
        updates.publishedAt || null,
        nowIso,
        rawJson,
        id
      );

      if (recordPriceChange) {
        insertPriceHistoryStmt.run(id, Math.round(updates.price), nowIso);
      }

      db.exec('COMMIT');
      return findById(id);
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }

  const findByIdStmt = db.prepare('SELECT * FROM listings WHERE id = ?');

  /**
   * Récupère une annonce par son identifiant primaire SQLite.
   *
   * @param {number} id - Clé primaire.
   * @returns {object|null}
   */
  function findById(id) {
    const row = findByIdStmt.get(id);
    if (!row) {
      return null;
    }
    return {
      ...row,
      parsedOptions: parseMatchedOptions(row.matched_options)
    };
  }

  /**
   * Retourne l'historique complet des prix d'une annonce.
   *
   * @param {number} listingId - Identifiant de l'annonce.
   * @returns {Array<object>}
   */
  function getPriceHistory(listingId) {
    return getPriceHistoryStmt.all(listingId);
  }

  /**
   * Calcule la baseline de marché sur les annonces éligibles (respectant tous les critères + budget),
   * ainsi que le compteur d'annonces hors-budget sous surveillance (pour détection de passage < 50 000 €).
   *
   * @param {number} [maxAllowedPriceExclusive=50000] - Plafond strict en euros.
   * @returns {object} Statistiques complètes du marché BMW G23.
   */
  function getMarketBaseline(maxAllowedPriceExclusive = 50000) {
    const allRows = listAllListingsStmt.all().map((row) => ({
      ...row,
      parsedOptions: parseMatchedOptions(row.matched_options)
    }));

    const eligibleRows = allRows.filter((row) => {
      if (typeof row.parsedOptions.eligible === 'boolean') {
        return row.parsedOptions.eligible && row.price < maxAllowedPriceExclusive;
      }
      return row.price < maxAllowedPriceExclusive;
    });

    const overBudgetWatchRows = allRows.filter(
      (row) => row.parsedOptions.overBudgetWatch === true || row.price >= maxAllowedPriceExclusive
    );

    if (eligibleRows.length === 0) {
      return {
        count: 0,
        overBudgetWatchCount: overBudgetWatchRows.length,
        priceDropsCount: Number(countPriceDropsStmt.get()?.count || 0),
        medianPrice: null,
        avgPrice: null,
        minPrice: null,
        maxPrice: null,
        avgMileage: null,
        avgScore: null,
        byEngine: {},
        topDeals: []
      };
    }

    const sortedPrices = eligibleRows.map((r) => r.price).sort((a, b) => a - b);
    const mid = Math.floor(sortedPrices.length / 2);
    const medianPrice =
      sortedPrices.length % 2 === 1
        ? sortedPrices[mid]
        : Math.round((sortedPrices[mid - 1] + sortedPrices[mid]) / 2);

    const sumPrices = sortedPrices.reduce((acc, p) => acc + p, 0);
    const avgPrice = Math.round(sumPrices / sortedPrices.length);

    const rowsWithMileage = eligibleRows.filter(
      (r) => typeof r.mileage === 'number' && r.mileage >= 0
    );
    const avgMileage =
      rowsWithMileage.length > 0
        ? Math.round(
            rowsWithMileage.reduce((acc, r) => acc + r.mileage, 0) / rowsWithMileage.length
          )
        : null;

    const avgScore = Number(
      (
        eligibleRows.reduce((acc, r) => acc + Number(r.score || 0), 0) / eligibleRows.length
      ).toFixed(1)
    );

    const byEngine = {};
    for (const row of eligibleRows) {
      const key = row.engine || 'Non spécifié';
      byEngine[key] = (byEngine[key] || 0) + 1;
    }

    const topDeals = [...eligibleRows]
      .sort((a, b) => b.score - a.score || a.price - b.price)
      .slice(0, 5)
      .map((r) => ({
        id: r.id,
        source: r.source,
        externalId: r.external_id,
        title: r.title,
        price: r.price,
        initialPrice: r.initial_price,
        mileage: r.mileage,
        firstRegistration: r.first_registration,
        engine: r.engine,
        score: r.score,
        url: r.url
      }));

    return {
      count: eligibleRows.length,
      overBudgetWatchCount: overBudgetWatchRows.length,
      priceDropsCount: Number(countPriceDropsStmt.get()?.count || 0),
      medianPrice,
      avgPrice,
      minPrice: sortedPrices[0],
      maxPrice: sortedPrices[sortedPrices.length - 1],
      avgMileage,
      avgScore,
      byEngine,
      topDeals
    };
  }

  /**
   * Retourne toutes les annonces enregistrées avec `parsedOptions` décodé.
   *
   * @returns {Array<object>}
   */
  function getAllListings() {
    return listAllListingsStmt.all().map((row) => ({
      ...row,
      parsedOptions: parseMatchedOptions(row.matched_options)
    }));
  }

  const updateMatchedOptionsStmt = db.prepare(`
    UPDATE listings
    SET matched_options = ?
    WHERE id = ?
  `);

  /**
   * Marque comme indisponibles (`availability: 'unavailable'`) les annonces connues
   * appartenant aux sources ayant répondu avec succès lors du cycle `watch`
   * mais absentes des résultats retournés.
   *
   * @param {object} params
   * @param {Map<string, Set<string>>} params.seenBySource - Clés `external_id` vues par source.
   * @param {string} [params.nowIso] - Horodatage ISO du cycle.
   * @returns {number} Nombre d'annonces nouvellement ou toujours marquées indisponibles.
   */
  function markMissingListings({ seenBySource, nowIso = new Date().toISOString() }) {
    if (!seenBySource || seenBySource.size === 0) {
      return 0;
    }

    const allRows = listAllListingsStmt.all();
    let markedCount = 0;

    db.exec('BEGIN');
    try {
      for (const row of allRows) {
        const seenIds = seenBySource.get(row.source);
        if (!seenIds) {
          // Source non interrogée ou en erreur pendant ce cycle : on ne touche pas à ses annonces.
          continue;
        }
        if (seenIds.has(String(row.external_id))) {
          continue;
        }
        const opts = parseMatchedOptions(row.matched_options);
        const nextMissingRuns = Number(opts.missingRuns || 0) + 1;
        const updatedOpts = {
          ...opts,
          availability: 'unavailable',
          missingRuns: nextMissingRuns,
          inactiveSince: opts.inactiveSince || nowIso
        };
        updateMatchedOptionsStmt.run(JSON.stringify(updatedOpts), row.id);
        markedCount += 1;
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    return markedCount;
  }

  return {
    findByExternalId,
    findById,
    getAllListings,
    insertListing,
    updateListing,
    markMissingListings,
    getPriceHistory,
    getMarketBaseline
  };
}
