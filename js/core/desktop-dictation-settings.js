export const DESKTOP_DICTATION_DEFAULTS = Object.freeze({
  enabled: false,
  startPhrase: 'Start dictation',
  stopPhrase: 'Copy dictation',
  languageHints: 'en,no',
  startChime: false,
});

const languageOptions = new Set(['en,no', 'en', 'no', '']);

export function sanitizeDesktopDictationConfig(config) {
  const phrase = (value, fallback) => typeof value === 'string' ? value.trim().slice(0, 60) || fallback : fallback;
  return {
    enabled: config?.enabled === true,
    startPhrase: phrase(config?.startPhrase, DESKTOP_DICTATION_DEFAULTS.startPhrase),
    stopPhrase: phrase(config?.stopPhrase, DESKTOP_DICTATION_DEFAULTS.stopPhrase),
    languageHints: languageOptions.has(config?.languageHints) ? config.languageHints : DESKTOP_DICTATION_DEFAULTS.languageHints,
    startChime: config?.startChime === true,
  };
}
