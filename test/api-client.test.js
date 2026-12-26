/**
 * Antworten, die keine sind: was mit 2xx ankommt, aber nicht von der App stammt,
 * darf nie als „gespeichert" gelten.
 */

import assert from 'node:assert/strict';
import { describe, it, mock } from 'node:test';

import { createApiClient } from '../src/background/api-client.js';
import { runCaptureJob } from '../src/background/capture-runner.js';
import { isRetryable } from '../src/shared/errors.js';

/** @param {typeof fetch} fetchImpl */
const client = (fetchImpl) =>
  createApiClient({
    getConfig: () => ({ serverUrl: 'https://schreibwerkstatt.example.com', token: 'swd_gueltig' }),
    getClientInfo: () => ({ platform: 'chrome', device: 'Test', version: '0' }),
    fetchImpl,
  });

const answer = (body, init) => client(async () => new Response(body, init));

/** @param {any} [progress] */
const job = (progress = {}) =>
  /** @type {any} */ ({
    id: 'job_12345678',
    intent: {
      mode: 'research',
      bookId: 1,
      bookName: 'Nordlicht',
      url: 'https://example.org/a',
      normalizedUrl: 'https://example.org/a',
      kind: 'quote',
      title: 'Titel',
      body: 'Wortlaut',
      tags: [],
      urls: [],
      source: {},
    },
    progress: { researchItemId: null, sourceId: null, linkedBookIds: [], ...progress },
  });

describe('2xx ohne JSON', () => {
  it('eine Anmeldeseite ist kein Erfolg — auf keinem der beiden Wege', async () => {
    const api = answer('<!doctype html><title>Anmelden</title>', { status: 200 });
    for (const capture of [true, false]) {
      await assert.rejects(
        runCaptureJob(job(), { api, capabilities: { capture, byUrl: false } }),
        (error) => {
          assert.equal(/** @type {any} */ (error).code, 'CLIENT_UNEXPECTED_RESPONSE');
          assert.equal(isRetryable(/** @type {any} */ (error)), true);
          return true;
        },
      );
    }
  });

  it('JSON ohne die erwartete Id ist ebenso wenig einer', async () => {
    const api = answer('{"ok":true}', { status: 200 });
    for (const capture of [true, false]) {
      await assert.rejects(runCaptureJob(job(), { api, capabilities: { capture, byUrl: false } }), {
        code: 'CLIENT_UNEXPECTED_RESPONSE',
      });
    }
  });

  it('eine Buecherliste, die keine ist, wird nicht zur leeren Liste', async () => {
    await assert.rejects(answer('{"login":true}').getBooks(), { code: 'CLIENT_UNEXPECTED_RESPONSE' });
    await assert.rejects(answer('<html></html>').getBooks(), { code: 'CLIENT_UNEXPECTED_RESPONSE' });
  });
});

describe('Zeitlimit', () => {
  it('gilt auch, wenn der Koerper nach den Kopfzeilen stockt', async () => {
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      const api = client(async (_url, init) => {
        const signal = /** @type {AbortSignal} */ (init?.signal);
        return new Response(
          new ReadableStream({
            start(controller) {
              signal.addEventListener('abort', () => controller.error(signal.reason));
            },
          }),
        );
      });
      const pending = assert.rejects(api.getBooks(), (error) => {
        assert.equal(/** @type {any} */ (error).code, 'TIMEOUT');
        assert.equal(/** @type {any} */ (error).networkError, true);
        return true;
      });
      await new Promise((resolve) => setImmediate(resolve));
      mock.timers.tick(10 * 60 * 1000);
      await pending;
    } finally {
      mock.timers.reset();
    }
  });
});

describe('Zitierschluessel bei vorhandener Quelle', () => {
  it('wird vermerkt statt still verworfen', async () => {
    const api = /** @type {any} */ ({
      findSourceByUrl: async () => ({ source: { id: 7, citekey: 'alt2020' }, linked_to_book: true }),
      linkSource: async () => ({}),
    });
    const entry = job();
    entry.intent.mode = 'source';
    entry.intent.source = { csl_type: 'website', title: 'Titel', url: 'https://example.org/a', citekey: 'meiner2026' };
    await runCaptureJob(entry, { api, capabilities: { capture: true, byUrl: true } });
    assert.equal(entry.progress.sourceId, 7);
    assert.equal(entry.progress.citekeyNotApplied, 'meiner2026');
  });
});
