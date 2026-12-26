/**
 * Auftrag -> Koerper der Schreibanfragen, samt Pruefung vor dem Senden.
 *
 * Frei von `chrome` und Netz. Popup und Capture-Runner benutzen dieselben
 * Funktionen: was das Popup beanstandet oder als Kuerzung ankuendigt, ist genau
 * das, was der Runner spaeter sendet.
 */

import {
  clampCapturePayload,
  clampResearchPayload,
  clampSourcePayload,
  validateResearchPayload,
  validateSourcePayload,
} from './limits.js';
import { commonSourceFields } from './source-schema.js';
import { isHttpUrl, serverNormalizeUrl } from './url.js';

/** @param {string} mode */
export const wantsResearch = (mode) => mode === 'research' || mode === 'both';
/** @param {string} mode */
export const wantsSource = (mode) => mode === 'source' || mode === 'both';

/** @param {unknown} v */
const hasText = (v) => typeof v === 'string' && v.trim().length > 0;

/**
 * Adresse der erfassten Seite; eine Korrektur im Formular geht vor.
 * @param {import('./config.js').CaptureIntent} intent
 */
function pageUrl(intent) {
  return (intent.source && intent.source.url) || intent.normalizedUrl || intent.url || '';
}

/**
 * Baut den Koerper fuer `POST /capture` — VOLLSTAENDIG.
 *
 * Er trug lange nur die Haelfte der Felder: ohne `csl_type` setzt der Server
 * `website`, und `editors`, `publisher`, `place`, `isbn` und `note` fielen
 * ersatzlos weg. Ein Buch mit ISBN verlor auf dem besseren Weg also Angaben,
 * die der Fallback-Pfad vollstaendig uebertrug.
 *
 * `source` traegt wie in `POST /research` die Herkunfts-URL als String;
 * `url` ist die Adresse, aus der der Server die Quelle bildet.
 *
 * Die bibliografischen Felder stammen aus `commonSourceFields` — derselbe Ort, an
 * dem auch `buildSourcePayload` sie zieht. So kann der bessere Weg nicht das
 * schlechtere Ergebnis liefern.
 *
 * @param {import('./config.js').CaptureIntent} intent
 * @param {{withUrls?: boolean}} [options] kennt der Server `urls[]` (api 21)?
 * @returns {{ payload: Record<string, any>, truncations: import('./limits.js').Truncation[] }}
 */
export function buildCapturePayload(intent, { withUrls = false } = {}) {
  /** @type {Partial<import('./config.js').SourceDraft>} */
  const draft = intent.source || {};
  const url = intent.normalizedUrl || intent.url || '';

  const payload = {
    book_id: intent.bookId,
    mode: intent.mode,
    url: pageUrl(intent),
    title: intent.title,
    body: intent.body,
    kind: intent.kind,
    tags: Array.isArray(intent.tags) ? intent.tags : [],
    source: url,
    ...commonSourceFields(draft),
    ...(withUrls && furtherUrls(intent).length ? { urls: furtherUrls(intent) } : {}),
  };

  return clampCapturePayload(payload, { verbatimBody: isVerbatim(intent) });
}

/**
 * Traegt dieser Auftrag einen wortwoertlichen Fund?
 *
 * Dann darf `body` nicht gekuerzt werden — im Grenzfall wird der Auftrag
 * sichtbar abgelehnt. Siehe CLAUDE.md, „Wortlauttreue".
 *
 * @param {import('./config.js').CaptureIntent} intent
 */
export function isVerbatim(intent) {
  return intent.kind === 'quote';
}

/**
 * Kann dieser Auftrag ueberhaupt ueber `POST /capture` gehen?
 *
 * `/capture` kennt kein `citekey`, und zwar mit Absicht: der Zitierschluessel
 * ist Sache der Autorin oder des Autors, `409 CITEKEY_TAKEN` deckt dort nur
 * den Wettlauf zweier gleichzeitiger Anfragen ab (geklaert am 2026-08-02).
 * Wer einen vergeben hat, nimmt deshalb dauerhaft den Fallback-Pfad — dort
 * nimmt `POST /sources` ihn an. Ihn auf dem Ein-Request-Pfad einfach
 * mitzuschicken waere ein erfundenes Feld; ihn wegzulassen waere stiller
 * Datenverlust.
 *
 * Dasselbe gilt fuer weitere Verweise am Fundstueck (PDF, Wikipedia-Permalink),
 * solange der Server `urls[]` an `/capture` nicht kennt: er wuerde sie ohne
 * Fehler weglassen.
 *
 * @param {import('./config.js').CaptureIntent} intent
 * @param {{captureUrls?: boolean}} [capabilities]
 */
export function unifiedCaptureFits(intent, { captureUrls = false } = {}) {
  if (hasText(intent.source && intent.source.citekey)) return false;
  return captureUrls || !wantsResearch(intent.mode) || !furtherUrls(intent).length;
}

/**
 * Verweise des Fundstuecks ausser der Seite selbst.
 * @param {import('./config.js').CaptureIntent} intent
 */
function furtherUrls(intent) {
  const urls = buildResearchPayload(intent).payload.urls;
  return isHttpUrl(pageUrl(intent)) ? urls.slice(1) : urls;
}

/**
 * @param {import('./config.js').CaptureIntent} intent
 * @returns {{ payload: Record<string, any>, truncations: import('./limits.js').Truncation[] }}
 */
export function buildResearchPayload(intent) {
  /** @type {Array<{url: string, label: string}>} */
  const urls = [];
  const seen = new Set();
  // Die Seite selbst steht vorn, wie bei `/capture`. `source` allein genuegt
  // nicht: es ist Freitext, zaehlt fuer `EMPTY` nicht als Adresse und ist in der
  // App kein Verweis. Was keine Webadresse ist (file:, chrome:), bleibt dort.
  const page = pageUrl(intent);
  const own = isHttpUrl(page) ? [{ url: page, label: intent.title || '' }] : [];
  for (const entry of [...own, ...(intent.urls || [])]) {
    if (!entry || !hasText(entry.url)) continue;
    const value = entry.url.trim();
    // Verglichen wird nach SERVER-Regeln, gesendet wird der Wortlaut. Zwei
    // Adressen, die der Server verschmilzt, duerfen hier nicht als zwei
    // Verweise landen. Was er nicht parsen kann, bleibt mit sich selbst
    // verglichen — lieber ein Verweis zu viel als einer verschluckt.
    const key = serverNormalizeUrl(value) || value;
    if (seen.has(key)) continue;
    seen.add(key);
    urls.push({ url: value, label: entry.label || '' });
  }

  return clampResearchPayload(
    {
      book_id: intent.bookId,
      kind: intent.kind,
      title: intent.title,
      body: intent.body,
      // Laut Absprache: `source` traegt die Herkunfts-URL als String.
      source: intent.normalizedUrl || intent.url || '',
      urls,
      tags: Array.isArray(intent.tags) ? intent.tags : [],
    },
    { verbatimBody: isVerbatim(intent) },
  );
}

/**
 * @param {import('./config.js').CaptureIntent} intent
 * @returns {{ payload: Record<string, any>, truncations: import('./limits.js').Truncation[] }}
 */
export function buildSourcePayload(intent) {
  /** @type {Partial<import('./config.js').SourceDraft>} */
  const draft = intent.source || {};
  /** @type {Record<string, any>} */
  const payload = {
    title: draft.title || '',
    url: pageUrl(intent),
    ...commonSourceFields(draft),
  };
  if (hasText(draft.citekey)) payload.citekey = draft.citekey.trim();
  return clampSourcePayload(payload);
}

/**
 * Alles, woran der Server diesen Auftrag ablehnen wuerde — fuer beide Haelften
 * VOR dem ersten Request. Sonst stuende das Fundstueck schon im Buch, wenn die
 * Quelle an einer vertippten ISBN scheitert.
 *
 * @param {import('./config.js').CaptureIntent} intent
 * @returns {import('./limits.js').ValidationProblem[]}
 */
export function validateIntent(intent) {
  return [
    ...(wantsResearch(intent.mode)
      ? validateResearchPayload(buildResearchPayload(intent).payload, { verbatimBody: isVerbatim(intent) })
      : []),
    ...(wantsSource(intent.mode) ? validateSourcePayload(buildSourcePayload(intent).payload) : []),
  ];
}

/**
 * Was beim Senden gekuerzt wird, je Feld und Grenze einmal.
 *
 * @param {import('./config.js').CaptureIntent} intent
 * @returns {import('./limits.js').Truncation[]}
 */
export function intentTruncations(intent) {
  const all = [
    ...(wantsResearch(intent.mode) ? buildResearchPayload(intent).truncations : []),
    ...(wantsSource(intent.mode) ? buildSourcePayload(intent).truncations : []),
  ];
  const seen = new Set();
  return all.filter(({ field, max }) => {
    const key = `${field}:${max}`;
    return seen.has(key) ? false : seen.add(key);
  });
}
