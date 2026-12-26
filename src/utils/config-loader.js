import fs from 'node:fs';
import path from 'node:path';

/**
 * Charge les variables d'environnement depuis un fichier `.env` s'il existe,
 * sans écraser les variables déjà définies dans `process.env`.
 *
 * @param {string} [envFilePath='.env'] - Chemin vers le fichier `.env`.
 */
export function loadDotEnv(envFilePath = '.env') {
  const resolvedPath = path.resolve(process.cwd(), envFilePath);
  if (!fs.existsSync(resolvedPath)) {
    return;
  }

  const content = fs.readFileSync(resolvedPath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const separatorIndex = line.indexOf('=');
    if (separatorIndex === -1) {
      continue;
    }
    const key = line.slice(0, separatorIndex).trim();
    let value = line.slice(separatorIndex + 1).trim();

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }

    if (key && process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

/**
 * Charge et valide la configuration de recherche JSON (`config/search.json`).
 *
 * @param {string} [customPath] - Chemin personnalisé vers le fichier JSON.
 * @returns {object} Configuration de recherche parsée.
 */
export function loadSearchConfig(customPath) {
  const targetPath = path.resolve(
    process.cwd(),
    customPath || process.env.SEARCH_CONFIG_PATH || './config/search.json'
  );

  if (!fs.existsSync(targetPath)) {
    throw new Error(`Fichier de configuration introuvable : ${targetPath}`);
  }

  const rawContent = fs.readFileSync(targetPath, 'utf8');
  return JSON.parse(rawContent);
}
