/**
 * Fehlercode -> Text und Verhalten.
 *
 * Zwei Regeln aus der Spezifikation:
 *  - Der `error_code` wird IMMER mit angezeigt, damit Support moeglich ist.
 *  - Auth-Fehler werden nie stillschweigend wiederholt.
 *
 * Dieses Modul kennt `chrome.i18n` nicht; es liefert nur Schluessel.
 * Das Uebersetzen macht der Aufrufer (siehe `shared/i18n.js`).
 */

/** Fehler mit strukturierter Server-Antwort. */
export class ApiError extends Error {
  /**
   * @param {object} init
   * @param {number} [init.status]
   * @param {string} [init.code]
   * @param {Record<string, any>} [init.params]
   * @param {string} [init.message]
   * @param {boolean} [init.networkError]
   * @param {unknown} [init.cause]
   */
  constructor({ status = 0, code = '', params = {}, message = '', networkError = false, cause } = {}) {
    super(message || code || `HTTP ${status}`);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.params = params;
    this.networkError = networkError;
    if (cause !== undefined) this.cause = cause;
    /** Antwort war JSON — unterscheidet ein fachliches 404 vom Express-404. */
    this.jsonBody = false;
    /** Die ersten 500 Zeichen der Antwort, fuer die Faehigkeits-Erkennung. */
    this.bodyText = '';
    /** Angefragter Pfad; der Scope-Fehlercode sagt nicht, welcher Scope fehlt. */
    this.path = '';
  }

  toJSON() {
    return {
      name: this.name,
      status: this.status,
      code: this.code,
      params: this.params,
      networkError: this.networkError,
      message: this.message,
    };
  }
}

/**
 * **Die** Fehlercode-Tabelle: alles, was der Client ueber einen Code weiss.
 *
 *  - `key`       i18n-Schluessel der Meldung.
 *  - `terminal`  Wiederholen ist sinnlos: dieselbe Anfrage bekommt dieselbe
 *                Antwort, der Nutzer muss handeln.
 *  - `retry`     Wiederholen lohnt sich, obwohl der HTTP-Status es nicht sagt.
 *  - `fields`    Platzhalter der Meldung in der Reihenfolge des Textes. Ohne
 *                Angabe gilt die Schluesselreihenfolge des JSON — die ist bei
 *                mehreren Werten Zufall.
 *
 * Sie deckt den dokumentierten Vertrag vollstaendig ab (Mutterprojekt,
 * `docs/clients.md`, Abschnitt „Dritter Client"). Alle Meldungen kommen von
 * hier; nirgends im Client wird ein Code in einer `if`-Kette geprueft, um Text
 * auszuwaehlen. Wer einen Code hinzufuegt, fuegt ihn hier hinzu — und nur hier.
 *
 * Codes, die hier NICHT stehen, sind keine Luecke, die man mit einer Annahme
 * fuellt: sie fallen auf `err_unmapped_code` und nennen sich selbst, damit der
 * naechste Abgleich sie findet statt sie zu erraten.
 */
/** @type {Readonly<Record<string, {key: string, terminal?: boolean, retry?: boolean, fields?: readonly string[]}>>} */
const ERROR_CODES = Object.freeze({
  // ----------------------------------------------------- Auth und Berechtigung
  /** Token fehlt, unbekannt, widerrufen, abgelaufen — oder Konto gesperrt. */
  NOT_LOGGED_IN: { key: 'err_not_logged_in', terminal: true },
  /**
   * ALTLAST, kein Vertragscode mehr: so antworteten die `/research`-Routen
   * aelterer Server. Heute kommt die 401 dort aus dem Buch-Guard, und zwar als
   * `NOT_LOGGED_IN` („keinen zweiten Code fuer dieselbe Lage", docs/clients.md).
   * Bleibt stehen, weil selbst gehostete Instanzen nicht im Gleichschritt
   * aktualisiert werden.
   */
  LOGIN_REQ: { key: 'err_not_logged_in', terminal: true },
  /**
   * Methode+Pfad stehen nicht in der Allowlist DIESES Tokens. Aussage ueber das
   * Token, nicht ueber das Buch — das Gate sitzt vor der Route, es wurde nichts
   * gelesen und nichts geschrieben.
   */
  DEVICE_SCOPE_FORBIDDEN: { key: 'err_device_scope_forbidden', terminal: true },
  /** Festes Demo-Token; mit einem capture-Token gar nicht erreichbar. */
  DEMO_TOKEN_FIXED: { key: 'err_demo_token_fixed', terminal: true },

  // ------------------------------------------------------------- Buchzugriff
  /**
   * Buch existiert nicht ODER keine Zugriffsrolle. Der Server unterscheidet das
   * absichtlich nicht, damit fremde Buch-Ids nicht abfragbar sind — deshalb gibt
   * es hier auch keine zwei Meldungen.
   */
  NO_BOOK_ACCESS: { key: 'err_no_book_access', terminal: true },
  /** Rolle zu niedrig. Traegt `detail: { actual, required }`. */
  INSUFFICIENT_ROLE: { key: 'err_insufficient_role', terminal: true, fields: ['actual', 'required'] },
  /** `book_id` keine positive Ganzzahl (nur auf `:book_id`-URL-Routen). */
  INVALID_BOOK_ID: { key: 'err_invalid_id', terminal: true },
  /** `book_id` fehlt oder ist ungueltig (`POST /capture`, `POST /research`). */
  BOOKID_REQ: { key: 'err_bookid_req', terminal: true },
  /** `book_id`/`:id` fehlt oder ist keine positive Ganzzahl. */
  INVALID_ID: { key: 'err_invalid_id', terminal: true },

  // -------------------------------------------------------------- Nutzdaten
  /** Wert nicht in der Whitelist. `params: { field, allowed }`. */
  INVALID_VALUE: { key: 'err_invalid_value', terminal: true, fields: ['field', 'allowed'] },
  /**
   * URL nicht http(s), nicht normalisierbar oder ueber 2000 Zeichen
   * (`params: { max }`). Abgelehnt wird der ganze Request; gekuerzt wird nie.
   * `max` steht fest im Text, eingesetzt wird nichts.
   */
  INVALID_URL: { key: 'err_invalid_url', terminal: true, fields: [] },
  /** `title`/`body`/`source` weder String noch `null`. `params: { field }`. */
  INVALID_FIELD: { key: 'err_invalid_field', terminal: true, fields: ['field'] },
  /**
   * `POST /research`: eine der URLs haengt schon an einem Fundstueck dieses
   * Buchs. Traegt `existing_id`. Der Ablauf antwortet darauf selbst (einmal mit
   * `allow_duplicate: true`, siehe `capture-runner.js`) — die Meldung ist fuer
   * den Fall, dass er es nicht kann.
   */
  DUPLICATE_URL: { key: 'err_duplicate_url', terminal: true },
  /** Fundstueck ohne Titel, Text und URL. */
  EMPTY: { key: 'err_empty', terminal: true },
  /** Quelle ohne Titel und ohne Person. */
  SOURCE_IDENTITY_REQ: { key: 'err_source_identity_req', terminal: true },
  /** Den Fall behandelt der Ablauf selbst (erneut ohne `citekey`). */
  CITEKEY_TAKEN: { key: 'err_citekey_taken', terminal: true, fields: ['citekey'] },
  /** `POST /sources`: Werktitel ist nur eine Webadresse. `params: { field }`. */
  CONTAINER_TITLE_URL: { key: 'err_container_title_url', terminal: true },

  // --------------------------------------------------------------- Anhaenge
  ITEM_NOT_FOUND: { key: 'err_item_not_found', terminal: true },
  NO_IMAGE: { key: 'err_no_image', terminal: true },
  IMAGE_INVALID: { key: 'err_image_invalid', terminal: true },
  NO_DOC: { key: 'err_no_doc', terminal: true },
  /**
   * PDF > 25 MB. In der Praxis nie zu sehen: der Body-Parser hat dieselbe
   * Schwelle und gewinnt — dann kommt ein 413 OHNE `error_code`. Wer nur auf
   * diesen Code prueft, faengt den Fall nie; siehe `STATUS_MESSAGE_KEYS[413]`.
   */
  DOC_TOO_LARGE: { key: 'err_doc_too_large', terminal: true },
  DOC_NOT_PDF: { key: 'err_doc_not_pdf', terminal: true },
  DOC_UNREADABLE: { key: 'err_doc_unreadable', terminal: true },
  /** Quelle gehoert einem anderen Konto — Bibliotheks-Hoheit, nicht Buchrecht. */
  NOT_SOURCE_OWNER: { key: 'err_not_source_owner', terminal: true },

  // ----------------------------------------------------- Voruebergehend (503)
  /** `GET /research?q=`: Volltextsuche gescheitert — keine ungefilterte Liste. */
  SEARCH_FAILED: { key: 'err_search_failed' },
  /** Server startet gerade neu (Deploy). Es wurde nichts geschrieben. */
  SHUTTING_DOWN: { key: 'err_shutting_down' },

  // ------------------------------------------------------------ Quellenpfade
  URL_REQ: { key: 'err_url_req', terminal: true },
  /** Auf `GET /sources/by-url` der Normalfall „kenne ich nicht", kein Fehler. */
  NOT_FOUND: { key: 'err_not_found' },

  // ------------------------------------------------- Register-Abfrage (lookup)
  // `INVALID_DOI`/`INVALID_ISBN` sendet seit v7.3.0 auch `POST /sources`.
  LOOKUP_PARAM_REQUIRED: { key: 'err_lookup_param_required', terminal: true },
  LOOKUP_PARAM_AMBIGUOUS: { key: 'err_lookup_param_ambiguous', terminal: true },
  INVALID_DOI: { key: 'err_invalid_doi', terminal: true },
  INVALID_ISBN: { key: 'err_invalid_isbn', terminal: true },
  LOOKUP_NOT_FOUND: { key: 'err_lookup_not_found', terminal: true },
  LOOKUP_UNAVAILABLE: { key: 'err_lookup_unavailable' },
  LOOKUP_FAILED: { key: 'err_lookup_failed' },

  // ------------------------------------------------------------- Eigene Codes
  // Nicht vom Server, sondern von dieser Erweiterung erzeugt. Sie stehen mit in
  // der Map, weil sonst genau die Faelle als „Unbekannter Fehler" erscheinen,
  // die wir selbst am besten erklaeren koennten.
  NO_SERVER_CONFIGURED: { key: 'err_no_server_configured', terminal: true },
  NO_TOKEN_CONFIGURED: { key: 'err_no_token_configured', terminal: true },
  TIMEOUT: { key: 'err_status_timeout' },
  CLIENT_VALIDATION_FAILED: { key: 'err_client_validation_failed', terminal: true },
  CLIENT_IMAGE_TOO_LARGE: { key: 'err_client_image_too_large', terminal: true },
  CLIENT_DOC_TOO_LARGE: { key: 'err_client_doc_too_large', terminal: true },
  CLIENT_PAYLOAD_TOO_LARGE: { key: 'err_client_payload_too_large', terminal: true },
  /** Auftrag wurde fuer einen anderen Server erfasst — angehalten, nicht umgeleitet. */
  CLIENT_SERVER_CHANGED: { key: 'err_client_server_changed', terminal: true },
  /** Serverwechsel ohne neues Token: das alte ginge sonst an den fremden Host. */
  CLIENT_TOKEN_REQUIRED: { key: 'err_client_token_required', terminal: true },
  /**
   * 2xx, aber nicht die Antwort des Servers: Anmeldeseite eines Proxys, WLAN-
   * Portal, Datensatz ohne `id`. Nichts gilt als gespeichert; wiederholen.
   */
  CLIENT_UNEXPECTED_RESPONSE: { key: 'err_client_unexpected_response', retry: true },
  HARVEST_FAILED: { key: 'err_harvest_failed' },
  NO_ACTIVE_TAB: { key: 'err_no_active_tab' },
  INVALID_SERVER_URL: { key: 'err_invalid_server_url', terminal: true },
  // Interner Fehler, kein Serverproblem. Ohne Eintrag wuerde `err_unmapped_code`
  // dem Server etwas anhaengen, was in der Erweiterung schiefgegangen ist.
  UNKNOWN_MESSAGE: { key: 'err_unknown_message' },
});

/** Code -> i18n-Schluessel, abgeleitet; die Tests halten sie gegen den Vertrag. */
export const ERROR_MESSAGE_KEYS = Object.freeze(
  Object.fromEntries(Object.entries(ERROR_CODES).map(([code, entry]) => [code, entry.key])),
);

/**
 * Fallback nach HTTP-Status, wenn der Server keinen Code mitschickt.
 *
 * Das ist kein Notnagel, sondern ein regulaerer Pfad: der Server hat keinen
 * globalen Express-Fehler-Handler, deshalb antwortet der Body-Parser mit
 * Express' Default — **HTML ohne `error_code`**. Zwei Faelle, beide echt:
 *
 *   413  Koerper ueber dem Parser-Limit (PDF > 25 MB, Bild > 12 MB, JSON > 256 kB)
 *   400  JSON-Koerper syntaktisch kaputt
 */
const STATUS_MESSAGE_KEYS = Object.freeze({
  400: 'err_status_400',
  401: 'err_not_logged_in',
  403: 'err_status_403',
  404: 'err_status_404',
  405: 'err_status_404',
  408: 'err_status_timeout',
  409: 'err_status_409',
  // Kein `error_code` heisst hier verlaesslich: der Parser hat abgebrochen,
  // also war eine Datei oder der JSON-Koerper zu gross.
  413: 'err_payload_too_large',
  415: 'err_unsupported_media_type',
  429: 'err_rate_limited',
  500: 'err_server_error',
  502: 'err_server_error',
  503: 'err_server_error',
  504: 'err_status_timeout',
});

/** HTTP-Status, die ein Wiederholen rechtfertigen. */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504, 507, 522, 524]);

/**
 * Normalisiert den Code eines Fehlers auf die Schreibweise der Map.
 * @param {{code?: string}} error
 * @returns {string}
 */
function codeOf(error) {
  return typeof error.code === 'string' ? error.code.trim().toUpperCase() : '';
}

/**
 * @param {{status?: number, code?: string, networkError?: boolean}} error
 * @returns {string} i18n-Schluessel
 */
export function messageKeyForError(error = {}) {
  const code = codeOf(error);
  if (ERROR_CODES[code]) return ERROR_CODES[code].key;
  if (error.networkError) return 'err_network';

  // Ein Code, den diese Version nicht kennt, darf nicht hinter einem
  // Status-Text verschwinden: die Meldung nennt ihn, damit der naechste
  // Abgleich weiss, wonach er sucht.
  if (code) return 'err_unmapped_code';

  const status = Number(error.status) || 0;
  if (STATUS_MESSAGE_KEYS[status]) return STATUS_MESSAGE_KEYS[status];
  if (status >= 500) return 'err_server_error';
  if (status >= 400) return 'err_status_400';
  return 'err_unknown';
}

/**
 * Platzhalter fuer die Meldung, in der Reihenfolge, die der Text erwartet.
 *
 * Der Server benennt die Zusatzangaben je nach Route `params` oder `detail`;
 * der API-Client legt beides in `error.params` ab.
 *
 * @param {{code?: string, status?: number, params?: Record<string, any>}} error
 * @returns {string[]}
 */
export function substitutionsForError(error = {}) {
  const code = codeOf(error);
  const params = error.params && typeof error.params === 'object' ? error.params : {};

  if (messageKeyForError(error) === 'err_unmapped_code') {
    return [code, String(error.status || 0)];
  }

  const fields = ERROR_CODES[code]?.fields;
  if (fields) {
    return fields.map((field) => {
      const value = params[field];
      return value === undefined || value === null ? '?' : String(value);
    });
  }

  return Object.values(params).map((value) => String(value));
}

/**
 * Darf dieser Fehler in der Queue wiederholt werden?
 * @param {{status?: number, code?: string, networkError?: boolean}} error
 * @returns {boolean}
 */
export function isRetryable(error = {}) {
  if (error.networkError) return true;
  const known = ERROR_CODES[codeOf(error)];
  if (known?.terminal) return false;
  if (known?.retry) return true;
  const status = Number(error.status) || 0;
  if (status === 0) return true; // kein HTTP zustande gekommen
  if (RETRYABLE_STATUS.has(status)) return true;
  return status >= 500;
}

/**
 * Ist das ein Authentifizierungsproblem? Dann Token als ungueltig markieren,
 * Badge rot, Options-Seite verlinken.
 *
 * Der Vertrag kennt fuer 401 nur `NOT_LOGGED_IN`. `LOGIN_REQ` sendeten die
 * `/research`-Routen aelterer Server fuer dieselbe Lage; er bekommt deshalb
 * dieselbe Behandlung.
 *
 * @param {{status?: number, code?: string}} error
 */
export function isAuthError(error = {}) {
  const code = codeOf(error);
  if (code === 'NOT_LOGGED_IN' || code === 'LOGIN_REQ') return true;
  return Number(error.status) === 401;
}

/**
 * Fehlt dem Token ein Scope?
 *
 * `DEVICE_SCOPE_FORBIDDEN` ist der einzige Code, den der Server dafuer sendet
 * (Scope-Gate in `lib/device-auth.js`, Allowlist in `lib/device-scopes.js`).
 * WELCHER Scope fehlt, sagt der Code nicht — das entscheidet der Pfad, siehe
 * `error.path`.
 *
 * @param {{status?: number, code?: string}} error
 */
export function isScopeError(error = {}) {
  return codeOf(error) === 'DEVICE_SCOPE_FORBIDDEN';
}

/**
 * Antwortet der Server mit `404`/`405` als HTML (kein `error_code`), fehlt die
 * Route. Ein fachliches 404 hingegen traegt `error_code` (z. B. `NOT_FOUND`)
 * und bedeutet „kenne ich, aber nicht da" — kein Hinweis auf eine fehlende
 * Route. Genau dasselbe Muster steht in `capabilities.js` und `capture-runner.js`.
 *
 * @param {{status?: number, jsonBody?: boolean}} error
 */
export function isRouteMissing(error = {}) {
  return (error.status === 404 || error.status === 405) && error.jsonBody !== true;
}

/**
 * Baut den anzeigbaren Text. Der Code steht immer dabei.
 *
 * @param {{status?: number, code?: string, params?: Record<string, any>, message?: string, networkError?: boolean}} error
 * @param {(key: string, substitutions?: string[]) => string} translate
 * @returns {{ code: string, key: string, text: string, retryable: boolean, auth: boolean, scope: boolean }}
 */
export function describeError(error = {}, translate = (key) => key) {
  const key = messageKeyForError(error);
  let text = translate(key, substitutionsForError(error)) || key;

  const badge =
    (typeof error.code === 'string' && error.code) ||
    (error.networkError ? 'NETWORK' : '') ||
    (error.status ? `HTTP_${error.status}` : 'UNKNOWN');

  // Der Code steht IMMER in der Meldung — aber nie zweimal. `err_unmapped_code`
  // nennt ihn schon im Text, weil er dort die eigentliche Information ist.
  if (badge && !text.includes(badge)) text = `${text} (${badge})`;

  return {
    code: badge,
    key,
    text,
    retryable: isRetryable(error),
    auth: isAuthError(error),
    scope: isScopeError(error),
  };
}
