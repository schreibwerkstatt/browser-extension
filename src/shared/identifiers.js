/**
 * Kennungen einer Quelle — geprueft wie `lib/source-ids.js` im Mutterprojekt.
 *
 * Seit Server v7.3.0 sind die beiden Schreibwege verschieden streng:
 *
 *  - `POST /sources` lehnt den ganzen Request ab (`INVALID_ISBN`,
 *    `INVALID_DOI`, `CONTAINER_TITLE_URL`).
 *  - `POST /capture` antwortet mit Erfolg und laesst den unbrauchbaren Wert
 *    **still weg** (Feld ist in der Antwort `null`).
 *
 * Der zweite Fall ist der gefaehrliche: eine vertippte ISBN waere quittiert und
 * trotzdem fort. Deshalb wird hier vor dem Senden geprueft, und
 * `droppedIdentifiers` liest nach dem Senden nach, was fehlt.
 */

import { isValidIsbn } from './text.js';

/** Laenger nimmt der Server eine DOI nicht an (`normalizeDoi`). */
const DOI_MAX = 200;

/** @param {unknown} value */
const textOf = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * Einen Punkt strenger als der Server: der nimmt jede 13-stellige Zahl mit
 * gueltiger Pruefziffer, also auch den Strichcode einer Tafel Schokolade.
 * Eine ISBN-13 beginnt immer mit 978 oder 979.
 *
 * @param {unknown} value ISBN-10/13, Bindestriche und Leerzeichen erlaubt
 */
export function isAcceptedIsbn(value) {
  return isValidIsbn(textOf(value).replace(/[\s-]/g, '').toUpperCase());
}

/** @param {unknown} value `10.NNNN/…`, auch als doi.org-Link oder mit `doi:` */
export function isAcceptedDoi(value) {
  const doi = textOf(value)
    .replace(/^(?:https?:\/\/)?(?:dx\.|www\.)?doi\.org\//i, '')
    .replace(/^doi:\s*/i, '')
    .trim();
  return doi.length <= DOI_MAX && /^10\.\d{4,9}\/\S+$/.test(doi);
}

/**
 * Nur eine Webadresse, kein Name? Mit Leerzeichen ist es ein Titel, der
 * zufaellig mit http beginnt.
 * @param {unknown} value
 */
export function isBareUrlTitle(value) {
  return /^https?:\/\/\S*$/i.test(textOf(value));
}

/** Die Felder, die `POST /capture` still fallen laesst. */
export const IDENTIFIER_FIELDS = Object.freeze(['isbn', 'doi', 'container_title']);

/**
 * Welche gesendeten Kennungen hat der Server NICHT gespeichert?
 *
 * Verglichen wird nur gegen Felder, die die Antwort ausdruecklich leer nennt.
 * Fehlt das Feld ganz, ist das keine Aussage — und kein Verlust, den man
 * behaupten duerfte.
 *
 * @param {Record<string, any>} sent
 * @param {Record<string, any>|null|undefined} stored `source` der Antwort
 * @returns {string[]}
 */
export function droppedIdentifiers(sent, stored) {
  if (!stored) return [];
  return IDENTIFIER_FIELDS.filter(
    (field) => textOf(sent[field]) && (stored[field] === null || stored[field] === ''),
  );
}
