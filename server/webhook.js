import { randomBytes } from "node:crypto";
import { config, enabled } from "./config.js";

// Whether Jellyfin's webhook is set up right, answered from Settings rather than from two logs. Three
// parts: a test that the address leads back to this Hikari, a list of what would stop an update being
// written, and the last call that actually arrived.
//
// Kept in memory. It is a setup aid, and a restart asking Jellyfin to call again is no loss.

export const HOOK_PATH = "/api/hooks/jellyfin";
export const PROBE_HEADER = "x-hikari-probe";

// Kept apart, so a stranger knocking on the port cannot replace the record of a call that worked.
let lastCall = null;
let lastRefused = null;

export function recordCall(result) {
  lastRefused = null;
  lastCall = {
    at: Date.now(),
    event: String(result.event ?? "unknown").slice(0, 60),
    outcome: result.updated ? "updated" : result.ignored ? "ignored" : "test",
    reason: result.reason ?? null,
    title: result.title ?? null,
    progress: result.progress ?? null
  };
}

export function recordFailure(event, message) {
  lastRefused = null;
  lastCall = { at: Date.now(), event: String(event || "unknown").slice(0, 60), outcome: "failed", reason: message, title: null, progress: null };
}

/** Only the kind of refusal is kept: nothing an unauthenticated caller sent is stored or shown. */
export function recordRefusal(status, { hasCredential }) {
  const reason =
    status === 403 ? "content-type" : status === 401 ? (config.token ? (hasCredential ? "wrong-token" : "no-token") : "login-without-token") : null;
  if (reason) lastRefused = { at: Date.now(), reason };
}

/** What would keep a finished episode from reaching AniList, whatever Jellyfin sends. */
export function problems() {
  const found = [];
  if (!enabled.anilistList) found.push("anilist-token-missing");
  if (!config.anilist.allowWrites) found.push("anilist-writes-off");
  if (!config.anilist.scrobble) found.push("scrobbling-off");
  if (!enabled.jellyfin) found.push("jellyfin-not-configured");
  if (config.auth.enabled && !config.token) found.push("login-without-token");
  return found;
}

// How a container on the same Docker network reaches this one, going by the name every compose file
// here gives it. A guess, which is why Settings tests it before recommending it.
const dockerUrl = () => `http://hikari:${config.port}${HOOK_PATH}`;

export const status = () => ({ problems: problems(), lastCall, lastRefused, dockerUrl: dockerUrl() });

// One-time values this process sent out. A call carrying one came from here, so its arrival proves
// the address leads back to this Hikari, without the API token ever being sent to an address someone
// typed into a form.
const pending = new Map();

export function claimProbe(value) {
  if (!value || !pending.has(value)) return false;
  pending.set(value, true);
  return true;
}

/** Calls the address the way Jellyfin would, less the token. The URL has already been validated. */
export async function probe(url, { timeout = 10000 } = {}) {
  if (new URL(url).pathname !== HOOK_PATH) {
    return { ok: false, error: `the address has to end in ${HOOK_PATH}` };
  }
  const nonce = randomBytes(24).toString("base64url");
  pending.set(nonce, false);
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", [PROBE_HEADER]: nonce },
      body: JSON.stringify({ event: "Test" }),
      // Not followed: a redirected POST usually arrives as a GET, so Jellyfin's would fail here too.
      redirect: "manual",
      signal: AbortSignal.timeout(timeout)
    });
    await res.body?.cancel();
    if (pending.get(nonce)) return { ok: true };
    if (res.status >= 300 && res.status < 400) {
      return { ok: false, error: "that address redirects somewhere else. Use the final one, usually https:// instead of http://" };
    }
    return {
      ok: false,
      error: `something answered (${res.status}), but the call never reached this Hikari. A proxy or its own login page may be in the way, or the address belongs to something else`
    };
  } catch (err) {
    const timedOut = err.name === "TimeoutError";
    const code = err.cause?.code;
    return {
      ok: false,
      error: timedOut ? "no answer within 10 seconds" : `nothing could be reached there${code ? ` (${code})` : ""}`
    };
  } finally {
    pending.delete(nonce);
  }
}
