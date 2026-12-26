const LEVELS = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100
};

/**
 * Crée un logger léger compatible journald / cron sur VPS Linux.
 *
 * @param {string} [defaultLevel] - Niveau minimal de log (`debug`, `info`, `warn`, `error`).
 * @returns {object} Instance de logger.
 */
export function createLogger(defaultLevel) {
  const getThreshold = () => {
    const envLevel = (defaultLevel || process.env.LOG_LEVEL || 'info').toLowerCase();
    return LEVELS[envLevel] ?? LEVELS.info;
  };

  const write = (level, message, meta) => {
    if (LEVELS[level] < getThreshold()) {
      return;
    }
    const timestamp = new Date().toISOString();
    const prefix = `[${timestamp}] [${level.toUpperCase()}]`;
    const suffix = meta !== undefined ? ` ${JSON.stringify(meta)}` : '';
    const line = `${prefix} ${message}${suffix}`;

    if (level === 'error' || level === 'warn') {
      console.error(line);
    } else {
      console.log(line);
    }
  };

  return {
    debug: (msg, meta) => write('debug', msg, meta),
    info: (msg, meta) => write('info', msg, meta),
    warn: (msg, meta) => write('warn', msg, meta),
    error: (msg, meta) => write('error', msg, meta)
  };
}

export const logger = createLogger();
