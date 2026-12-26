/**
 * „Habe ich das schon?" — fuer Quellen und fuer Fundstuecke.
 *
 * Komfort, der das Erfassen nie blockieren darf: jeder Fehler wird zu einem
 * Befund, nicht zu einer Ausnahme. So bleibt auch das Ergebnis der einen
 * Pruefung stehen, wenn die andere scheitert.
 */

import { describeError, isRouteMissing } from '../shared/errors.js';
import { matchesForUrl, summarizeDuplicates } from '../shared/duplicates.js';
import { RESEARCH_LIST } from '../shared/limits.js';

/**
 * Hoechstens so viele Seiten je Pruefung. Sie laeuft bei jedem Oeffnen des
 * Popups; ein sehr grosses Buch soll daraus keine Lawine machen.
 */
export const MAX_PAGES = 5;

/**
 * @param {object} deps
 * @param {ReturnType<typeof import('./api-client.js').createApiClient>} deps.api
 * @param {ReturnType<typeof import('./state.js').createStore>} deps.store
 * @param {(name: import('../shared/config.js').CapabilityName) => void} deps.markCapabilityMissing
 * @param {(key: string, substitutions?: string[]) => string} deps.t
 */
export function createDuplicateChecker({ api, store, markCapabilityMissing, t }) {
  /**
   * „Habe ich diese Quelle schon?" — ueber `GET /sources/by-url`.
   *
   * @param {{byUrl: boolean}} capabilities
   * @param {{url: string, bookId?: number|string|null}} message
   */
  async function checkSourceDuplicate(capabilities, message) {
    if (!capabilities.byUrl) return { supported: false };
    try {
      const found = await api.findSourceByUrl(message.url, message.bookId ?? '');
      return { supported: true, found: true, source: found.source, linkedToBook: !!found.linked_to_book };
    } catch (error) {
      const err = /** @type {any} */ (error);
      if (err.status === 404 && err.jsonBody === true) return { supported: true, found: false };
      if (isRouteMissing(err)) {
        markCapabilityMissing('byUrl');
        return { supported: false };
      }
      return { supported: false, error: describeError(err, t) };
    }
  }

  /**
   * Blaettert durch die Fundstuecke, bis die Seite gefunden oder alles gelesen
   * ist. `offset` kennt der Server ab Vertrag api 8; ein aelterer ignoriert ihn
   * und liefert wieder die erste Seite. Daran — keine einzige neue Id — ist er
   * zu erkennen, und das Ergebnis bleibt „unvollstaendig" statt Entwarnung.
   *
   * @param {{url: string, bookId?: number|string|null}} message
   */
  async function scanResearch(message) {
    /** @type {Map<number, import('../shared/duplicates.js').ResearchListItem>} */
    const items = new Map();
    let exhausted = false;
    for (let page = 0; page < MAX_PAGES; page += 1) {
      /** @type {import('../shared/duplicates.js').ResearchListItem[]} */
      let rows;
      try {
        rows = /** @type {any} */ (
          await api.listResearch({
            bookId: /** @type {number|string} */ (message.bookId),
            sort: 'updated',
            limit: RESEARCH_LIST.LIMIT_MAX,
            offset: page * RESEARCH_LIST.LIMIT_MAX,
          })
        );
      } catch (error) {
        if (page === 0) throw error;
        break; // Was gelesen ist, zaehlt — als unvollstaendig.
      }
      const before = items.size;
      for (const row of rows) items.set(row.id, row);
      if (rows.length < RESEARCH_LIST.LIMIT_MAX) {
        exhausted = true;
        break;
      }
      if (items.size === before || matchesForUrl(rows, message.url).length) break;
    }
    return { items: [...items.values()], exhausted };
  }

  /**
   * „Habe ich diese SEITE in diesem Buch schon erfasst?" — ueber `GET /research`.
   *
   * Gefragt wird nach dem Buch, nicht nach einem Textbegriff: `q` wuerde den
   * FTS5-Vorfilter des Servers anwerfen, dessen 500er-Deckel VOR Filter und
   * Sortierung greift. Verglichen wird die URL, siehe `shared/duplicates.js`.
   *
   * @param {{researchList: boolean, researchScopeMissing: boolean}} capabilities
   * @param {{url: string, bookId?: number|string|null}} message
   */
  async function checkResearchDuplicate(capabilities, message) {
    if (!message.bookId) return { supported: false };
    if (!capabilities.researchList) {
      return { supported: false, scopeMissing: capabilities.researchScopeMissing };
    }

    try {
      const { items, exhausted } = await scanResearch(message);
      return {
        supported: true,
        ...summarizeDuplicates({ items, url: message.url, limit: RESEARCH_LIST.LIMIT_MAX, exhausted }),
      };
    } catch (error) {
      const err = /** @type {any} */ (error);

      if (isRouteMissing(err)) {
        markCapabilityMissing('researchList');
        return { supported: false };
      }

      // Fehlender Scope ist ein Befund ueber das Token: melden, nicht wiederholen.
      if (err.status === 403 && err.code === 'DEVICE_SCOPE_FORBIDDEN') {
        void store.saveDetectedCapabilities({ researchList: true, researchScopeMissing: true });
        return { supported: false, scopeMissing: true, error: describeError(err, t) };
      }

      return { supported: false, error: describeError(err, t) };
    }
  }

  return { checkSourceDuplicate, checkResearchDuplicate };
}
