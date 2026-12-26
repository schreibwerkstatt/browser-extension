/**
 * System-Benachrichtigungen. Komfort, kein Vertrag: ein Fehlschlag bleibt still.
 */

import { describeError } from '../shared/errors.js';
import { incompleteText } from '../shared/outcome.js';

export const UNDO_NOTIFICATION_PREFIX = 'undo:';

/**
 * @param {object} deps
 * @param {Pick<ReturnType<typeof import('./state.js').createStore>, 'getSettings'>} deps.store
 * @param {(key: string, substitutions?: string[]) => string} deps.t
 */
export function createNotifier({ store, t }) {
  /**
   * @param {string} id
   * @param {chrome.notifications.NotificationOptions} options
   */
  async function notify(id, options) {
    const settings = await store.getSettings();
    if (!settings.notifications) return;
    if (!chrome.notifications) return;
    try {
      await chrome.notifications.create(
        id,
        /** @type {chrome.notifications.NotificationCreateOptions} */ ({
          type: 'basic',
          iconUrl: chrome.runtime.getURL('icons/icon-128.png'),
          silent: true,
          ...options,
        }),
      );
    } catch {
      // Benachrichtigungen sind Komfort, kein Vertrag.
    }
  }

  /**
   * @param {import('../shared/config.js').CaptureJob} job
   * @param {number} delayMs
   */
  async function showUndoNotification(job, delayMs) {
    const seconds = Math.round(delayMs / 1000);
    await notify(`${UNDO_NOTIFICATION_PREFIX}${job.id}`, {
      title: t('notify_quote_captured_title'),
      message: t('notify_quote_captured_message', [
        job.intent.bookName || String(job.intent.bookId ?? ''),
        String(seconds),
      ]),
      contextMessage: (job.intent.body || '').slice(0, 120),
      buttons: [{ title: t('notify_undo_button') }],
      requireInteraction: false,
    });
  }

  /**
   * Erfolgsmeldung — und zwar die ganze.
   *
   * Ein Auftrag, der seinen Anhang beim Neustart des Workers verloren hat oder
   * dessen Zitierschluessel schon vergeben war, gilt als erfolgreich und
   * verlaesst die Queue. Mit ihm verschwaende die Notiz, dass etwas fehlt —
   * hier ist die einzige Stelle, an der der Nutzer sie noch erfaehrt. Deshalb
   * haengt sie an der Meldung und nicht an der Warteschlange.
   *
   * @param {import('../shared/config.js').CaptureJob} job
   */
  async function notifySuccess(job) {
    const key =
      job.intent.mode === 'source'
        ? 'notify_saved_source'
        : job.intent.mode === 'both'
          ? 'notify_saved_both'
          : 'notify_saved_research';
    const incomplete = incompleteText(job.progress, t);
    await notify(`done:${job.id}`, {
      title: incomplete ? t('notify_saved_incomplete_title') : t('notify_saved_title'),
      message: [t(key, [job.intent.bookName || '']), incomplete].filter(Boolean).join(' '),
      contextMessage: job.intent.title.slice(0, 120),
    });
  }

  /**
   * @param {import('../shared/config.js').CaptureJob} job
   * @param {any} error
   */
  async function notifyFailure(job, error) {
    const described = describeError(error, t);
    await notify(`fail:${job.id}`, {
      title: t('notify_failed_title'),
      message: described.text,
      contextMessage: job.intent.title.slice(0, 120),
    });
  }

  return { notify, showUndoNotification, notifySuccess, notifyFailure };
}
