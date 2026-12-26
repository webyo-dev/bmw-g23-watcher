import { normalizeRawListing } from './base-provider.js';
import { sleep } from '../utils/http.js';

/**
 * Calcule une date ISO dans le passé (en jours) pour simuler un historique réaliste sur 3 à 6 mois.
 *
 * @param {number} daysAgo - Nombre de jours dans le passé.
 * @returns {string} Date ISO 8601.
 */
function isoDaysAgo(daysAgo) {
  return new Date(Date.now() - daysAgo * 24 * 60 * 60 * 1000).toISOString();
}

/**
 * Jeu de données réaliste pour le backfill initial (3 à 6 derniers mois),
 * incluant de vraies BMW Série 4 Cabriolet G23 éligibles ainsi que tous les faux positifs classiques.
 *
 * @returns {Array<object>}
 */
function buildBackfillDataset() {
  return [
    // --- VRAIS POSITIFS (< 50 000 €, G23 Cabriolet, >= 10/2023, Pack M Sport, Noir) ---
    {
      source: 'lacentrale',
      externalId: 'LC-G23-1001',
      url: 'https://www.lacentrale.fr/auto-occasion-annonce-LC1001.html',
      title: 'BMW Série 4 Cabriolet (G23) 420i 184ch M Sport BVA8',
      description:
        'Superbe BMW 420i Cabriolet G23 Pack M Sport complet. Teinte extérieure Saphirschwarz métallisé (475), capote noire. Grand écran incurvé BMW Curved Display iDrive 8, chauffe-nuque Air Collar, filet coupe-vent, sièges chauffants, Park Assist.',
      price: 48500,
      mileage: 24800,
      firstRegistration: '2023-11',
      engine: '420i',
      color: 'Noir Saphir (Saphirschwarz)',
      trim: 'M Sport',
      publishedAt: isoDaysAgo(140)
    },
    {
      source: 'autoscout24',
      externalId: 'AS24-G23-1002',
      url: 'https://www.autoscout24.fr/offres/bmw-420d-cabriolet-g23-msport-1002',
      title: 'BMW 420d Cabriolet G23 190ch Pack M Sport Pro - Curved Display',
      description:
        '1ère main concession BMW. Pack M Sport Pro avec freins M Sport rouges et Shadow Line étendu. Peinture Black Sapphire Metallic, BMW Live Cockpit Navigation Pro avec dalle incurvée OS 8.5, son Harman Kardon, accès confort, caméra 360.',
      price: 48900,
      mileage: 29500,
      firstRegistration: '2024-01',
      engine: '420d',
      color: 'Black Sapphire',
      trim: 'Pack M Sport Pro',
      publishedAt: isoDaysAgo(95)
    },
    {
      source: 'mobilede',
      externalId: 'MOB-G23-1003',
      url: 'https://suchen.mobile.de/fahrzeuge/details.html?id=1003',
      title: 'BMW 430i Cabrio G23 M-Sportpaket Saphirschwarz HUD Windschott',
      description:
        'Deutsches Fahrzeug, unfallfrei. BMW G23 430i Cabriolet 245 PS, M-Sportpaket, Außenfarbe Saphirschwarz Metallic, Curved Display iDrive 8, Head-Up Display (HUD), Nackenwärmer, Windschott, Harman Kardon Surround.',
      price: 49490,
      mileage: 31200,
      firstRegistration: '2023-10',
      engine: '430i',
      color: 'Saphirschwarz',
      trim: 'M-Sport',
      publishedAt: isoDaysAgo(60)
    },
    {
      source: 'leboncoin',
      externalId: 'LBC-G23-1004',
      url: 'https://www.leboncoin.fr/ad/voitures/2850001004',
      title: 'BMW Série 4 Cabriolet 420i M Sport Noir - 11/2023 - Garantie BMW',
      description:
        'Vends BMW Série 4 Cabriolet châssis G23 finition M Sport, carrosserie Noire vernie (Jet Black), double écran incurvé Curved Display OS 8, sièges chauffants, filet anti-remous, entretien exclusif BMW.',
      price: 46900,
      mileage: 19500,
      firstRegistration: '2024-02',
      engine: '420i',
      color: 'Noir',
      trim: 'M Sport',
      publishedAt: isoDaysAgo(25)
    },

    // --- CAS BONUS : G23 parfaite mais initialement à 50 500 € (ignorée par < 50 000 € au backfill, sous surveillance) ---
    {
      source: 'lacentrale',
      externalId: 'LC-G23-50500',
      url: 'https://www.lacentrale.fr/auto-occasion-annonce-LC50500.html',
      title: 'BMW Série 4 Cabriolet G23 420d 190ch Pack M Sport Saphirschwarz',
      description:
        'Magnifique G23 Cabriolet 420d M Sport, peinture Noir Saphir métallisé, BMW Curved Display iDrive 8.5, affichage tête haute HUD, chauffe-nuque, Harman Kardon, filet coupe-vent.',
      price: 50500,
      mileage: 18200,
      firstRegistration: '2023-12',
      engine: '420d',
      color: 'Saphirschwarz',
      trim: 'Pack M Sport',
      publishedAt: isoDaysAgo(18)
    },

    // --- FAUX POSITIF 1 : G22 Coupé (doit être rejeté) ---
    {
      source: 'leboncoin',
      externalId: 'LBC-FP-G22-COUPE',
      url: 'https://www.leboncoin.fr/ad/voitures/2850002001',
      title: 'BMW Série 4 Coupé G22 420i 184ch Pack M Sport Noir Saphir',
      description:
        'BMW Série 4 Coupé G22 finition M Sport, Saphirschwarz, BMW Curved Display iDrive 8.5, toit ouvrant, Harman Kardon.',
      price: 45900,
      mileage: 21000,
      firstRegistration: '2023-11',
      engine: '420i',
      color: 'Noir Saphir',
      trim: 'Pack M Sport',
      publishedAt: isoDaysAgo(40)
    },

    // --- FAUX POSITIF 2 : G26 Gran Coupé (doit être rejeté) ---
    {
      source: 'lacentrale',
      externalId: 'LC-FP-G26-GC',
      url: 'https://www.lacentrale.fr/auto-occasion-annonce-LC2002.html',
      title: 'BMW Série 4 Gran Coupé G26 420d M Sport Noir',
      description: '5 portes hayon, Pack M Sport, Curved Display, peinture noire.',
      price: 44800,
      mileage: 27000,
      firstRegistration: '2024-01',
      engine: '420d',
      color: 'Noir',
      trim: 'M Sport',
      publishedAt: isoDaysAgo(50)
    },

    // --- FAUX POSITIF 3 : G23 sans Curved Display (MEC avant octobre 2023) ---
    {
      source: 'autoscout24',
      externalId: 'AS24-FP-PRE-OCT2023',
      url: 'https://www.autoscout24.fr/offres/bmw-420i-cabriolet-2022-msport-2003',
      title: 'BMW Série 4 Cabriolet G23 420i Pack M Sport Saphirschwarz',
      description:
        'Très belle G23 Cabriolet M Sport noire, Live Cockpit Navigation Pro iDrive 7 avec compteurs numériques classiques.',
      price: 43900,
      mileage: 34000,
      firstRegistration: '2023-04',
      engine: '420i',
      color: 'Saphirschwarz',
      trim: 'Pack M Sport',
      publishedAt: isoDaysAgo(70)
    },

    // --- FAUX POSITIF 4 : G23 immatriculée tardivement en 10/2023 mais stock 2022 sans Curved Display ---
    {
      source: 'autoscout24',
      externalId: 'AS24-FP-LATE-REG-ID7',
      url: 'https://www.autoscout24.fr/offres/bmw-420i-cabriolet-stock2022-2004',
      title: 'BMW Série 4 Cabriolet G23 420i M Sport Noir Saphir',
      description:
        'Véhicule de direction production 2022 immatriculé fin 2023, système iDrive 7 sans écran incurvé, Pack M Sport complet.',
      price: 44500,
      mileage: 16000,
      firstRegistration: '2023-10',
      engine: '420i',
      color: 'Noir Saphir',
      trim: 'M Sport',
      publishedAt: isoDaysAgo(35)
    },

    // --- FAUX POSITIF 5 : Grise Dravitgrau avec piège "intérieur cuir noir & capote noire" ---
    {
      source: 'mobilede',
      externalId: 'MOB-FP-DRAVITGRAU',
      url: 'https://suchen.mobile.de/fahrzeuge/details.html?id=2005',
      title: 'BMW 420i Cabriolet G23 M Sport Curved Display - Cuir Noir',
      description:
        'Teinte BMW Individual Dravitgrau métallisé (gris foncé), intérieur cuir Vernasca Noir avec surpiqûres et capote noire, Pack M Sport, Curved Display OS 8.5.',
      price: 47900,
      mileage: 22000,
      firstRegistration: '2023-12',
      engine: '420i',
      color: 'Dravitgrau',
      trim: 'M Sport',
      publishedAt: isoDaysAgo(30)
    },

    // --- FAUX POSITIF 6 : Hors budget à 51 900 € (doit être ignorée des alertes) ---
    {
      source: 'lacentrale',
      externalId: 'LC-FP-51900',
      url: 'https://www.lacentrale.fr/auto-occasion-annonce-LC2006.html',
      title: 'BMW Série 4 Cabriolet G23 430i 245ch Pack M Sport Pro Saphirschwarz',
      description:
        'État neuf, Noir Saphir, Curved Display OS 8.5, Pack M Sport Pro, Harman Kardon, HUD, chauffe-nuque.',
      price: 51900,
      mileage: 12000,
      firstRegistration: '2024-04',
      engine: '430i',
      color: 'Saphirschwarz',
      trim: 'Pack M Sport Pro',
      publishedAt: isoDaysAgo(12)
    },

    // --- FAUX POSITIF 7 : Finition Lounge avec seulement "Volant M Sport" ---
    {
      source: 'leboncoin',
      externalId: 'LBC-FP-LOUNGE-VOLANT-M',
      url: 'https://www.leboncoin.fr/ad/voitures/2850002007',
      title: 'BMW 420i Cabriolet G23 Noir Saphir - Curved Display',
      description:
        'Finition Lounge très propre, carrosserie Noir Saphir, option volant M Sport en cuir et jantes M 18 pouces, grand écran incurvé iDrive 8.',
      price: 43500,
      mileage: 28000,
      firstRegistration: '2023-11',
      engine: '420i',
      color: 'Noir Saphir',
      trim: 'Lounge',
      publishedAt: isoDaysAgo(20)
    },

    // --- FAUX POSITIF 8 : Ancienne génération F33 ---
    {
      source: 'leboncoin',
      externalId: 'LBC-FP-F33',
      url: 'https://www.leboncoin.fr/ad/voitures/2850002008',
      title: 'BMW Série 4 Cabriolet F33 430i M Sport Noir Saphir',
      description: 'Toit rigide rétractable F33, Pack M Sport, Noir Saphir.',
      price: 34900,
      mileage: 52000,
      firstRegistration: '2020-06',
      engine: '430i',
      color: 'Noir Saphir',
      trim: 'M Sport',
      publishedAt: isoDaysAgo(100)
    }
  ];
}

/**
 * Jeu de données pour le mode veille temps réel (`npm run watch`), illustrant :
 * 1. Une nouvelle pépite inédite (< 50 000 €) -> Alerte 🚨 Nouvelle annonce
 * 2. Une baisse de prix >= 500 € sur LC-G23-1001 (48 500 € -> 47 400 €) -> Alerte 📉 Baisse de prix
 * 3. Le cas bonus : LC-G23-50500 (initialement à 50 500 €) qui passe à 49 200 € -> Alerte 🎯 Passage < 50 000 €
 * 4. Une annonce déjà connue sans changement de prix (LBC-G23-1004) -> Ignorée (idempotence)
 * 5. Un faux positif récent (Tansanitblau + 50 000 € pile) -> Rejeté
 *
 * @returns {Array<object>}
 */
function buildWatchDataset() {
  return [
    // 1. Nouvelle annonce pépite
    {
      source: 'autoscout24',
      externalId: 'AS24-G23-NEW-9001',
      url: 'https://www.autoscout24.fr/offres/bmw-430i-cabriolet-g23-msport-pro-9001',
      title: 'BMW Série 4 Cabriolet (G23) 430i 245ch Pack M Sport Pro Saphirschwarz',
      description:
        'Opportunité rare : BMW G23 430i Cabriolet Pack M Sport Pro, peinture extérieure Saphirschwarz métallisé, BMW Curved Display OS 8.5, chauffe-nuque Air Collar, Harman Kardon, HUD affichage tête haute, caméra 360, filet coupe-vent.',
      price: 46800,
      mileage: 14800,
      firstRegistration: '2024-03',
      engine: '430i',
      color: 'Saphirschwarz',
      trim: 'Pack M Sport Pro',
      publishedAt: new Date().toISOString()
    },

    // 2. Baisse de prix franche (-1 100 €) sur une annonce déjà connue du backfill
    {
      source: 'lacentrale',
      externalId: 'LC-G23-1001',
      url: 'https://www.lacentrale.fr/auto-occasion-annonce-LC1001.html',
      title: 'BMW Série 4 Cabriolet (G23) 420i 184ch M Sport BVA8',
      description:
        'Superbe BMW 420i Cabriolet G23 Pack M Sport complet. Teinte extérieure Saphirschwarz métallisé (475), capote noire. Grand écran incurvé BMW Curved Display iDrive 8, chauffe-nuque Air Collar, filet coupe-vent, sièges chauffants, Park Assist.',
      price: 47400,
      mileage: 24800,
      firstRegistration: '2023-11',
      engine: '420i',
      color: 'Noir Saphir (Saphirschwarz)',
      trim: 'M Sport',
      publishedAt: isoDaysAgo(140)
    },

    // 3. CAS BONUS : Annonce initialement à 50 500 € qui passe sous la barre des 50 000 € (49 200 €)
    {
      source: 'lacentrale',
      externalId: 'LC-G23-50500',
      url: 'https://www.lacentrale.fr/auto-occasion-annonce-LC50500.html',
      title: 'BMW Série 4 Cabriolet G23 420d 190ch Pack M Sport Saphirschwarz',
      description:
        'Magnifique G23 Cabriolet 420d M Sport, peinture Noir Saphir métallisé, BMW Curved Display iDrive 8.5, affichage tête haute HUD, chauffe-nuque, Harman Kardon, filet coupe-vent.',
      price: 49200,
      mileage: 18200,
      firstRegistration: '2023-12',
      engine: '420d',
      color: 'Saphirschwarz',
      trim: 'Pack M Sport',
      publishedAt: isoDaysAgo(18)
    },

    // 4. Annonce inchangée (aucune alerte en doublon)
    {
      source: 'leboncoin',
      externalId: 'LBC-G23-1004',
      url: 'https://www.leboncoin.fr/ad/voitures/2850001004',
      title: 'BMW Série 4 Cabriolet 420i M Sport Noir - 11/2023 - Garantie BMW',
      description:
        'Vends BMW Série 4 Cabriolet châssis G23 finition M Sport, carrosserie Noire vernie (Jet Black), double écran incurvé Curved Display OS 8, sièges chauffants, filet anti-remous, entretien exclusif BMW.',
      price: 46900,
      mileage: 19500,
      firstRegistration: '2024-02',
      engine: '420i',
      color: 'Noir',
      trim: 'M Sport',
      publishedAt: isoDaysAgo(25)
    },

    // 5. Faux positif Bleu Tanzanite
    {
      source: 'mobilede',
      externalId: 'MOB-FP-TANSANIT',
      url: 'https://suchen.mobile.de/fahrzeuge/details.html?id=9005',
      title: 'BMW 420i Cabriolet G23 M-Sport Tansanitblau / Cuir Noir',
      description:
        'Peinture BMW Individual Tansanitblau (bleu nuit métallisé), sellerie cuir noir, Curved Display OS 8.5.',
      price: 47200,
      mileage: 19000,
      firstRegistration: '2024-01',
      engine: '420i',
      color: 'Tansanitblau',
      trim: 'M-Sport',
      publishedAt: new Date().toISOString()
    }
  ];
}

/**
 * Crée un provider simulé réaliste permettant de valider hors-ligne la pagination du backfill,
 * le calcul de baseline SQLite, la veille temps réel, la baisse de prix et le rejet des faux positifs.
 *
 * @param {object} [options={}] - Options optionnelles (injection de données custom pour les tests).
 * @returns {object} Instance de provider conforme au contrat `fetchPages`.
 */
export function createMockProvider(options = {}) {
  const pageSize = options.pageSize ?? 5;
  const pageDelayMs = options.pageDelayMs ?? 15;

  return {
    name: 'mock',

    /**
     * Génère des pages d'annonces normalisées en filtrant sur la fenêtre temporelle en mode backfill.
     *
     * @param {object} params - Paramètres d'ingestion (`mode`, `months`).
     * @yields {{ page: number, totalPages: number, items: Array<object> }}
     */
    async *fetchPages({ mode = 'watch', months = 6 } = {}) {
      const rawDataset =
        options.customItems ??
        (mode === 'backfill' ? buildBackfillDataset() : buildWatchDataset());

      const cutoffTimestamp =
        mode === 'backfill'
          ? Date.now() - Number(months) * 31 * 24 * 60 * 60 * 1000
          : 0;

      const filteredByDate = rawDataset.filter((item) => {
        if (mode !== 'backfill' || !item.publishedAt) {
          return true;
        }
        return new Date(item.publishedAt).getTime() >= cutoffTimestamp;
      });

      const totalPages = Math.max(1, Math.ceil(filteredByDate.length / pageSize));

      for (let pageIndex = 0; pageIndex < totalPages; pageIndex += 1) {
        if (pageDelayMs > 0) {
          await sleep(pageDelayMs);
        }
        const slice = filteredByDate.slice(
          pageIndex * pageSize,
          (pageIndex + 1) * pageSize
        );
        const normalized = slice.map((raw) => normalizeRawListing(raw, 'mock'));
        yield {
          page: pageIndex + 1,
          totalPages,
          items: normalized
        };
      }
    }
  };
}
