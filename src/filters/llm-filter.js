import { fetchWithRetry } from '../utils/http.js';
import { logger } from '../utils/logger.js';

const SYSTEM_PROMPT = `Tu es un expert acheteur BMW spécialisé dans la Série 4 Cabriolet (châssis G23).
Analyse l'annonce fournie et vérifie rigoureusement ces 3 critères éliminatoires :
1. hasCurvedDisplay : Présence réelle du BMW Curved Display (double écran incurvé iDrive 8 ou 8.5). Attention aux véhicules produits en 2022 ou début 2023 immatriculés tardivement avec l'ancien iDrive 7 à casquette. Si la MEC est >= 2023-10 et qu'aucun indice ne suggère iDrive 7 ou un stock 2022, réponds true.
2. hasTrueMSportPackage : Vraie finition / Pack M Sport complet (kit carrosserie aérodynamique M, sellerie/châssis M Sport), et NON une finition Lounge/Luxury/Base équipée seulement d'un volant M ou de jantes M.
3. hasBlackExterior : Carrosserie extérieure réellement NOIRE (Noir, Saphirschwarz, Black Sapphire, Jet Black). Attention au piège classique d'une carrosserie grise (Dravitgrau, Brooklyn Grau) ou bleue (Tansanitblau, Carbonschwarz) avec uniquement "intérieur cuir noir" ou "capote noire".

Réponds EXCLUSIVEMENT avec un objet JSON valide respectant ce schéma exact :
{
  "hasCurvedDisplay": boolean,
  "hasTrueMSportPackage": boolean,
  "hasBlackExterior": boolean,
  "llmScore": number,
  "summary": "Résumé concis en français (max 220 caractères) : points validés + éventuels points à vérifier"
}`;

/**
 * Extrait un objet JSON propre depuis la réponse texte d'un LLM (gère les blocs markdown éventuels).
 *
 * @param {string} content - Contenu brut retourné par le modèle.
 * @returns {object} Objet JSON parsé.
 */
function parseLlmJson(content) {
  const trimmed = String(content || '').trim();
  const withoutFences = trimmed
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  return JSON.parse(withoutFences);
}

/**
 * Exécute la seconde passe de filtrage sémantique par LLM (optionnelle via `.env`).
 *
 * @param {object} listing - Annonce ayant franchi le filtre déterministe.
 * @param {object} deterministicResult - Résultat de la 1ère passe déterministe.
 * @param {object} [options={}] - Options d'exécution et d'injection pour les tests.
 * @param {typeof fetch} [options.fetchImpl] - Implémentation `fetch` injectable.
 * @returns {Promise<object>} Verdict sémantique du LLM.
 */
export async function applyLlmSemanticFilter(listing, deterministicResult, options = {}) {
  const enabled =
    options.enabled ??
    (String(process.env.LLM_ENABLED || 'false').toLowerCase() === 'true');

  if (!enabled) {
    return {
      enabled: false,
      skipped: true,
      approved: true,
      hasCurvedDisplay: true,
      hasTrueMSportPackage: true,
      hasBlackExterior: true,
      llmScore: null,
      summary: deterministicResult.extracted.curvedDisplayMentioned
        ? 'Validation déterministe OK : Curved Display & Pack M Sport explicitement mentionnés.'
        : 'Validation déterministe OK (MEC >= 10/2023) : vérifier visuellement le Curved Display sur photos.'
    };
  }

  const apiKey = options.apiKey ?? process.env.LLM_API_KEY;
  const apiUrl =
    options.apiUrl ??
    process.env.LLM_API_URL ??
    'https://api.openai.com/v1/chat/completions';
  const model = options.model ?? process.env.LLM_MODEL ?? 'gpt-4o-mini';
  const minScore = Number(options.minScore ?? process.env.LLM_MIN_SCORE ?? 6);
  const timeoutMs = Number(options.timeoutMs ?? process.env.LLM_TIMEOUT_MS ?? 12000);

  if (!apiKey) {
    logger.warn('LLM_ENABLED=true mais LLM_API_KEY est vide : bascule en mode déterministe.');
    return {
      enabled: false,
      skipped: true,
      approved: true,
      hasCurvedDisplay: true,
      hasTrueMSportPackage: true,
      hasBlackExterior: true,
      llmScore: null,
      summary: 'LLM non configuré (clé absente) — annonce validée par règles déterministes.'
    };
  }

  const userPayload = {
    title: listing.title,
    priceEur: listing.price,
    mileageKm: listing.mileage,
    firstRegistration: deterministicResult.extracted.normalizedRegistration,
    colorField: listing.color || null,
    engine: deterministicResult.extracted.engine,
    description: listing.description
  };

  try {
    const response = await fetchWithRetry(
      apiUrl,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`
        },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: JSON.stringify(userPayload) }
          ]
        })
      },
      {
        timeoutMs,
        maxRetries: 2,
        fetchImpl: options.fetchImpl
      }
    );

    const data = await response.json();
    const rawContent = data?.choices?.[0]?.message?.content;
    const parsed = parseLlmJson(rawContent);

    const hasCurvedDisplay = Boolean(parsed.hasCurvedDisplay);
    const hasTrueMSportPackage = Boolean(parsed.hasTrueMSportPackage);
    const hasBlackExterior = Boolean(parsed.hasBlackExterior);
    const llmScore = Math.max(0, Math.min(10, Number(parsed.llmScore ?? 7)));
    const approved =
      hasCurvedDisplay &&
      hasTrueMSportPackage &&
      hasBlackExterior &&
      llmScore >= minScore;

    return {
      enabled: true,
      skipped: false,
      approved,
      hasCurvedDisplay,
      hasTrueMSportPackage,
      hasBlackExterior,
      llmScore,
      summary: String(parsed.summary || '').slice(0, 300)
    };
  } catch (error) {
    logger.warn(`Échec de l'analyse LLM, repli résilient sur le filtre déterministe : ${error.message}`);
    return {
      enabled: true,
      skipped: false,
      fallbackOnError: true,
      approved: true,
      hasCurvedDisplay: true,
      hasTrueMSportPackage: true,
      hasBlackExterior: true,
      llmScore: null,
      summary: 'Analyse LLM indisponible temporairement — validée par filtre déterministe.'
    };
  }
}
