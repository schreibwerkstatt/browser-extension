/**
 * Arbeitet die Warteschlange ab: faellige Auftraege senden, Ergebnis verbuchen,
 * den naechsten Weckruf stellen.
 *
 * Uebergaenge nach Chrome (Wecker, Benachrichtigungen, Badge) kommen herein,
 * damit sich der Ablauf ohne Browser pruefen laesst.
 */

import { runCaptureJob } from './capture-runner.js';
import { TOKEN_STATE } from '../shared/config.js';
import { ApiError, isAuthError } from '../shared/errors.js';
import { attachmentsAreLost } from '../shared/outcome.js';

/** Chrome deckelt Alarme in gepackten Erweiterungen auf 30 s. */
const MIN_ALARM_DELAY_MS = 30 * 1000;

/**
 * Auftraege aus dem Kontextmenue holt niemand ab — dort gibt es kein Popup, das
 * auf eine Antwort wartet. Ohne Deckel wuechse die Ablage bis zum Ende der
 * Worker-Lebensdauer.
 */
const LAST_OUTCOME_MAX = 20;

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./queue.js').createQueue>} deps.queue
 * @param {ReturnType<typeof import('./state.js').createStore>} deps.store
 * @param {ReturnType<typeof import('./api-client.js').createApiClient>} deps.api
 * @param {ReturnType<typeof import('./attachment-store.js').createAttachmentStore>} deps.attachmentCache
 * @param {(allowProbe?: boolean) => Promise<{capture: boolean, byUrl: boolean, captureUrls: boolean}>} deps.resolveCapabilities
 * @param {(name: import('../shared/config.js').CapabilityName) => void} deps.markCapabilityMissing
 * @param {(job: import('../shared/config.js').CaptureJob) => Promise<void>} deps.notifySuccess
 * @param {(job: import('../shared/config.js').CaptureJob, error: any) => Promise<void>} deps.notifyFailure
 * @param {() => Promise<void>} deps.refreshBadge
 * @param {(at: number|null) => Promise<void>} deps.setAlarm `null` loescht den Wecker
 * @param {(callback: () => void, ms: number) => any} [deps.setTimer]
 */
export function createQueueRunner({
  queue,
  store,
  api,
  attachmentCache,
  resolveCapabilities,
  markCapabilityMissing,
  notifySuccess,
  notifyFailure,
  refreshBadge,
  setAlarm,
  setTimer = setTimeout,
}) {
  /**
   * Laufender Durchlauf — verhindert, dass zwei Wecker gleichzeitig dieselbe
   * Queue abarbeiten.
   * @type {Promise<void>|null}
   */
  let current = null;
  /** Waehrend des Durchlaufs angefordert: danach noch einmal nachsehen. */
  let again = false;

  /**
   * Was beim letzten Durchlauf mit einem Auftrag passiert ist.
   *
   * Ein erfolgreicher Auftrag verlaesst die Queue — sein `progress` waere danach
   * nicht mehr abfragbar. Genau der traegt aber die Antwortflags des Servers
   * (`source_created`, `research_created`), und ohne die kann das Popup nicht
   * sagen „war schon in der Bibliothek". Also hier kurz zwischenlagern, bis die
   * Antwort auf `SUBMIT_CAPTURE` sie abgeholt hat.
   *
   * @type {Map<string, import('../shared/config.js').CaptureProgress>}
   */
  const lastOutcome = new Map();

  /**
   * @param {string} jobId
   * @param {import('../shared/config.js').CaptureProgress} progress
   */
  function rememberOutcome(jobId, progress) {
    lastOutcome.set(jobId, { ...progress });
    // Map haelt die Einfuegereihenfolge — der aelteste Eintrag geht zuerst.
    while (lastOutcome.size > LAST_OUTCOME_MAX) {
      lastOutcome.delete(/** @type {string} */ (lastOutcome.keys().next().value));
    }
  }

  /**
   * Arbeitet die Warteschlange ab. Laeuft schon ein Durchlauf, wird kein
   * zweiter gestartet, sondern ein weiterer angehaengt und das Ganze abgewartet.
   *
   * Frueher kehrte ein zweiter Aufruf sofort zurueck. `SUBMIT_CAPTURE` fand den
   * eben angelegten Auftrag dann unbearbeitet vor und das Popup meldete „in
   * Warteschlange: unbekannter Fehler" — ohne dass etwas schiefgegangen war.
   *
   * @returns {Promise<void>}
   */
  function processQueue() {
    if (current) {
      again = true;
      return current;
    }
    current = (async () => {
      try {
        do {
          again = false;
          await processQueueOnce();
        } while (again);
      } finally {
        current = null;
      }
    })();
    return current;
  }

  async function processQueueOnce() {
    try {
      const jobs = await queue.due();
      // Nur proben, wenn ohnehin gesendet wird. Ein Wecker, der nichts
      // vorfindet, loest keinen einzigen Netzwerkaufruf aus.
      const capabilities = await resolveCapabilities(jobs.length > 0);
      const { serverUrl } = jobs.length ? await store.getConfig() : { serverUrl: '' };
      // Ein ungueltiges Token trifft jeden Auftrag; einmal melden genuegt.
      let authNotified = false;

      for (const due of jobs) {
        // Ein Auftrag im Undo-Fenster wird beim Faelligwerden regulaer gesendet.
        // `claim` statt der Momentaufnahme: was der Nutzer inzwischen
        // zurueckgenommen oder verworfen hat, geht nicht mehr hinaus.
        const job = await queue.claim(due.id);
        if (!job) continue;
        try {
          // Erfasst fuer einen anderen Server: seine `book_id` gilt hier nicht.
          // Angehalten und gemeldet, nie umgeleitet — und nie still verworfen.
          if (job.serverUrl && serverUrl && job.serverUrl !== serverUrl) {
            throw new ApiError({
              status: 0,
              code: 'CLIENT_SERVER_CHANGED',
              params: { server: job.serverUrl },
              message: `job for ${job.serverUrl}`,
            });
          }
          await restoreAttachments(job);
          await runCaptureJob(job, {
            api,
            capabilities,
            onCapabilityMissing: markCapabilityMissing,
            onProgress: async (progress) => {
              await queue.update(job.id, { progress: { ...progress } });
            },
          });
          rememberOutcome(job.id, job.progress);
          await queue.complete(job.id);
          await attachmentCache.delete(job.id);
          // Ein gelungener Schreibvorgang beweist beides: Token und Scope.
          await store.setTokenState(TOKEN_STATE.VALID);
          await notifySuccess(job);
        } catch (error) {
          job.intent.attachments = {};
          const { job: stored, willRetry } = await queue.fail(job.id, error, job.progress);
          // Auch nach dem endgueltigen Scheitern bleibt der Anhang liegen: der
          // Nutzer kann den Auftrag in den Optionen erneut anstossen, und dann
          // soll er vollstaendig rausgehen. Weg ist er erst mit dem Verwerfen.
          const auth = isAuthError(/** @type {any} */ (error));
          if (stored && !willRetry && !(auth && authNotified)) await notifyFailure(job, error);
          authNotified ||= auth;
        }
      }
    } catch (error) {
      // Ein Fehler ausserhalb eines Auftrags (Speicher, Konfiguration) darf
      // nicht als unbehandelte Rejection verschwinden.
      console.error('processQueue', error);
    } finally {
      try {
        await scheduleNextWake();
        await refreshBadge();
      } catch (error) {
        console.error('processQueue/finally', error);
      }
    }
  }

  /**
   * Haengt die im Speicher gehaltenen Anhaenge wieder an den Auftrag.
   * Fehlen sie (Worker-Neustart), wird der Verlust am Auftrag vermerkt.
   *
   * @param {import('../shared/config.js').CaptureJob} job
   */
  async function restoreAttachments(job) {
    const cached = await attachmentCache.get(job.id);
    job.intent.attachments = cached || {};

    if (attachmentsAreLost(job.intent.attachmentsDeclared || {}, job.progress, !!cached)) {
      job.progress.attachmentsLost = true;
    }
    if (job.intent.quoteApproximate) job.progress.quoteApproximate = true;
  }

  async function scheduleNextWake() {
    const at = await queue.nextWakeAt();
    if (at === null) {
      await setAlarm(null);
      return;
    }
    const delay = Math.max(at - Date.now(), 0);
    // Kurze Wartezeiten (Undo-Fenster) faengt ein Timer ab; der Alarm ist nur
    // das Netz darunter, falls der Worker vorher eingeschlaefert wird.
    if (delay < MIN_ALARM_DELAY_MS) {
      setTimer(() => {
        void processQueue();
      }, delay + 50);
    }
    await setAlarm(Date.now() + Math.max(delay, MIN_ALARM_DELAY_MS));
  }

  return { processQueue, scheduleNextWake, lastOutcome };
}
