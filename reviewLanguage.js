/**
 * Which language a review request (the text message + the branded page) should
 * use for a given client: English ('en') or Spanish ('es').
 *
 * Source of truth is the client's PRIMARY language on the case in Case Tracker
 * (`cases.preferred_language`, "English" | "Spanish"). When that is unavailable
 * we fall back, in order, to an explicit hint (e.g. the language the client was
 * browsing CasePath in), then transcript-based detection, then English.
 */

const SUPABASE_TIMEOUT_MS = Math.max(
  500,
  parseInt(process.env.REVIEW_LANGUAGE_LOOKUP_TIMEOUT_MS || '3000', 10) || 3000
);

/** 'Spanish' | 'spanish' | 'es' | 'es-MX' | 'Español' → 'es'; English variants → 'en'; else ''. */
function normalizeLanguage(value) {
  const s = String(value == null ? '' : value).trim().toLowerCase();
  if (!s) return '';
  if (/^(es|spanish|espa[nñ]ol)([-_].*)?$/.test(s)) return 'es';
  if (/^(en|english|ingl[eé]s)([-_].*)?$/.test(s)) return 'en';
  return '';
}

/** Map an `aggregateLanguages()` result (transcript detection) to 'es' | 'en' | ''. */
function languageFromDetection(agg) {
  if (!agg || !agg.analyzed) return '';
  if (agg.language === 'spanish') return 'es';
  if (agg.language === 'english') return 'en';
  if (agg.language === 'both') return Number(agg.spanishShare) >= 0.5 ? 'es' : 'en';
  return '';
}

function caseTrackerRestConfig() {
  const baseUrl = String(process.env.CASE_TRACKER_SUPABASE_URL || process.env.SUPABASE_URL || '')
    .trim()
    .replace(/\/$/, '');
  const serviceKey = String(
    process.env.CASE_TRACKER_SUPABASE_SECRET_KEY ||
      process.env.SUPABASE_SECRET_KEY ||
      process.env.CASE_TRACKER_SUPABASE_SERVICE_ROLE_KEY ||
      process.env.SUPABASE_SERVICE_ROLE_KEY ||
      ''
  ).trim();
  if (!baseUrl || !serviceKey) return null;
  return {
    baseUrl,
    headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, Accept: 'application/json' },
  };
}

/**
 * Client primary language from Case Tracker for a case number.
 * @returns {Promise<'es'|'en'|''|null>} 'es'/'en' when the case has one set,
 *   '' when the case is missing or has no language, null when it could not be
 *   checked (not configured / network or API error).
 */
async function lookupCaseTrackerLanguage(caseNumber) {
  const cn = String(caseNumber || '').trim();
  if (!cn) return '';
  const cfg = caseTrackerRestConfig();
  if (!cfg) return null;
  try {
    const res = await fetch(
      `${cfg.baseUrl}/rest/v1/cases?case_number=eq.${encodeURIComponent(cn)}&select=preferred_language&limit=1`,
      { headers: cfg.headers, signal: AbortSignal.timeout(SUPABASE_TIMEOUT_MS) }
    );
    if (!res.ok) {
      console.warn(`[review-language] Case Tracker lookup ${res.status} for case ${cn}`);
      return null;
    }
    const rows = await res.json();
    return normalizeLanguage(Array.isArray(rows) && rows[0] ? rows[0].preferred_language : '');
  } catch (err) {
    console.warn(`[review-language] Case Tracker lookup failed for case ${cn}: ${err.message}`);
    return null;
  }
}

/**
 * Decide the review language for a client.
 * @param {{ caseNumber?: string, hint?: string, detected?: string, lookup?: Function }} input
 *   hint = explicit signal such as the CasePath UI language; detected = transcript detection.
 * @returns {Promise<{ language: 'en'|'es', source: string, uncertain: boolean }>}
 *   `uncertain` is true when we fell back to English only because the Case
 *   Tracker could not be checked — callers should not persist that guess.
 */
async function resolveClientLanguage({ caseNumber, hint, detected, lookup = lookupCaseTrackerLanguage } = {}) {
  const fromTracker = await lookup(caseNumber);
  if (fromTracker) return { language: fromTracker, source: 'case_tracker', uncertain: false };

  const fromHint = normalizeLanguage(hint);
  if (fromHint) return { language: fromHint, source: 'hint', uncertain: false };

  const fromDetected = normalizeLanguage(detected);
  if (fromDetected) return { language: fromDetected, source: 'transcripts', uncertain: false };

  return { language: 'en', source: 'default', uncertain: fromTracker === null && Boolean(String(caseNumber || '').trim()) };
}

/**
 * Slack card badge for the client's language: 🇲🇽 Spanish / 🇺🇸 English.
 * Flags are written as code points (regional indicator pairs) so they survive any editor encoding.
 */
function languageBadge(language) {
  if (language === 'es') return '\u{1F1F2}\u{1F1FD} Spanish';
  if (language === 'en') return '\u{1F1FA}\u{1F1F8} English';
  return '';
}

/** Value to store on a review request: '' when the guess is uncertain so it gets re-resolved later. */
function languageToStore(resolved) {
  return resolved && !resolved.uncertain ? resolved.language : '';
}

module.exports = {
  normalizeLanguage,
  languageFromDetection,
  lookupCaseTrackerLanguage,
  resolveClientLanguage,
  languageToStore,
  languageBadge,
};
