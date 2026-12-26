# BMW Série 4 Cabriolet (G23) Watcher

Outil de veille automobile ultra-ciblé en **Node.js v22+ (ESM, zéro dépendance npm externe)** conçu pour tourner sur un VPS Linux (OVH) avec une base **SQLite native (`node:sqlite`)**, un **provider pattern anti-bot**, une **double passe de filtrage (déterministe + LLM optionnel)** et des alertes temps réel (**Discord, Telegram, ntfy**).

---

## 1. Critères de recherche préconfigurés (`config/search.json`)

| Critère | Règle stricte |
| --- | --- |
| **Modèle** | BMW Série 4 Cabriolet uniquement (châssis `G23`) — exclut `G22` Coupé, `G26` Gran Coupé, `F33`, `M4`, `i4` (tout en protégeant l'expression *coupe-vent*) |
| **1ère MEC** | À partir d'**octobre 2023 (`2023-10`)** minimum pour le *BMW Curved Display (iDrive 8 / 8.5)* |
| **Finition** | **Pack M Sport** uniquement (exclut *Lounge*, *Business*, *Luxury*, *Sport* simple, et les faux positifs « volant M seul ») |
| **Couleur extérieure** | **Noir** uniquement (`Noir`, `Saphirschwarz`, `Black Sapphire`, `Jet Black`, `Schwarz`). Exclut *Dravitgrau*, *Brooklyn Grau*, *Tansanitblau*, *Carbonschwarz*, gris foncé, bleu nuit… |
| **Budget** | **< 50 000 € strict** (`priceToleranceEur: 0` par défaut). Les G23 éligibles affichées entre `50 000 €` et `58 000 €` sont placées en **surveillance silencieuse** pour alerter dès qu'elles passent sous `50 000 €` |

---

## 2. Arborescence du projet

```text
bmw-g23-watcher/
├── config/
│   └── search.json                  # Critères stricts, anti-patterns et pondérations de scoring
├── data/                            # Base SQLite (créée automatiquement)
├── src/
│   ├── index.js                     # Point d'entrée CLI (--backfill, --watch, --stats)
│   ├── watcher-service.js           # Orchestrateur double passe, dédup, prix & alertes
│   ├── db/
│   │   ├── database.js              # Connexion SQLite (WAL) & schéma listings / price_history
│   │   └── listings-repo.js         # CRUD idempotent, historique de prix & baseline marché
│   ├── filters/
│   │   ├── deterministic-filter.js  # Passe 1 : regex & règles strictes
│   │   ├── llm-filter.js            # Passe 2 : analyse sémantique optionnelle (API OpenAI-compat)
│   │   └── scoring.js               # Score /10 vs options cabriolet et prix médian du backfill
│   ├── notifiers/
│   │   ├── formatter.js             # Formatage commun (euros, km, écart médiane)
│   │   ├── discord.js               # Webhook Discord avec embed enrichi
│   │   ├── telegram.js              # Bot API Telegram (HTML)
│   │   ├── ntfy.js                  # Notifications push ntfy (compatible auto-hébergé)
│   │   └── index.js                 # Dispatcher multi-canal + repli console
│   ├── providers/
│   │   ├── base-provider.js         # Normalisation du contrat d'annonce
│   │   ├── mock-provider.js         # Jeu réaliste (vrais matchs + faux positifs + cas bonus 50 500 €)
│   │   ├── apify-provider.js        # Consommation paginée Apify (Actors / Datasets)
│   │   ├── openscraper-provider.js  # API REST tierce type OpenScraper
│   │   ├── webhook-provider.js      # Flux JSON / Webhook alimenté depuis une extension locale
│   │   └── index.js                 # Registre dynamique des providers actifs
│   └── utils/
│       ├── config-loader.js         # Chargement .env et config/search.json
│       ├── http.js                  # fetch avec timeout, HTTP 429 & backoff exponentiel
│       └── logger.js                # Logger horodaté compatible cron / journald
├── tests/
│   └── watcher.test.js              # Tests automatisés (node:test)
├── .env.example
├── .gitignore
├── package.json
└── README.md
```

---

## 3. Installation & Démarrage rapide

**Prérequis :** Node.js **>= 22.5.0** (pour `node:sqlite` intégré, aucune compilation native ni `node_modules` requis).

```bash
cp .env.example .env
```

### Tester immédiatement avec le `mock-provider`
```bash
# 1. Backfill initial sur 6 mois (crée la baseline SQLite sans envoyer d'alertes)
npm run backfill

# 2. Veille temps réel (déclenche 🚨 nouvelle annonce, 📉 baisse de prix, 🎯 passage < 50 000 €)
npm run watch

# 3. Afficher la baseline marché et le Top 5 des opportunités
npm run stats

# 4. Exécuter la suite de tests automatisés
npm test
```

---

## 4. Architecture Anti-Bot (VPS OVH)

Les portails (Leboncoin, La Centrale, AutoScout24, Mobile.de) bloquent les IP de datacenter (OVH) via DataDome/Cloudflare. Cette application **ne lance aucun navigateur headless sur le VPS**. Configurez `ACTIVE_PROVIDERS` dans `.env` :

- `mock` : simulation locale complète (tests et validation de la chaîne).
- `apify` : interroge un Dataset/Actor Apify paginé (`APIFY_API_TOKEN`, `APIFY_DATASET_ID` ou `APIFY_ACTOR_ID`).
- `openscraper` : interroge une API REST tierce (`OPENSCRAPER_API_URL`, `OPENSCRAPER_API_KEY`).
- `webhook` : consomme un flux JSON distant ou un fichier local `./data/webhook-feed.json` alimenté par une extension navigateur tournant sur votre poste résidentiel.

Plusieurs providers peuvent être combinés : `ACTIVE_PROVIDERS=apify,webhook`.

---

## 5. Filtre sémantique LLM (optionnel)

Activez la 2ème passe dans `.env` (compatible OpenAI, Mistral, Gemini endpoint OpenAI-compatible) :

```env
LLM_ENABLED=true
LLM_API_URL=https://api.openai.com/v1/chat/completions
LLM_API_KEY=sk-...
LLM_MODEL=gpt-4o-mini
LLM_MIN_SCORE=6
```

Le LLM vérifie sur la description libre :
1. La présence réelle du **BMW Curved Display (iDrive 8 / 8.5)** (détection des stocks 2022 immatriculés tardivement).
2. Un vrai **Pack M Sport** (et non un simple volant M).
3. Une peinture **extérieure noire** (et non un intérieur cuir noir uniquement).

En cas d'indisponibilité transitoire de l'API LLM, l'outil bascule de façon résiliente sur la passe déterministe sans interrompre la veille.

---

## 6. Alertes temps réel (Discord, Telegram, ntfy)

Configurez un ou plusieurs canaux dans `.env` :

- **Discord :** `DISCORD_WEBHOOK_URL` (embed enrichi avec couleur par type d'alerte).
- **Telegram :** `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`.
- **ntfy :** `NTFY_SERVER_URL` (ex: `https://ntfy.sh` ou votre instance auto-hébergée) + `NTFY_TOPIC` (+ `NTFY_ACCESS_TOKEN` optionnel).

Types d'alertes :
- `🚨 Nouvelle annonce` : G23 conforme `< 50 000 €` jamais vue auparavant.
- `📉 Baisse de prix` : baisse `>= 500 €` (`minPriceDropAlertEur`) sur une annonce suivie, historisée dans `price_history`.
- `🎯 Passage sous 50 000 €` : annonce éligible initialement suivie à `>= 50 000 €` (ex: `50 500 €`) qui passe sous la barre des `50 000 €`.

---

## 7. Déploiement `crontab` sur VPS Linux (OVH)

Exécutez d'abord le backfill initial une seule fois :
```bash
cd /opt/bmw-g23-watcher && npm run backfill
```

Puis éditez la crontab (`crontab -e`) pour une veille toutes les **10 minutes en journée (8h–22h)** et **1 fois par heure la nuit (23h–7h)**, protégée contre les exécutions simultanées via `flock` :

```cron
SHELL=/bin/bash
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# Veille BMW G23 — toutes les 10 min en journée (08h00 -> 22h50)
*/10 8-22 * * * cd /opt/bmw-g23-watcher && /usr/bin/flock -n /tmp/bmw-g23-watch.lock /usr/bin/npm run watch >> /var/log/bmw-g23-watcher.log 2>&1

# Veille BMW G23 — 1 fois par heure la nuit (23h00 -> 07h00)
0 0-7,23 * * * cd /opt/bmw-g23-watcher && /usr/bin/flock -n /tmp/bmw-g23-watch.lock /usr/bin/npm run watch >> /var/log/bmw-g23-watcher.log 2>&1

# (Optionnel) Récapitulatif hebdomadaire des stats de marché le dimanche à 18h
0 18 * * 0 cd /opt/bmw-g23-watcher && /usr/bin/npm run stats >> /var/log/bmw-g23-watcher.log 2>&1
```

---

## 8. Modèle de données SQLite

- **`listings`** : `id`, `source`, `external_id` (`UNIQUE(source, external_id)`), `url`, `title`, `description`, `price`, `initial_price`, `mileage`, `first_registration`, `engine`, `color`, `score`, `matched_options`, `published_at`, `first_seen_at`, `last_seen_at`, `raw_json`.
- **`price_history`** : `id`, `listing_id` (FK `ON DELETE CASCADE`), `price`, `recorded_at`.
