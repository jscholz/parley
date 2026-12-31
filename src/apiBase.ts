/**
 * @fileoverview Resolves the origin that server API calls target.
 *
 * The app is served from the same origin as its API, so apiOrigin() is
 * location.origin. Server endpoints (/api, /config, /tts, /transcribe) still
 * flow through apiUrl() / apiOrigin() so there is one seam for the API host.
 */

/** Origin that hosts the server API (the page's own origin). */
export function apiOrigin(): string {
  try {
    return location.origin;
  } catch {
    return '';
  }
}

/** Build an absolute server URL from an app-absolute path (must start with '/'). */
export function apiUrl(path: string): string {
  return apiOrigin() + path;
}

/** Hostname of the API origin — used to derive the gateway WS URL. Falls
 *  back to location.hostname if the origin can't be parsed. */
export function apiHost(): string {
  try { return new URL(apiOrigin()).hostname; }
  catch { return location.hostname; }
}
