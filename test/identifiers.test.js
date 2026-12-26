import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  droppedIdentifiers,
  isAcceptedDoi,
  isAcceptedIsbn,
  isBareUrlTitle,
} from '../src/shared/identifiers.js';

describe('Kennungen nach Serverregeln', () => {
  it('ISBN: Trenner erlaubt, Pruefziffer muss stimmen', () => {
    for (const ok of ['978-3-16-148410-0', '978 3 16 148410 0', '080442957x']) assert.ok(isAcceptedIsbn(ok), ok);
    for (const bad of ['978-3-16-148410-1', '1020304050', 'ISBN 9783161484100', '']) {
      assert.ok(!isAcceptedIsbn(bad), bad);
    }
  });

  it('DOI: auch als Link oder mit Praefix', () => {
    for (const ok of ['10.1000/xyz', 'doi:10.1000/xyz', 'https://doi.org/10.1000/xyz']) assert.ok(isAcceptedDoi(ok), ok);
    for (const bad of ['abc', '10.1/x', '10.1000/a b', `10.1000/${'x'.repeat(200)}`]) assert.ok(!isAcceptedDoi(bad), bad);
  });

  it('Werktitel: nur die blosse Adresse zaehlt', () => {
    assert.ok(isBareUrlTitle('https://example.org/#website'));
    assert.ok(!isBareUrlTitle('https://example.org ist kein Titel'));
    assert.ok(!isBareUrlTitle(''));
  });

  it('Verlust gilt nur, wenn die Antwort das Feld leer nennt', () => {
    const sent = { isbn: '9783161484100', doi: '' };
    assert.deepEqual(droppedIdentifiers(sent, { isbn: null, doi: null }), ['isbn']);
    assert.deepEqual(droppedIdentifiers(sent, { id: 1 }), []);
    assert.deepEqual(droppedIdentifiers(sent, null), []);
  });
});
