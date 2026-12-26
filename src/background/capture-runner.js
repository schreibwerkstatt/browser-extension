/**
 * Fuehrt einen Erfassungsauftrag aus.
 *
 * Zwei Wege:
 *   A) `POST /capture` — ein transaktionaler, idempotenter Request.
 *   B) Fallback — `POST /research`, `POST /sources`, `POST /sources/:id/link`
 *      und die Anhaenge, jeweils einzeln.
 *
 * Der Fortschritt wird in `job.progress` festgehalten. Ein Wiederholungs-
 * versuch setzt dort fort, wo er abgebrochen ist; ein bereits angelegtes
 * Recherche-Item wird nie ein zweites Mal erzeugt.
 */

import { ApiError, isRouteMissing } from '../shared/errors.js';
import { droppedIdentifiers } from '../shared/identifiers.js';
import { LIMITS, jsonByteLength, validateBinarySize } from '../shared/limits.js';
import {
  buildCapturePayload,
  buildResearchPayload,
  buildSourcePayload,
  unifiedCaptureFits,
  validateIntent,
  wantsResearch,
  wantsSource,
} from '../shared/payloads.js';

/**
 * @typedef {object} RunContext
 * @property {ReturnType<typeof import('./api-client.js').createApiClient>} api
 * @property {{capture: boolean, byUrl: boolean, captureUrls?: boolean}} capabilities
 * @property {(event: string, detail?: Record<string, any>) => void} [log]
 * @property {(name: 'capture'|'byUrl') => void} [onCapabilityMissing]
 * @property {(progress: import('../shared/config.js').CaptureProgress) => Promise<void>|void} [onProgress]
 *   Nach jedem gelungenen Teilschritt aufgerufen, damit der Fortschritt einen
 *   Worker-Neustart mitten im Auftrag ueberlebt. Ohne ihn stuende ein schon
 *   angelegtes Fundstueck nur im Arbeitsspeicher — der naechste Versuch legte
 *   es ein zweites Mal an.
 */

/**
 * @param {RunContext} ctx
 * @param {import('../shared/config.js').CaptureProgress} progress
 */
async function checkpoint(ctx, progress) {
  if (ctx.onProgress) await ctx.onProgress(progress);
}

/**
 * Wirft einen Fehler, der wie ein Server-400 aussieht, damit die Queue ihn
 * als endgueltig behandelt und die UI ihn wie jeden anderen Fehler anzeigt.
 *
 * @param {import('../shared/limits.js').ValidationProblem[]} problems
 */
function throwValidation(problems) {
  const first = problems[0];
  throw new ApiError({
    status: 400,
    code: 'CLIENT_VALIDATION_FAILED',
    params: { field: first.field, rule: first.key, ...(first.params || {}) },
    message: `${first.field}: ${first.key}`,
  });
}

/**
 * Kennung eines eben angelegten Datensatzes — oder ein Fehler.
 *
 * Eine Antwort ohne `id` beweist nicht, dass etwas gespeichert wurde. Ohne diese
 * Pruefung gaelte der Auftrag als erledigt und verliesse die Warteschlange.
 *
 * @param {any} record
 * @returns {number|string}
 */
function requireId(record) {
  const id = record && typeof record === 'object' ? record.id : undefined;
  if (id === undefined || id === null || id === '') {
    throw new ApiError({ status: 200, code: 'CLIENT_UNEXPECTED_RESPONSE', message: 'response without id' });
  }
  return id;
}

/**
 * @param {import('../shared/config.js').CaptureJob} job
 * @param {RunContext} ctx
 * @returns {Promise<import('../shared/config.js').CaptureProgress>}
 */
export async function runCaptureJob(job, ctx) {
  const { intent, progress } = job;
  const { api, capabilities, log = () => {} } = ctx;

  const untouched = !progress.researchItemId && !progress.sourceId;
  if (untouched) {
    const problems = validateIntent(intent);
    if (problems.length) throwValidation(problems);
  }

  if (capabilities.capture && untouched && unifiedCaptureFits(intent, capabilities)) {
    const done = await tryUnifiedCapture(job, ctx);
    if (done) return progress;
  }

  // -------------------------------------------------------------- Recherche
  if (wantsResearch(intent.mode) && !progress.researchItemId) {
    const { payload } = buildResearchPayload(intent);
    const item = await createResearchItem(payload, ctx, job.id);
    progress.researchItemId = requireId(item?.research_item ?? item);
    progress.researchCreated = true;
    progress.via = progress.via || 'split';
    log('research-created', { id: progress.researchItemId });
    await checkpoint(ctx, progress);
  }

  // ----------------------------------------------------------------- Quelle
  if (wantsSource(intent.mode) && !progress.sourceId) {
    await createOrReuseSource(job, ctx);
    await checkpoint(ctx, progress);
  }

  // Verknuepfung nachziehen (eigener Request laut Vertrag).
  if (
    wantsSource(intent.mode) &&
    progress.sourceId &&
    intent.bookId &&
    !progress.linkedBookIds.includes(intent.bookId)
  ) {
    await api.linkSource(progress.sourceId, intent.bookId);
    progress.linkedBookIds.push(intent.bookId);
    progress.sourceLinked = true;
    log('source-linked', { id: progress.sourceId, bookId: intent.bookId });
    await checkpoint(ctx, progress);
  }

  // --------------------------------------------------------------- Anhaenge
  await uploadAttachments(job, ctx);

  return progress;
}

/**
 * @param {import('../shared/config.js').CaptureJob} job
 * @param {RunContext} ctx
 * @returns {Promise<boolean>} true, wenn der Ein-Request-Pfad genuegt hat
 */
async function tryUnifiedCapture(job, ctx) {
  const { intent, progress } = job;
  const { api, capabilities, log = () => {}, onCapabilityMissing } = ctx;

  const { payload } = buildCapturePayload(intent, { withUrls: capabilities.captureUrls });

  // Der JSON-Koerper laeuft in den Body-Parser, nicht in die Route: 256 kB
  // ueberschritten heisst `413` OHNE `error_code`, als HTML-Seite. Vorher
  // pruefen, damit die Meldung den Grund nennt.
  const bytes = jsonByteLength(payload);
  if (bytes > LIMITS.CAPTURE_JSON_MAX_BYTES) {
    throw new ApiError({
      status: 413,
      code: 'CLIENT_PAYLOAD_TOO_LARGE',
      params: { max: LIMITS.CAPTURE_JSON_MAX_BYTES, actual: bytes },
      message: `capture payload ${bytes} bytes`,
    });
  }

  let result;
  try {
    result = (await captureOnce(api, payload, log, job.id)) || {};
  } catch (error) {
    const err = /** @type {any} */ (error);
    if (isRouteMissing(err)) {
      log('capture-endpoint-missing');
      if (onCapabilityMissing) onCapabilityMissing('capture');
      return false; // auf den Vier-Request-Pfad zurueckfallen
    }
    throw error;
  }

  {
    // Erst pruefen, dann verbuchen: fehlt ein Teil, ist nichts bewiesen.
    if (wantsResearch(intent.mode)) requireId(result.research_item);
    if (wantsSource(intent.mode)) requireId(result.source);
    progress.via = 'capture';

    // Der Vertrag antwortet mit drei Flags — `research_created`,
    // `source_created`, `source_linked`. Sie sind die einzige Grundlage fuer
    // „war schon drin"; ein `created` gibt es nicht.
    if (result.research_item) {
      progress.researchItemId = result.research_item.id ?? null;
      progress.researchCreated = result.research_created !== false;
    }
    if (result.source) {
      progress.sourceId = result.source.id ?? null;
      progress.sourceCreated = result.source_created !== false;
      // Nur an einer NEUEN Quelle ist ein leeres Feld ein Verlust; eine
      // wiederverwendete behaelt ihre eigenen Angaben.
      if (progress.sourceCreated) {
        const dropped = droppedIdentifiers(payload, result.source);
        if (dropped.length) progress.identifiersDropped = dropped;
      }
      // `source_linked` heisst „DIESER Aufruf hat verknuepft" — `false` also
      // „hing schon am Buch", nicht „haengt nicht dran". Der Aufruf ist
      // transaktional; in beiden Faellen ist die Quelle danach am Buch, deshalb
      // wird `linkedBookIds` unabhaengig vom Flag gesetzt und der eigene
      // `/link`-Request entfaellt.
      progress.sourceLinked = result.source_linked !== false;
      if (intent.bookId && !progress.linkedBookIds.includes(intent.bookId)) {
        progress.linkedBookIds.push(intent.bookId);
      }
    }

    log('capture-unified', {
      researchCreated: progress.researchCreated,
      sourceCreated: progress.sourceCreated,
      sourceLinked: progress.sourceLinked,
    });
    await checkpoint(ctx, progress);
  }

  // Bewusst AUSSERHALB des try oben: ein HTML-404 eines Upload-Pfads sagt
  // nichts ueber `/capture`, das gerade funktioniert hat. Laege der Upload im
  // try, schaltete `isRouteMissing` den Ein-Request-Pfad faelschlich ab.
  await uploadAttachments(job, ctx);
  return true;
}

/**
 * `POST /capture`, bei `409 CITEKEY_TAKEN` genau einmal wiederholt.
 *
 * Auf diesem Pfad heisst der Code laut Vertrag nur: zwei gleichzeitige
 * Anfragen haben um denselben automatisch vergebenen Schluessel gerungen
 * (`/capture` nimmt keinen `citekey` an). Der zweite Anlauf vergibt einen
 * neuen; der Auftrag als „endgueltig gescheitert" waere falsch.
 *
 * @param {RunContext['api']} api
 * @param {Record<string, any>} payload
 * @param {(event: string, detail?: Record<string, any>) => void} log
 * @param {string} idempotencyKey deckt die Wiederholung nach Stunden ab; das
 *   Doppelklick-Fenster des Servers reicht nur zehn Minuten. Eine
 *   Fehlerantwort belegt den Schluessel nicht.
 */
async function captureOnce(api, payload, log, idempotencyKey) {
  try {
    return await api.capture(payload, { idempotencyKey });
  } catch (error) {
    if (/** @type {any} */ (error).code !== 'CITEKEY_TAKEN') throw error;
    log('capture-citekey-race-retry');
    return api.capture(payload, { idempotencyKey });
  }
}

/**
 * `POST /research` — und die Antwort auf `409 DUPLICATE_URL`.
 *
 * Seit dem Server-Release v4.15.0 lehnt `POST /research` ein Fundstueck ab,
 * dessen URL schon an einem nicht archivierten Fundstueck desselben Buchs
 * haengt. Fuer diese Erweiterung ist das kein Fehler: zwei Zitate aus derselben
 * Seite sind zwei Funde, und genau so verhaelt sich `POST /capture` — der Weg
 * erster Wahl. Der Nutzer hat die Seite trotz des Dubletten-Hinweises im Popup
 * erfasst; also wird einmal mit `allow_duplicate: true` nachgesendet.
 *
 * Das Feld geht NUR im zweiten Anlauf mit: ein Server, der `DUPLICATE_URL`
 * sendet, kennt es per Vertrag; einem aelteren wird es nie gezeigt.
 *
 * Beide Anlaeufe tragen den Auftrag als `Idempotency-Key`. Geht die Antwort
 * verloren, nachdem der Server schon angelegt hat, bekaeme die Wiederholung
 * sonst `DUPLICATE_URL` auf das EIGENE Fundstueck — und das Nachsenden legte es
 * ein zweites Mal an. Der Server prueft den Schluessel vor der Dublette.
 *
 * @param {Record<string, any>} payload
 * @param {RunContext} ctx
 * @param {string} idempotencyKey
 */
async function createResearchItem(payload, ctx, idempotencyKey) {
  const { api, log = () => {} } = ctx;
  try {
    return await api.createResearchItem(payload, { idempotencyKey });
  } catch (error) {
    const err = /** @type {any} */ (error);
    if (err.code !== 'DUPLICATE_URL') throw error;
    log('research-duplicate-url', {
      existingId: err.params?.existing_id ?? null,
    });
    return api.createResearchItem({ ...payload, allow_duplicate: true }, { idempotencyKey });
  }
}

/**
 * Legt die Quelle an — oder verwendet eine schon vorhandene wieder.
 *
 * @param {import('../shared/config.js').CaptureJob} job
 * @param {RunContext} ctx
 */
async function createOrReuseSource(job, ctx) {
  const { intent, progress } = job;
  const { api, capabilities, log = () => {}, onCapabilityMissing } = ctx;

  // Doppelte Quelle vermeiden, wenn der Server es hergibt.
  if (capabilities.byUrl && (intent.normalizedUrl || intent.url)) {
    try {
      const found = await api.findSourceByUrl(intent.normalizedUrl || intent.url, intent.bookId);
      if (found && found.source && found.source.id) {
        progress.sourceId = found.source.id;
        // Wiederverwendet, nicht angelegt — genau das soll der Nutzer erfahren.
        progress.sourceCreated = false;
        progress.via = progress.via || 'split';
        if (found.linked_to_book && intent.bookId && !progress.linkedBookIds.includes(intent.bookId)) {
          progress.linkedBookIds.push(intent.bookId);
          progress.sourceLinked = true;
        }
        // Eine vorhandene Quelle behaelt ihren Schluessel. Den getippten still
        // fallen zu lassen waere derselbe Verlust wie bei `CITEKEY_TAKEN`.
        const wanted = (intent.source?.citekey || '').trim();
        if (wanted && wanted !== found.source.citekey) progress.citekeyNotApplied = wanted;
        log('source-reused', { id: progress.sourceId });
        return;
      }
    } catch (error) {
      const err = /** @type {any} */ (error);
      if (isRouteMissing(err) && onCapabilityMissing) onCapabilityMissing('byUrl');
      // 404 heisst hier schlicht: noch nicht in der Bibliothek. Weitermachen.
      if (err.status !== 404 && err.status !== 405) throw error;
    }
  }

  const { payload } = buildSourcePayload(intent);

  let source;
  try {
    source = await api.createSource(payload);
  } catch (error) {
    const err = /** @type {any} */ (error);
    if (err.code === 'CITEKEY_TAKEN' && payload.citekey) {
      // Vertragsgemaess: ohne citekey erneut senden, Server vergibt einen.
      //
      // Den Schluessel hat der Nutzer selbst eingetippt — dass er nicht
      // uebernommen wurde, gehoert an den Auftrag und von dort in die
      // Quittung. Ohne diesen Vermerk meldet die Erweiterung „gespeichert"
      // ueber eine Quelle, die unter einem anderen Schluessel liegt als dem
      // gewaehlten. Genau dieser stille Verlust ist auch die Begruendung
      // dafuer, dass ein Auftrag mit `citekey` ueberhaupt diesen Weg nimmt
      // (siehe `unifiedCaptureFits` in `shared/payloads.js`) — dann darf er hier nicht doch passieren.
      log('citekey-taken-retry', { citekey: payload.citekey });
      progress.citekeyDropped = payload.citekey;
      const { citekey, ...withoutCitekey } = payload;
      source = await api.createSource(withoutCitekey);
    } else {
      throw error;
    }
  }

  progress.sourceId = requireId(source);
  progress.sourceCreated = true;
  progress.via = progress.via || 'split';
  log('source-created', { id: progress.sourceId });
}

/**
 * Screenshot und PDF nachreichen.
 *
 * Die Groesse wird VOR dem Request geprueft. Nicht aus Hoeflichkeit: Body-Parser
 * und Route haben dieselbe Schwelle, der Parser kommt zuerst, und was er
 * zurueckgibt, ist ein `413` ohne `error_code` als HTML-Seite. Ohne die Pruefung
 * hier bekaeme der Nutzer „Der Server hat die Uebertragung abgebrochen" statt
 * „das PDF ist zu gross".
 *
 * Beide Endpunkte heissen `doc` — auch der der Quelle. `/sources/:id/pdf` gibt
 * es nicht.
 *
 * @param {import('../shared/config.js').CaptureJob} job
 * @param {RunContext} ctx
 */
async function uploadAttachments(job, ctx) {
  const { intent, progress } = job;
  const { api, log = () => {} } = ctx;
  const attachments = intent.attachments || {};

  if (attachments.screenshot && progress.researchItemId && !progress.imageUploaded) {
    const { bytes, contentType } = attachments.screenshot;
    const data = toBinary(bytes);
    throwIfTooLarge(byteLength(data), 'image');
    await api.uploadResearchImage(progress.researchItemId, data, contentType || 'image/jpeg');
    progress.imageUploaded = true;
    log('image-uploaded', { id: progress.researchItemId });
    await checkpoint(ctx, progress);
  }

  if (attachments.pdf && !progress.pdfUploaded) {
    const data = toBinary(attachments.pdf.bytes);
    throwIfTooLarge(byteLength(data), 'doc');
    const name = attachments.pdf.name || '';
    if (progress.sourceId) {
      await api.uploadSourceDoc(progress.sourceId, data, name);
      progress.pdfUploaded = true;
      log('source-doc-uploaded', { sourceId: progress.sourceId });
    } else if (progress.researchItemId) {
      await api.uploadResearchDoc(progress.researchItemId, data, name);
      progress.pdfUploaded = true;
      log('research-doc-uploaded', { researchItemId: progress.researchItemId });
    }
    if (progress.pdfUploaded) await checkpoint(ctx, progress);
  }
}

/**
 * @param {Uint8Array|ArrayBuffer} data
 * @returns {number}
 */
function byteLength(data) {
  return data.byteLength;
}

/**
 * @param {number} bytes
 * @param {'image'|'doc'} kind
 */
function throwIfTooLarge(bytes, kind) {
  const problem = validateBinarySize(bytes, kind);
  if (!problem) return;
  throw new ApiError({
    status: 413,
    code: kind === 'image' ? 'CLIENT_IMAGE_TOO_LARGE' : 'CLIENT_DOC_TOO_LARGE',
    params: problem.params,
    message: `${kind} ${bytes} bytes`,
  });
}

/**
 * Anhaenge liegen in der Queue als base64 (JSON-faehig). Fuer den Versand
 * werden sie wieder zu Bytes.
 *
 * @param {string|Uint8Array|ArrayBuffer} value
 * @returns {Uint8Array|ArrayBuffer}
 */
export function toBinary(value) {
  if (value instanceof Uint8Array || value instanceof ArrayBuffer) return value;
  if (typeof value !== 'string') throw new TypeError('attachment must be base64 or binary');
  const binary = atob(value);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/**
 * @param {ArrayBuffer|Uint8Array} buffer
 * @returns {string} base64
 */
export function toBase64(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, /** @type {any} */ (bytes.subarray(i, i + chunk)));
  }
  return btoa(binary);
}
