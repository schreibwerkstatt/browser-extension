/**
 * Die Felder einer Quelle — EINE Liste fuer Formular, Payload und Lookup.
 *
 * Vorher standen sie an vier Stellen ausgeschrieben, und eine davon vergass die
 * Herausgeber: das Popup hatte kein Feld dafuer und schickte immer eine leere
 * Liste, waehrend Ernte und Lookup sie lieferten. Wer ein Feld ergaenzt,
 * ergaenzt es hier; ein Test verlangt dann das passende Eingabefeld.
 */

/**
 * @typedef {object} SourceField
 * @property {keyof import('./config.js').SourceDraft} name
 * @property {'text'|'people'|'year'} type
 * @property {any} empty Wert, wenn nichts angegeben ist
 * @property {boolean} lookup darf `GET /sources/lookup` es ueberschreiben?
 * @property {boolean} common steht es in `POST /sources` UND `POST /capture`
 *   unter demselben Namen? Titel und Adresse ziehen die beiden Endpunkte aus
 *   verschiedenen Quellen, `citekey` nimmt nur `/sources` an.
 */

/** @type {readonly Readonly<SourceField>[]} */
export const SOURCE_FIELDS = Object.freeze([
  { name: 'csl_type', type: 'text', empty: 'website', lookup: true, common: true },
  { name: 'title', type: 'text', empty: '', lookup: true, common: false },
  { name: 'authors', type: 'people', empty: Object.freeze([]), lookup: true, common: true },
  { name: 'editors', type: 'people', empty: Object.freeze([]), lookup: true, common: true },
  { name: 'container_title', type: 'text', empty: '', lookup: true, common: true },
  { name: 'publisher', type: 'text', empty: '', lookup: true, common: true },
  { name: 'place', type: 'text', empty: '', lookup: true, common: true },
  { name: 'year', type: 'year', empty: null, lookup: true, common: true },
  { name: 'doi', type: 'text', empty: '', lookup: true, common: true },
  { name: 'isbn', type: 'text', empty: '', lookup: true, common: true },
  { name: 'url', type: 'text', empty: '', lookup: false, common: false },
  { name: 'accessed_at', type: 'text', empty: '', lookup: false, common: true },
  { name: 'note', type: 'text', empty: '', lookup: false, common: true },
  { name: 'citekey', type: 'text', empty: '', lookup: false, common: false },
]);

/**
 * Die Felder, die beide Schreibwege gleich benennen, mit Leerwerten aufgefuellt.
 *
 * @param {Partial<import('./config.js').SourceDraft>} draft
 * @returns {Record<string, any>}
 */
export function commonSourceFields(draft) {
  return Object.fromEntries(
    SOURCE_FIELDS.filter((field) => field.common).map(({ name, type, empty }) => {
      if (type === 'people') return [name, Array.isArray(draft[name]) ? draft[name] : []];
      return [name, draft[name] || empty];
    }),
  );
}
