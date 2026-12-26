/**
 * Zugriff auf die offene Seite — nur im Moment einer Nutzeraktion (activeTab).
 */

import { ApiError } from '../shared/errors.js';
import { LIMITS } from '../shared/limits.js';

/**
 * @returns {Promise<chrome.tabs.Tab|null>}
 */
export async function activeTab() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  return tab || null;
}

/**
 * Injiziert das Ernte-Script und ruft es auf.
 *
 * Zwei Aufrufe, damit der Rueckgabewert zuverlaessig ankommt: der erste
 * laedt das Buendel, der zweite ruft die registrierte Funktion.
 *
 * @param {number} tabId
 * @param {{includeArticleText?: boolean}} [options]
 */
export async function harvestTab(tabId, options = {}) {
  await chrome.scripting.executeScript({
    target: { tabId },
    files: ['content/harvest.js'],
  });

  const results = await chrome.scripting.executeScript({
    target: { tabId },
    args: [{ includeArticleText: options.includeArticleText !== false }],
    func: (opts) => {
      const bridge = /** @type {any} */ (globalThis).__schreibwerkstatt;
      return bridge ? bridge.harvest(opts) : null;
    },
  });

  const result = results && results[0] ? results[0].result : null;
  if (!result) {
    throw new ApiError({ code: 'HARVEST_FAILED', status: 0, message: 'content script returned nothing' });
  }
  return result;
}

/**
 * Holt ein PDF im Seitenkontext.
 *
 * Der Worker selbst darf fremde Hosts nicht anfragen (keine Host-Permission
 * ausser dem App-Host). Im Seitenkontext ist ein Same-Origin-Abruf dagegen
 * erlaubt — deshalb bieten wir „PDF mitschicken" nur bei gleicher Herkunft an.
 *
 * @param {number} tabId
 * @param {string} pdfUrl
 * @returns {Promise<{base64?: string, size?: number, error?: string}>}
 */
export async function fetchPdfInPage(tabId, pdfUrl) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    args: [pdfUrl, LIMITS.DOC_MAX_BYTES],
    func: async (/** @type {string} */ url, /** @type {number} */ maxBytes) => {
      try {
        const response = await fetch(url, { credentials: 'include' });
        if (!response.ok) return { error: `HTTP_${response.status}` };
        const buffer = await response.arrayBuffer();
        if (buffer.byteLength > maxBytes) return { error: 'TOO_LARGE', size: buffer.byteLength };
        const bytes = new Uint8Array(buffer);
        // Hinter einem „PDF"-Link steckt oft eine Anmelde- oder HTML-Seite. Hier
        // faellt das auf, bevor ein Fundstueck ohne seinen Anhang entsteht.
        const head = String.fromCharCode.apply(null, bytes.subarray(0, 5));
        if (head !== '%PDF-') return { error: 'NOT_PDF', size: buffer.byteLength };
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        return { base64: btoa(binary), size: buffer.byteLength };
      } catch (error) {
        return { error: 'FETCH_FAILED' };
      }
    },
  });

  return (results && results[0] && results[0].result) || { error: 'FETCH_FAILED' };
}

/**
 * @param {number} windowId
 * @returns {Promise<{base64: string, contentType: string, size: number}>}
 */
export async function captureScreenshot(windowId) {
  const dataUrl = await chrome.tabs.captureVisibleTab(windowId, { format: 'jpeg', quality: 80 });
  const comma = dataUrl.indexOf(',');
  const base64 = dataUrl.slice(comma + 1);
  const size = Math.floor((base64.length * 3) / 4);
  if (size > LIMITS.IMAGE_MAX_BYTES) {
    throw new ApiError({ status: 400, code: 'CLIENT_IMAGE_TOO_LARGE', params: { size } });
  }
  return { base64, contentType: 'image/jpeg', size };
}
