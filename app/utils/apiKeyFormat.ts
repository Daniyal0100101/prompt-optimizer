// Google AI Studio issues "AQ." auth keys by default since May 2026; older
// standard keys start with "AIza". The rest is kept loose on purpose, because
// Google does not document an exact length.
const GEMINI_KEY_PATTERN = /^(?:AIza[0-9A-Za-z_-]{20,100}|AQ\.[0-9A-Za-z._-]{20,300})$/;

/** Checks that a key looks like a Gemini API key. It does not contact Google. */
export const isGeminiApiKeyFormat = (key: string): boolean =>
  GEMINI_KEY_PATTERN.test(key);
