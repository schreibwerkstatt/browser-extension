/**
 * Dublettenpruefung gegen den Mock-Server: Blaettern, aeltere Server, Ausfaelle.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createApiClient } from '../src/background/api-client.js';
import { MAX_PAGES, createDuplicateChecker } from '../src/background/duplicate-check.js';
import { startMockServer } from './helpers/mock-server.js';

const CAPS = { byUrl: true, researchList: true, researchScopeMissing: false };

const row = (id) => ({
  id,
  book_id: 1,
  kind: 'note',
  title: `Fund ${id}`,
  body: '',
  urls: [{ url: `https://example.org/${id}`, label: '' }],
  created_at: '2026-01-01T00:00:00.000Z',
  // Absteigend: Fund 1 steht vorn, wie beim Server mit `sort=updated`.
  updated_at: new Date(Date.UTC(2026, 0, 1) - id * 1000).toISOString(),
});

/** @param {any} options @param {(ctx: any) => Promise<void>} run */
async function withChecker(options, run) {
  const server = await startMockServer({ hasResearchList: true, hasByUrl: true, ...options });
  try {
    /** @type {string[]} */
    const missing = [];
    const api = createApiClient({
      getConfig: () => ({ serverUrl: server.url, token: 'swd_gueltig' }),
      getClientInfo: () => ({ platform: 'chrome', device: 'Test', version: '0' }),
    });
    const make = (overrides = {}) =>
      createDuplicateChecker(
        /** @type {any} */ ({
          api: { ...api, ...overrides },
          store: { saveDetectedCapabilities: async () => {} },
          markCapabilityMissing: (name) => missing.push(name),
          t: (key) => key,
        }),
      );
    await run({ server, make, missing, pages: () => server.calls('GET /research').length });
  } finally {
    await server.close();
  }
}

const rows = (count) => Array.from({ length: count }, (_unused, i) => row(i + 1));
const ask = (id) => ({ url: `https://example.org/${id}`, bookId: 1 });

describe('Fundstuecke', () => {
  it('blaettert ueber 200 hinaus und hoert beim Treffer auf', async () => {
    await withChecker({ researchIndex: rows(650) }, async ({ make, pages }) => {
      const found = await make().checkResearchDuplicate(CAPS, ask(350));
      assert.equal(found.found, true);
      assert.equal(pages(), 2);
    });
  });

  it('ganz gelesen und nichts gefunden ist eine Entwarnung', async () => {
    await withChecker({ researchIndex: rows(450) }, async ({ make }) => {
      const result = await make().checkResearchDuplicate(CAPS, ask(9999));
      assert.deepEqual([result.found, result.complete, result.scanned], [false, true, 450]);
    });
  });

  it('ein Server ohne `offset` liefert zweimal dasselbe — unvollstaendig, kein Treffer', async () => {
    await withChecker({ researchIndex: rows(450), hasOffset: false }, async ({ make, pages }) => {
      const result = await make().checkResearchDuplicate(CAPS, ask(350));
      assert.deepEqual([result.found, result.complete, result.scanned], [false, false, 200]);
      assert.equal(pages(), 2);
    });
  });

  it('nach MAX_PAGES ist Schluss, und das steht im Befund', async () => {
    await withChecker({ researchIndex: rows(MAX_PAGES * 200 + 50) }, async ({ make, pages }) => {
      const result = await make().checkResearchDuplicate(CAPS, ask(9999));
      assert.equal(result.complete, false);
      assert.equal(pages(), MAX_PAGES);
    });
  });

  it('bricht eine spaetere Seite weg, zaehlt das Gelesene als unvollstaendig', async () => {
    await withChecker({}, async ({ make }) => {
      const checker = make({
        listResearch: async ({ offset }) => {
          if (offset) throw new Error('weg');
          return rows(200);
        },
      });
      const result = await checker.checkResearchDuplicate(CAPS, ask(9999));
      assert.deepEqual([result.supported, result.complete, result.scanned], [true, false, 200]);
    });
  });
});

describe('Ausfaelle', () => {
  it('scheitert die Quellenabfrage, bleibt der Befund zu den Fundstuecken stehen', async () => {
    await withChecker({ researchIndex: rows(3) }, async ({ make }) => {
      const checker = make({
        findSourceByUrl: async () => {
          throw Object.assign(new Error('boom'), { status: 503 });
        },
      });
      const [source, research] = await Promise.all([
        checker.checkSourceDuplicate(CAPS, ask(2)),
        checker.checkResearchDuplicate(CAPS, ask(2)),
      ]);
      assert.equal(source.supported, false);
      assert.ok(source.error?.text);
      assert.equal(research.found, true);
    });
  });

  it('eine fehlende Route wird vermerkt, nicht als Fehler gezeigt', async () => {
    await withChecker({ hasResearchList: false, hasByUrl: false }, async ({ make, missing }) => {
      assert.deepEqual(await make().checkResearchDuplicate(CAPS, ask(1)), { supported: false });
      assert.deepEqual(await make().checkSourceDuplicate(CAPS, ask(1)), { supported: false });
      assert.deepEqual(missing, ['researchList', 'byUrl']);
    });
  });
});
