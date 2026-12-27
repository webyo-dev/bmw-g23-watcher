import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { openDatabase } from '../src/db/database.js';
import { createListingsRepository } from '../src/db/listings-repo.js';
import {
  applyDeterministicFilter,
  normalizeFirstRegistration
} from '../src/filters/deterministic-filter.js';
import { applyLlmSemanticFilter } from '../src/filters/llm-filter.js';
import { createMockProvider } from '../src/providers/mock-provider.js';
import { runIngestionCycle } from '../src/watcher-service.js';
import { dispatchAlert } from '../src/notifiers/index.js';
import { fetchWithRetry } from '../src/utils/http.js';

const rawSearchConfig = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'config/search.json'), 'utf8')
);
const searchConfig = {
  ...rawSearchConfig,
  target: {
    ...rawSearchConfig.target,
    minFirstRegistration: '2023-10',
    lciConfirmedFrom: '2023-10'
  },
  budget: {
    ...rawSearchConfig.budget,
    maxPriceExclusive: 50000,
    priceToleranceEur: 0
  }
};

test('normalizeFirstRegistration gère plusieurs formats de date', () => {
  assert.equal(normalizeFirstRegistration('2023-10'), '2023-10');
  assert.equal(normalizeFirstRegistration('2024-02-15'), '2024-02');
  assert.equal(normalizeFirstRegistration('11/2023'), '2023-11');
  assert.equal(normalizeFirstRegistration('15/12/2023'), '2023-12');
  assert.equal(normalizeFirstRegistration(null, 2024), '2024-01');
  assert.equal(normalizeFirstRegistration(''), null);
});

test('applyDeterministicFilter valide une G23 conforme et accepte "coupe-vent"', () => {
  const valid = {
    title: 'BMW Série 4 Cabriolet (G23) 420i Pack M Sport',
    description:
      'Saphirschwarz métallisé, BMW Curved Display iDrive 8.5, filet coupe-vent, chauffe-nuque.',
    price: 48900,
    mileage: 21000,
    firstRegistration: '2023-10',
    color: 'Noir Saphir',
    trim: 'M Sport'
  };

  const result = applyDeterministicFilter(valid, searchConfig);
  assert.equal(result.passed, true);
  assert.equal(result.isVehicleEligible, true);
  assert.equal(result.extracted.engine, '420i');
  assert.equal(result.extracted.curvedDisplayMentioned, true);
  assert.ok(result.extracted.desirableOptions.includes('Filet anti-remous'));
});

test('applyDeterministicFilter rejette strictement les faux positifs critiques', () => {
  const cases = [
    {
      name: 'Coupé G22',
      listing: {
        title: 'BMW Série 4 Coupé G22 420i M Sport Noir',
        description: 'Curved Display iDrive 8.5',
        price: 45000,
        firstRegistration: '2024-01',
        color: 'Noir'
      }
    },
    {
      name: 'Gran Coupé G26',
      listing: {
        title: 'BMW Série 4 Gran Coupé G26 420d M Sport Noir',
        description: 'Curved Display',
        price: 44000,
        firstRegistration: '2024-02',
        color: 'Noir'
      }
    },
    {
      name: 'Ancienne génération F33',
      listing: {
        title: 'BMW Série 4 Cabriolet F33 430i M Sport Noir',
        description: 'Toit rigide',
        price: 35000,
        firstRegistration: '2020-05',
        color: 'Noir'
      }
    },
    {
      name: 'Avant octobre 2023 (2023-09)',
      listing: {
        title: 'BMW Série 4 Cabriolet G23 420i M Sport Noir',
        description: 'Très bon état',
        price: 45000,
        firstRegistration: '2023-09',
        color: 'Noir'
      }
    },
    {
      name: 'Stock 2022 immatriculé tardivement avec iDrive 7',
      listing: {
        title: 'BMW Série 4 Cabriolet G23 420i M Sport Noir',
        description: 'Production 2022, système iDrive 7 sans écran incurvé',
        price: 44000,
        firstRegistration: '2023-11',
        color: 'Noir Saphir'
      }
    },
    {
      name: 'Gris Dravitgrau avec piège cuir noir',
      listing: {
        title: 'BMW 420i Cabriolet G23 M Sport Cuir Noir',
        description: 'Couleur Dravitgrau métallisé, intérieur cuir noir et capote noire',
        price: 47000,
        firstRegistration: '2023-12',
        color: ''
      }
    },
    {
      name: 'Tansanitblau (bleu nuit)',
      listing: {
        title: 'BMW 420i Cabriolet G23 M Sport Tansanitblau',
        description: 'Sellerie cuir noir, Curved Display',
        price: 47500,
        firstRegistration: '2024-01',
        color: 'Tansanitblau'
      }
    },
    {
      name: 'Carbonschwarz (reflets bleus)',
      listing: {
        title: 'BMW 420i Cabriolet G23 M Sport Carbonschwarz',
        description: 'Curved Display iDrive 8',
        price: 47500,
        firstRegistration: '2024-01',
        color: 'Carbonschwarz'
      }
    },
    {
      name: 'Finition Lounge avec volant M seul',
      listing: {
        title: 'BMW 420i Cabriolet G23 Noir',
        description: 'Finition Lounge avec volant M Sport et jantes M',
        price: 43000,
        firstRegistration: '2023-12',
        color: 'Noir'
      }
    },
    {
      name: 'Prix exactement 50 000 € (strict < 50 000 €)',
      listing: {
        title: 'BMW 420i Cabriolet G23 Pack M Sport Noir',
        description: 'Curved Display OS 8.5',
        price: 50000,
        firstRegistration: '2024-01',
        color: 'Saphirschwarz'
      }
    }
  ];

  for (const tc of cases) {
    const res = applyDeterministicFilter(tc.listing, searchConfig);
    assert.equal(res.passed, false, `Aurait dû rejeter : ${tc.name}`);
  }
});

test('applyDeterministicFilter place une G23 à 50 500 € en surveillance hors-budget', () => {
  const listing = {
    title: 'BMW Série 4 Cabriolet G23 420d Pack M Sport Saphirschwarz',
    description: 'Curved Display OS 8.5, Harman Kardon',
    price: 50500,
    mileage: 18000,
    firstRegistration: '2023-12',
    color: 'Saphirschwarz'
  };

  const res = applyDeterministicFilter(listing, searchConfig);
  assert.equal(res.passed, false);
  assert.equal(res.isVehicleEligible, true);
  assert.equal(res.shouldWatchOverBudget, true);
});

test('applyLlmSemanticFilter rejette une annonce lorsque le LLM invalide un critère', async () => {
  const listing = {
    title: 'BMW 420i Cabriolet G23 M Sport Noir',
    description: 'Annonce ambiguë sans mention claire du cockpit ni de la teinte',
    price: 47000,
    mileage: 22000,
    firstRegistration: '2023-10'
  };
  const deterministic = applyDeterministicFilter(
    { ...listing, color: 'Noir' },
    searchConfig
  );

  const mockFetch = async () => ({
    ok: true,
    json: async () => ({
      choices: [
        {
          message: {
            content: JSON.stringify({
              hasCurvedDisplay: false,
              hasTrueMSportPackage: true,
              hasBlackExterior: true,
              llmScore: 4,
              summary: 'Ancien iDrive 7 suspecté (châssis produit avant la bascule OS 8).'
            })
          }
        }
      ]
    })
  });

  const verdict = await applyLlmSemanticFilter(listing, deterministic, {
    enabled: true,
    apiKey: 'test-key',
    fetchImpl: mockFetch
  });

  assert.equal(verdict.approved, false);
  assert.equal(verdict.hasCurvedDisplay, false);
  assert.equal(verdict.llmScore, 4);
});

test('Cycle complet backfill (idempotent) puis watch (nouvelle, baisse, cas bonus < 50k€)', async () => {
  const db = openDatabase(':memory:');
  const repo = createListingsRepository(db);

  try {
    const backfillProvider = createMockProvider({ pageSize: 4, pageDelayMs: 0 });
    const firstBackfill = await runIngestionCycle({
      mode: 'backfill',
      months: 6,
      providers: [backfillProvider],
      repo,
      searchConfig,
      llmOptions: { enabled: false },
      notifierOptions: { silentIfUnconfigured: true }
    });

    assert.equal(firstBackfill.inserted, 4);
    assert.equal(firstBackfill.watchedOverBudget, 2); // 50 500 € et 51 900 €
    assert.equal(firstBackfill.alertsSent, 0);
    assert.equal(firstBackfill.baseline.count, 4);
    assert.equal(firstBackfill.baseline.medianPrice, 48700); // médiane(46900, 48500, 48900, 49490)

    // Relance idempotente du backfill : aucun doublon
    const secondBackfill = await runIngestionCycle({
      mode: 'backfill',
      months: 6,
      providers: [backfillProvider],
      repo,
      searchConfig,
      llmOptions: { enabled: false },
      notifierOptions: { silentIfUnconfigured: true }
    });

    assert.equal(secondBackfill.inserted, 0);
    assert.equal(secondBackfill.baseline.count, 4);

    // Cycle watch temps réel
    const watchProvider = createMockProvider({ pageSize: 3, pageDelayMs: 0 });
    const watchReport = await runIngestionCycle({
      mode: 'watch',
      providers: [watchProvider],
      repo,
      searchConfig,
      llmOptions: { enabled: false },
      notifierOptions: { silentIfUnconfigured: true }
    });

    assert.equal(watchReport.alertsSent, 3);
    const alertTypes = watchReport.alerts.map((a) => a.type).sort();
    assert.deepEqual(alertTypes, ['new_listing', 'price_drop', 'threshold_crossed']);

    // Vérification de l'historisation dans price_history pour la baisse de prix LC-G23-1001
    const dropped = repo.findByExternalId('lacentrale', 'LC-G23-1001');
    assert.equal(dropped.price, 47400);
    assert.equal(dropped.initial_price, 48500);
    assert.deepEqual(
      repo.getPriceHistory(dropped.id).map((h) => h.price),
      [48500, 47400]
    );

    // Vérification de l'historisation pour le cas bonus 50 500 € -> 49 200 €
    const crossed = repo.findByExternalId('lacentrale', 'LC-G23-50500');
    assert.equal(crossed.price, 49200);
    assert.equal(crossed.initial_price, 50500);
    assert.deepEqual(
      repo.getPriceHistory(crossed.id).map((h) => h.price),
      [50500, 49200]
    );
  } finally {
    db.close();
  }
});

test('dispatchAlert envoie vers Discord, Telegram et ntfy avec payloads valides', async () => {
  const calls = [];
  const mockFetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: true, json: async () => ({ ok: true }) };
  };

  const event = {
    type: 'threshold_crossed',
    listing: {
      source: 'lacentrale',
      title: 'BMW 420d Cabriolet G23 M Sport Noir',
      price: 49200,
      mileage: 18200,
      firstRegistration: '2023-12',
      engine: '420d',
      score: 8.6,
      url: 'https://www.lacentrale.fr/auto-occasion-annonce-LC50500.html'
    },
    previousPrice: 50500,
    priceDeltaEur: 500,
    priceDeltaPct: 1.0,
    medianPrice: 48700,
    curvedDisplayStatus: 'Confirmé (mention explicite OS 8/8.5)',
    mSportStatus: 'Validé (Pack M Sport détecté)',
    summary: 'Passage sous le seuil des 50 000 €.'
  };

  const result = await dispatchAlert(event, {
    fetchImpl: mockFetch,
    channelOptions: {
      discord: { webhookUrl: 'https://discord.com/api/webhooks/test' },
      telegram: { botToken: '123:abc', chatId: '99999' },
      ntfy: { serverUrl: 'https://ntfy.local', topic: 'bmw-g23', accessToken: 'tok' }
    }
  });

  assert.equal(result.anyExternalSent, true);
  assert.equal(calls.length, 3);

  const discordPayload = JSON.parse(calls[0].init.body);
  assert.ok(discordPayload.embeds[0].title.includes('Passage sous 50 000 €'));

  const telegramPayload = JSON.parse(calls[1].init.body);
  assert.equal(telegramPayload.chat_id, '99999');
  assert.equal(telegramPayload.parse_mode, 'HTML');

  assert.equal(calls[2].url, 'https://ntfy.local/bmw-g23');
  assert.ok(calls[2].init.headers.Title.startsWith('=?UTF-8?B?'));
});

test('fetchWithRetry réessaie après un HTTP 429', async () => {
  let attempts = 0;
  const mockFetch = async () => {
    attempts += 1;
    if (attempts === 1) {
      return {
        ok: false,
        status: 429,
        headers: { get: () => '0' },
        text: async () => 'Too Many Requests'
      };
    }
    return { ok: true, status: 200, json: async () => ({ ok: true }) };
  };

  const res = await fetchWithRetry(
    'https://example.invalid/api',
    {},
    { maxRetries: 2, baseDelayMs: 5, fetchImpl: mockFetch }
  );
  assert.equal(res.status, 200);
  assert.equal(attempts, 2);
});
