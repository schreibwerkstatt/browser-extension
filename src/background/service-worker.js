/**
 * Service Worker (MV3, ESM).
 *
 * Hier — und nur hier — laufen Netzwerkanfragen. Mit `host_permissions`
 * auf den App-Host ist der Worker CORS-befreit; aus einem Content-Script
 * wuerde derselbe Request scheitern.
 *
 * Der Worker faengt keine Navigation ab, beobachtet keinen Verlauf und
 * wird nie von selbst aktiv. Alles beginnt mit einer Nutzeraktion:
 * Popup, Tastenkuerzel oder Kontextmenue.
 */

import { createApiClient, describeDevice } from './api-client.js';
import { createAttachmentStore } from './attachment-store.js';
import { probeCapabilities } from './capabilities.js';
import { createDuplicateChecker } from './duplicate-check.js';
import { createHandlers, lookupHandler } from './handlers.js';
import { createIdbBackend } from './idb.js';
import { UNDO_NOTIFICATION_PREFIX, createNotifier } from './notifications.js';
import { activeTab, captureScreenshot, fetchPdfInPage, harvestTab } from './page-access.js';
import { createQueueRunner } from './queue-runner.js';
import { createQueue } from './queue.js';
import { createStore } from './state.js';
import {
  BOOKS_TTL_MS,
  CAPABILITY_NAMES,
  CAPABILITY_TTL_MS,
  STORAGE_KEYS,
  TOKEN_STATE,
  canWriteToBook,
  capabilityEnabled,
} from '../shared/config.js';
import { describeError } from '../shared/errors.js';
import { intentFromHarvest } from '../shared/intent.js';
import { LIMITS } from '../shared/limits.js';
import { toOriginPattern } from '../shared/url.js';
import { t } from '../ui/chrome-i18n.js';

const QUEUE_ALARM = 'schreibwerkstatt-queue';
const CONTEXT_MENU_QUOTE = 'schreibwerkstatt-capture-quote';
/** Einmalig beim Start des Workers abgefragt; konstant ueber seine Lebensdauer. */
const EXTENSION_VERSION = chrome.runtime.getManifest().version;

// ---------------------------------------------------------------------------
// Grundbausteine
// ---------------------------------------------------------------------------

const store = createStore();

const api = createApiClient({
  getConfig: store.getConfig,
  getClientInfo: async () => ({
    platform: 'chrome',
    device: describeDevice(navigator),
    // Nackt — `X-Client-Version` baut der API-Client daraus `chrome/…`.
    version: EXTENSION_VERSION,
  }),
  onAuthError: () => {
    // Nie stillschweigend erneut versuchen: Token markieren, Badge rot.
    void store.setTokenState(TOKEN_STATE.INVALID).then(refreshBadge);
  },
  onScopeError: () => {
    void store.setTokenState(TOKEN_STATE.SCOPE_MISSING).then(refreshBadge);
  },
});

const queue = createQueue({
  load: store.loadQueue,
  save: store.saveQueue,
  translate: t,
});

/**
 * Anhaenge (Screenshot, PDF) liegen getrennt von der Warteschlange: im
 * Arbeitsspeicher und darunter in IndexedDB, damit sie Wiederholungen nach
 * einem Worker-Neustart ueberstehen. Warum nicht in `chrome.storage.local`,
 * steht in `attachment-store.js`.
 *
 * Fehlt ein Anhang trotzdem (IndexedDB nicht verfuegbar), wird der Verlust am
 * Auftrag vermerkt und in den Optionen angezeigt — nicht stillschweigend.
 */
const attachmentCache = createAttachmentStore({
  backend: typeof indexedDB !== 'undefined' ? createIdbBackend() : null,
});

// ---------------------------------------------------------------------------
// Badge
// ---------------------------------------------------------------------------

async function refreshBadge() {
  const [tokenState, counts] = await Promise.all([store.getTokenState(), queue.counts()]);

  if (tokenState === TOKEN_STATE.INVALID || tokenState === TOKEN_STATE.SCOPE_MISSING) {
    await setBadge('!', '#c0392b', t('badge_token_problem'));
    return;
  }

  if (counts.failed > 0) {
    await setBadge(String(counts.total), '#c0392b', t('badge_failed', [String(counts.failed)]));
    return;
  }

  if (counts.total > 0) {
    await setBadge(String(counts.total), '#2f6f4f', t('badge_pending', [String(counts.total)]));
    return;
  }

  await setBadge('', '#2f6f4f', t('ext_name'));
}

/**
 * @param {string} text
 * @param {string} color
 * @param {string} title
 */
async function setBadge(text, color, title) {
  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setTitle({ title });
  } catch {
    // Beim Herunterfahren des Workers kann das fehlschlagen — unkritisch.
  }
}

// ---------------------------------------------------------------------------
// Faehigkeiten
// ---------------------------------------------------------------------------

/**
 * Aufgeloeste Faehigkeiten. Wenn der Auto-Modus noch keinen Befund hat oder
 * der Befund abgelaufen ist, wird einmal geprobt — nur im Rahmen einer vom
 * Nutzer ausgeloesten Aktion.
 *
 * @param {boolean} [allowProbe]
 * @returns {Promise<{capture: boolean, captureUrls: boolean, byUrl: boolean, researchList: boolean, researchScopeMissing: boolean}>}
 */
async function resolveCapabilities(allowProbe = true) {
  let capabilities = await store.getCapabilities();

  const bookId = (await store.readState())[STORAGE_KEYS.BOOKS].find(canWriteToBook)?.id ?? null;
  const needsProbe =
    Date.now() - (capabilities.probedAt || 0) > CAPABILITY_TTL_MS ||
    CAPABILITY_NAMES.some(
      (name) =>
        capabilities[name].mode === 'auto' &&
        capabilities[name].detected === null &&
        // Ohne beschreibbares Buch ist diese eine Probe nicht moeglich.
        (name !== 'captureUrls' || bookId !== null),
    );

  if (allowProbe && needsProbe) {
    const config = await store.getConfig();
    const tokenState = await store.getTokenState();
    if (config.serverUrl && config.token && tokenState !== TOKEN_STATE.INVALID) {
      try {
        const detected = await probeCapabilities(api, { bookId });
        capabilities = await store.saveDetectedCapabilities(detected);
      } catch {
        // Probe ist Kuer. Fehlschlag heisst: Fallback-Pfad benutzen.
      }
    }
  }

  return {
    capture: capabilityEnabled(capabilities.capture),
    captureUrls: capabilityEnabled(capabilities.captureUrls),
    byUrl: capabilityEnabled(capabilities.byUrl),
    researchList: capabilityEnabled(capabilities.researchList),
    researchScopeMissing: !!capabilities.researchList.scopeMissing,
  };
}

/** @param {import('../shared/config.js').CapabilityName} name */
function markCapabilityMissing(name) {
  // Nur den einen Befund nennen: `pick` behaelt die uebrigen, und das Lesen
  // geschieht innerhalb der serialisierten Schreibkette des Stores.
  store.saveDetectedCapabilities({ [name]: false }).catch((error) => {
    console.error('markCapabilityMissing', error);
  });
}

/**
 * Hat der Nutzer den Zugriff auf den Server erlaubt? Ohne die
 * Host-Berechtigung scheitert jeder Aufruf an CORS — und sieht dann aus wie
 * „keine Verbindung", endlos wiederholt.
 *
 * @param {string} serverUrl
 * @returns {Promise<boolean|null>} `null`, wenn sich das nicht feststellen laesst
 */
async function hasHostPermission(serverUrl) {
  const pattern = toOriginPattern(serverUrl);
  if (!pattern || !chrome.permissions) return null;
  try {
    return await chrome.permissions.contains({ origins: [pattern] });
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Buecher
// ---------------------------------------------------------------------------

/**
 * @param {boolean} [force]
 * @returns {Promise<Array<Record<string, any>>>}
 */
async function fetchBooks(force = false) {
  const state = await store.readState();
  const age = Date.now() - (state[STORAGE_KEYS.BOOKS_FETCHED_AT] || 0);
  if (!force && state[STORAGE_KEYS.BOOKS].length && age < BOOKS_TTL_MS) {
    return state[STORAGE_KEYS.BOOKS];
  }

  const books = await api.getBooks();
  await store.saveBooks(books);
  await store.confirmTokenAccepted();
  await refreshBadge();

  // Ein Standardbuch, das es nicht mehr gibt oder in dem wir nur lesen
  // duerfen, wird zurueckgesetzt statt beim Senden zu scheitern.
  const current = state[STORAGE_KEYS.DEFAULT_BOOK_ID];
  if (current !== null && current !== undefined) {
    const book = books.find((entry) => String(entry.id) === String(current));
    if (!book || !canWriteToBook(book)) {
      await store.writeState({ [STORAGE_KEYS.DEFAULT_BOOK_ID]: null });
    }
  }

  return books;
}

// ---------------------------------------------------------------------------
// Zusammenbau
// ---------------------------------------------------------------------------

const { notify, showUndoNotification, notifySuccess, notifyFailure } = createNotifier({ store, t });

const { checkSourceDuplicate, checkResearchDuplicate } = createDuplicateChecker({
  api,
  store,
  markCapabilityMissing,
  t,
});

const { processQueue, scheduleNextWake, lastOutcome } = createQueueRunner({
  queue,
  store,
  api,
  attachmentCache,
  resolveCapabilities,
  markCapabilityMissing,
  notifySuccess,
  notifyFailure,
  refreshBadge,
  setAlarm: async (at) => {
    if (at === null) await chrome.alarms.clear(QUEUE_ALARM);
    else await chrome.alarms.create(QUEUE_ALARM, { when: at });
  },
});

// ---------------------------------------------------------------------------
// Kontextmenue: Zitat erfassen
// ---------------------------------------------------------------------------

async function installContextMenus() {
  await chrome.contextMenus.removeAll();
  chrome.contextMenus.create({
    id: CONTEXT_MENU_QUOTE,
    title: t('context_menu_capture_quote'),
    contexts: ['selection'],
  });
}

/**
 * Zitat direkt erfassen — ohne Popup, mit Undo-Fenster.
 * @param {chrome.tabs.Tab|undefined} tab
 * @param {string} [fallbackSelection] `info.selectionText`, nur als Notnagel
 */
async function captureQuoteFromTab(tab, fallbackSelection = '') {
  if (!tab || tab.id === undefined) return;

  const state = await store.readState();
  const settings = state[STORAGE_KEYS.SETTINGS];
  const bookId = state[STORAGE_KEYS.DEFAULT_BOOK_ID];

  if (!state[STORAGE_KEYS.SERVER_URL] || !state[STORAGE_KEYS.TOKEN]) {
    await notify('setup', {
      title: t('notify_setup_needed_title'),
      message: t('notify_setup_needed_message'),
    });
    await chrome.runtime.openOptionsPage();
    return;
  }

  if (bookId === null || bookId === undefined) {
    await notify('nobook', {
      title: t('notify_no_book_title'),
      message: t('notify_no_book_message'),
    });
    await chrome.runtime.openOptionsPage();
    return;
  }

  let harvested;
  try {
    // Kein Fliesstext noetig — das Zitat ist die Markierung.
    harvested = await harvestTab(tab.id, { includeArticleText: false });
  } catch (error) {
    // Auf Seiten, die keine Injektion erlauben (chrome://, Web Store),
    // bleibt nur der von Chrome gelieferte, gekuerzte Text.
    harvested = null;
  }

  const harvestedSelection = (harvested && harvested.selectionText) || '';
  const selection = harvestedSelection || fallbackSelection || '';
  // `info.selectionText` ist nicht der Wortlaut: Chrome fasst Leerraum zusammen
  // und wirft Zeilenumbrueche weg. Er greift, wenn die Ernte scheiterte oder
  // die Markierung in einem iframe liegt (das Content-Script sieht nur den
  // obersten Frame). Gespeichert wird trotzdem — aber mit Vermerk.
  const approximate = !harvestedSelection && !!fallbackSelection;
  if (!selection.trim()) {
    await notify('noselection', {
      title: t('notify_no_selection_title'),
      message: t('notify_no_selection_message'),
    });
    return;
  }

  if (selection.length > LIMITS.BODY_MAX) {
    await notify('toolong', {
      title: t('notify_quote_too_long_title'),
      message: t('notify_quote_too_long_message', [String(LIMITS.BODY_MAX), String(selection.length)]),
    });
    return;
  }

  const book = (state[STORAGE_KEYS.BOOKS] || []).find((entry) => String(entry.id) === String(bookId));

  const intent = intentFromHarvest(harvested || { meta: { url: tab.url || '' }, hasSelection: true, selectionText: selection }, {
    mode: 'research',
    bookId,
    bookName: book ? book.name : '',
  });
  // Der Wortlaut bleibt exakt, auch wenn die Ernte scheiterte.
  intent.body = selection;
  intent.kind = 'quote';
  if (!intent.title) intent.title = (tab.title || '').slice(0, LIMITS.TITLE_MAX);

  // Ohne Hinweise gibt es keinen Rueckgaengig-Knopf — dann waere das
  // Warten nur eine Verzoegerung ohne Gegenwert.
  const holdMs = settings.notifications ? settings.undoDelayMs : 0;

  if (approximate) intent.quoteApproximate = true;

  const job = await queue.add(intent, { holdMs, serverUrl: state[STORAGE_KEYS.SERVER_URL] });
  if (holdMs > 0) await showUndoNotification(job, holdMs);
  await refreshBadge();
  await scheduleNextWake();
  if (holdMs === 0) await processQueue();
}

// ---------------------------------------------------------------------------
// Nachrichten aus Popup und Options-Seite
// ---------------------------------------------------------------------------

/**
 * Kontext fuer alle Handler: alles, was ausserhalb einer einzelnen
 * `case`-Marke liegen muss — Queue, Anhang-Cache, Chrome-Helfer. So
 * bleibt der Service Worker die einzige Datei, die Chrome-Ereignisse
 * verdrahtet; `handlers.js` routet nur noch.
 */
const handlerCtx = {
  api,
  queue,
  store,
  refreshBadge,
  processQueue,
  scheduleNextWake,
  resolveCapabilities,
  checkSourceDuplicate,
  checkResearchDuplicate,
  fetchBooks,
  probeCapabilities,
  harvestTab,
  captureScreenshot,
  fetchPdfInPage,
  activeTab,
  notify,
  attachmentCache,
  lastOutcome,
  showUndoNotification,
  hasHostPermission,
  extensionVersion: () => EXTENSION_VERSION,
};

const handlers = createHandlers(handlerCtx);

/**
 * @param {any} message
 * @param {chrome.runtime.MessageSender} sender
 */
async function handleMessage(message, sender) {
  return lookupHandler(handlers, message.type)(message, sender);
}

// ---------------------------------------------------------------------------
// Ereignisse
// ---------------------------------------------------------------------------

chrome.runtime.onInstalled.addListener(() => {
  void (async () => {
    await installContextMenus();
    await refreshBadge();
    await scheduleNextWake();
  })();
});

chrome.runtime.onStartup.addListener(() => {
  void (async () => {
    await installContextMenus();
    await refreshBadge();
    await processQueue();
  })();
});

/**
 * Erfassen ohne Popup — niemand wartet auf eine Antwort. Scheitert es
 * (Speicher voll, Zustand unlesbar), waere das Zitat ohne diese Huelle
 * spurlos weg.
 *
 * @param {chrome.tabs.Tab|undefined} tab
 * @param {string} [fallbackSelection]
 */
function captureQuoteSafely(tab, fallbackSelection) {
  captureQuoteFromTab(tab, fallbackSelection).catch(async (error) => {
    console.error('captureQuoteFromTab', error);
    await notify(`fail:quote:${Date.now()}`, {
      title: t('notify_failed_title'),
      message: describeError(error, t).text,
    });
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== CONTEXT_MENU_QUOTE) return;
  captureQuoteSafely(tab, info.selectionText || '');
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'capture-quote') captureQuoteSafely(tab);
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === QUEUE_ALARM) void processQueue();
});

if (chrome.notifications) {
  chrome.notifications.onButtonClicked.addListener((notificationId, buttonIndex) => {
    if (!notificationId.startsWith(UNDO_NOTIFICATION_PREFIX) || buttonIndex !== 0) return;
    void (async () => {
      const jobId = notificationId.slice(UNDO_NOTIFICATION_PREFIX.length);
      const undone = await queue.undo(jobId);
      if (undone) await attachmentCache.delete(jobId);
      await chrome.notifications.clear(notificationId);
      await refreshBadge();
      await notify(`undone:${jobId}`, {
        title: undone ? t('notify_undone_title') : t('notify_undo_too_late_title'),
        message: undone ? t('notify_undone_message') : t('notify_undo_too_late_message'),
      });
    })();
  });

  chrome.notifications.onClicked.addListener((notificationId) => {
    void chrome.notifications.clear(notificationId);
  });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((error) => {
      const described = describeError(error, t);
      sendResponse({
        ok: false,
        error: {
          code: described.code,
          message: described.text,
          status: /** @type {any} */ (error)?.status ?? 0,
          key: described.key,
          auth: described.auth,
          scope: described.scope,
        },
      });
    });
  return true; // asynchrone Antwort
});

// Beim Kaltstart des Workers den Zustand wiederherstellen.
void (async () => {
  await attachmentCache.prune(async () => (await queue.list()).map((job) => job.id));
  await refreshBadge();
  await scheduleNextWake();
})();
