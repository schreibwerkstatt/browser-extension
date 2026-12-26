/**
 * `processQueue`: Reihenfolge, Verbuchen und Wecker — ohne Browser.
 */

import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createAttachmentStore } from '../src/background/attachment-store.js';
import { createQueueRunner } from '../src/background/queue-runner.js';
import { createQueue } from '../src/background/queue.js';
import { JOB_STATE } from '../src/shared/config.js';
import { ApiError } from '../src/shared/errors.js';

const SERVER = 'https://schreibwerkstatt.example.com';

const intent = (title) =>
  /** @type {any} */ ({
    mode: 'research',
    bookId: 1,
    bookName: 'Nordlicht',
    url: 'https://example.org/a',
    normalizedUrl: 'https://example.org/a',
    kind: 'quote',
    title,
    body: 'Wortlaut',
    tags: [],
    urls: [],
    source: {},
  });

/** @param {(payload: any) => Promise<any>} createResearchItem */
function setup(createResearchItem) {
  /** @type {any[]} */
  let jobs = [];
  const queue = createQueue({
    load: async () => structuredClone(jobs),
    save: async (next) => {
      jobs = structuredClone(next);
    },
    random: Math.random,
  });
  const seen = { success: [], failure: [], alarms: [], tokenStates: [], probes: [] };
  const attachmentCache = createAttachmentStore();
  const runner = createQueueRunner(
    /** @type {any} */ ({
      queue,
      store: {
        getConfig: async () => ({ serverUrl: SERVER }),
        setTokenState: async (state) => seen.tokenStates.push(state),
      },
      api: { createResearchItem },
      attachmentCache,
      resolveCapabilities: async (allowProbe) => {
        seen.probes.push(allowProbe);
        return { capture: false, byUrl: false, captureUrls: false };
      },
      markCapabilityMissing: () => {},
      notifySuccess: async (job) => seen.success.push(job.intent.title),
      notifyFailure: async (job) => seen.failure.push(job.intent.title),
      refreshBadge: async () => {},
      setAlarm: async (at) => seen.alarms.push(at),
      setTimer: () => 0,
    }),
  );
  return { queue, runner, seen, attachmentCache };
}

const add = (queue, title, serverUrl = SERVER) => queue.add(intent(title), { holdMs: 0, serverUrl });

describe('processQueue', () => {
  it('sendet, raeumt auf und loescht den Wecker', async () => {
    const { queue, runner, seen } = setup(async () => ({ id: 1 }));
    const job = await add(queue, 'A');
    await runner.processQueue();
    assert.deepEqual(await queue.list(), []);
    assert.deepEqual(seen.success, ['A']);
    assert.deepEqual(seen.tokenStates, ['valid']);
    assert.equal(seen.alarms.at(-1), null);
    assert.equal(runner.lastOutcome.get(job.id)?.researchItemId, 1);
  });

  it('probt nicht, wenn nichts faellig ist', async () => {
    const { runner, seen } = setup(async () => ({ id: 1 }));
    await runner.processQueue();
    assert.deepEqual(seen.probes, [false]);
  });

  it('ein ungueltiges Token wird einmal gemeldet, nicht je Auftrag', async () => {
    const { queue, runner, seen } = setup(async () => {
      throw new ApiError({ status: 401, code: 'NOT_LOGGED_IN' });
    });
    for (const title of ['A', 'B', 'C']) await add(queue, title);
    await runner.processQueue();
    assert.deepEqual(seen.failure, ['A']);
    assert.deepEqual((await queue.list()).map((job) => job.state), Array(3).fill(JOB_STATE.FAILED));
  });

  it('ein voruebergehender Fehler stellt den Wecker und meldet nichts', async () => {
    const { queue, runner, seen } = setup(async () => {
      throw new ApiError({ status: 503 });
    });
    await add(queue, 'A');
    await runner.processQueue();
    assert.deepEqual(seen.failure, []);
    assert.equal((await queue.list())[0].state, JOB_STATE.PENDING);
    assert.ok(seen.alarms.at(-1) > Date.now());
  });

  it('meldet kein Scheitern fuer einen inzwischen verworfenen Auftrag', async () => {
    /** @type {any} */
    let ids;
    const { queue, runner, seen } = setup(async () => {
      await queue.discard(ids);
      throw new ApiError({ status: 400, code: 'EMPTY' });
    });
    ids = (await add(queue, 'A')).id;
    await runner.processQueue();
    assert.deepEqual(seen.failure, []);
  });

  it('ein Auftrag fuer einen anderen Server wird angehalten, nie umgeleitet', async () => {
    let calls = 0;
    const { queue, runner } = setup(async () => {
      calls += 1;
      return { id: 1 };
    });
    await add(queue, 'A', 'https://alt.schreibwerkstatt.example.com');
    await runner.processQueue();
    assert.equal(calls, 0);
    assert.equal((await queue.list())[0].lastError?.code, 'CLIENT_SERVER_CHANGED');
  });

  it('zwei gleichzeitige Aufrufe senden jeden Auftrag einmal — auch den spaeten', async () => {
    /** @type {string[]} */
    const sent = [];
    const { queue, runner } = setup(async (payload) => {
      sent.push(payload.title);
      if (payload.title === 'A') {
        await add(queue, 'B');
        void runner.processQueue();
      }
      return { id: sent.length };
    });
    await add(queue, 'A');
    await Promise.all([runner.processQueue(), runner.processQueue()]);
    assert.deepEqual(sent, ['A', 'B']);
  });

  it('vermerkt einen verlorenen Anhang', async () => {
    const { queue, runner } = setup(async () => ({ id: 1 }));
    const job = await queue.add({ ...intent('A'), attachmentsDeclared: { screenshot: true, pdf: false } }, { holdMs: 0 });
    await runner.processQueue();
    assert.equal(runner.lastOutcome.get(job.id)?.attachmentsLost, true);
  });
});
