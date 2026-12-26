/**
 * Formular <-> Auftrag. Ohne `chrome` und ohne Modulzustand, damit sich mit
 * jsdom pruefen laesst, was das Popup wirklich abschickt.
 *
 * Die Quellenfelder kommen aus `SOURCE_FIELDS`; jedes hat ein Eingabefeld, dessen
 * `id` sich aus dem Feldnamen ergibt. Ein fehlendes Eingabefeld ist ein Fehler
 * beim Oeffnen, kein still leeres Feld in der Quelle.
 */

import { el } from '../shared/notice.js';
import { formatPeople, parsePeopleField } from '../shared/people.js';
import { SOURCE_FIELDS } from '../shared/source-schema.js';
import { normalizeUrl } from '../shared/url.js';

/**
 * `id` des Eingabefelds zu einem Quellenfeld.
 * @param {string} name
 */
export function sourceFieldId(name) {
  return name === 'url' ? 'source-url' : name.replaceAll('_', '-');
}

/**
 * @param {Document} doc
 */
export function createSourceForm(doc) {
  /** @type {Map<string, HTMLInputElement>} */
  const controls = new Map(
    SOURCE_FIELDS.map(({ name }) => {
      const node = el(sourceFieldId(name), doc);
      if (!node) throw new Error(`Eingabefeld fehlt: ${name}`);
      return [name, node];
    }),
  );
  /** Personen, mit denen die Felder gefuellt wurden — Text allein verloere Struktur. */
  /** @type {Record<string, import('../shared/people.js').Person[]>} */
  const known = {};

  /** @param {string} name */
  const control = (name) => /** @type {HTMLInputElement} */ (controls.get(name));

  /** @param {string} name */
  const people = (name) => parsePeopleField(control(name).value, known[name]);

  return {
    people,

    /** @returns {import('../shared/config.js').SourceDraft} */
    read() {
      return /** @type {any} */ (
        Object.fromEntries(
          SOURCE_FIELDS.map(({ name, type }) => {
            if (type === 'people') return [name, people(name)];
            const value = control(name).value.trim();
            if (type === 'year') return [name, value ? Number(value) : null];
            return [name, value];
          }),
        )
      );
    },

    /** @param {Partial<import('../shared/config.js').SourceDraft>} draft */
    write(draft) {
      for (const { name, type } of SOURCE_FIELDS) {
        const value = /** @type {any} */ (draft)[name];
        const field = control(name);
        if (type === 'people') {
          known[name] = value || [];
          field.value = formatPeople(known[name]);
          continue;
        }
        const previous = field.value;
        field.value = value ? String(value) : '';
        // Ein Typ, den die Auswahl nicht fuehrt, leerte sie. Dann lieber der alte.
        if (field.tagName === 'SELECT' && !field.value) field.value = previous;
      }
    },
  };
}

/** @param {Document} doc */
export function readMode(doc) {
  const checked = /** @type {HTMLInputElement|null} */ (doc.querySelector('input[name="mode"]:checked'));
  return checked ? checked.value : 'research';
}

/**
 * @param {Document} doc
 * @param {ReturnType<typeof createSourceForm>} sourceForm
 * @param {object} context
 * @param {Array<Record<string, any>>} [context.books]
 * @param {any} [context.harvested]
 * @param {{url?: string}|null} [context.tab]
 * @param {Array<{url: string, label?: string}>} [context.urls] weitere Verweise aus der Ernte
 * @returns {import('../shared/config.js').CaptureIntent}
 */
export function readIntent(doc, sourceForm, { books = [], harvested, tab, urls = [] }) {
  const bookId = el('book', doc).value ? Number(el('book', doc).value) : null;
  const book = books.find((entry) => String(entry.id) === String(bookId));
  const source = sourceForm.read();
  const url = harvested ? harvested.meta.url : tab?.url || '';

  return /** @type {any} */ ({
    mode: readMode(doc),
    bookId,
    bookName: book ? book.name : '',
    url,
    normalizedUrl: normalizeUrl(source.url) || harvested?.meta.normalizedUrl || url,
    kind: el('kind', doc).value,
    title: source.title,
    // Wortlaut so lassen, wie er im Feld steht — kein Trim innerhalb des Zitats.
    body: el('body', doc).value,
    tags: el('tags', doc)
      .value.split(',')
      .map((/** @type {string} */ tag) => tag.trim())
      .filter(Boolean),
    urls,
    source,
    attachments: {},
  });
}
