/**
 * Das Popup-Formular gegen das echte `popup.html`: was hineingeschrieben wird,
 * muss auch wieder herauskommen.
 */

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { beforeEach, describe, it } from 'node:test';

import { JSDOM } from 'jsdom';

import { createSourceForm, readIntent, sourceFieldId } from '../src/popup/form.js';
import { CSL_TYPES } from '../src/shared/limits.js';
import { SOURCE_FIELDS } from '../src/shared/source-schema.js';

const html = await readFile(new URL('../src/popup/popup.html', import.meta.url), 'utf8');

/** @type {Document} */
let doc;
beforeEach(() => {
  doc = new JSDOM(html).window.document;
  for (const type of CSL_TYPES) {
    const option = doc.createElement('option');
    option.value = type;
    doc.getElementById('csl-type')?.append(option);
  }
  const book = doc.createElement('option');
  book.value = '4';
  doc.getElementById('book')?.append(book);
});

const DRAFT = {
  csl_type: 'chapter',
  title: 'Eis und Fluss',
  authors: [{ family: 'Halvorsen', given: 'Ingrid M.' }],
  editors: [{ literal: 'Ernst & Young' }, { family: 'Okonkwo', given: 'Chidi' }],
  container_title: 'Handbuch',
  publisher: 'Northfield',
  place: 'Bern',
  year: 2019,
  url: 'https://example.org/a?x=1',
  doi: '10.1234/a',
  isbn: '9780306406157',
  accessed_at: '2026-07-31',
  note: 'Signatur',
  citekey: 'halvorsen2019',
};

/** @param {string} id @returns {any} */
const field = (id) => doc.getElementById(id);

describe('Quellenformular', () => {
  it('jedes Quellenfeld hat ein Eingabefeld samt Beschriftung', () => {
    for (const { name } of SOURCE_FIELDS) {
      const id = sourceFieldId(name);
      assert.ok(field(id), `Eingabefeld fuer ${name} fehlt`);
      assert.ok(doc.querySelector(`label[for="${id}"]`), `Beschriftung fuer ${name} fehlt`);
    }
  });

  it('gibt alles zurueck, was hineingeschrieben wurde — auch die Herausgeber', () => {
    const form = createSourceForm(doc);
    form.write(DRAFT);
    assert.deepEqual(form.read(), DRAFT);
  });

  it('eine geleerte Personenliste ist leer, nicht die alte', () => {
    const form = createSourceForm(doc);
    form.write(DRAFT);
    field('editors').value = '';
    assert.deepEqual(form.read().editors, []);
  });

  it('ein unbekannter Typ leert die Auswahl nicht', () => {
    const form = createSourceForm(doc);
    form.write(DRAFT);
    form.write({ ...DRAFT, csl_type: 'gibt-es-nicht' });
    assert.equal(form.read().csl_type, 'chapter');
  });
});

describe('readIntent', () => {
  it('laesst den Wortlaut unangetastet und traegt Verweise und Buch mit', () => {
    const form = createSourceForm(doc);
    form.write(DRAFT);
    field('book').value = '4';
    field('body').value = '  Wortlaut mit Rand  ';
    field('tags').value = 'eis, , fluss';
    const urls = [{ url: 'https://example.org/a.pdf', label: 'PDF' }];
    const intent = readIntent(doc, form, {
      books: [{ id: 4, name: 'Nordlicht' }],
      harvested: { meta: { url: 'https://example.org/a?x=1#oben', normalizedUrl: 'https://example.org/a?x=1' } },
      urls,
    });
    assert.equal(intent.body, '  Wortlaut mit Rand  ');
    assert.deepEqual(intent.tags, ['eis', 'fluss']);
    assert.deepEqual([intent.bookId, intent.bookName], [4, 'Nordlicht']);
    assert.equal(intent.normalizedUrl, 'https://example.org/a?x=1');
    assert.deepEqual(intent.urls, urls);
    assert.deepEqual(intent.source.editors, DRAFT.editors);
  });

  it('kommt ohne Ernte aus (chrome://-Seiten)', () => {
    const intent = readIntent(doc, createSourceForm(doc), { harvested: null, tab: { url: 'https://example.org/b' } });
    assert.equal(intent.normalizedUrl, 'https://example.org/b');
    assert.deepEqual(intent.urls, []);
  });
});
