import { config, enabled } from "./config.js";
import { cached, invalidate } from "./cache.js";
import { UpstreamError } from "./http.js";
import { timed } from "./metrics.js";
import { isAnimeTorrent } from "./health.js";

const NO_HASHES = new Map();

let session = { cookie: null, expires: 0 };

// Its own error text, because "qbittorrent responded 200" is what a wrong password used to read as.
function loginError(status, message) {
  const err = new UpstreamError("qbittorrent", status, message);
  err.message = message;
  return err;
}

// Redirects are refused, not followed: the address was validated and its redirect target was not, and
// a 307 would repeat the password there.
function refuseRedirect(res) {
  if (res.status >= 300 && res.status < 400) {
    throw loginError(res.status, "that address redirects somewhere else. Use the final one, usually https:// instead of http://");
  }
}

async function authenticate({ url, user, pass }) {
  const body = new URLSearchParams({ username: user, password: pass });
  // qBittorrent bypasses http.request() because of its cookie login, so its calls are timed here to
  // keep it in the same latency table as everything else. The body read and the status check sit
  // inside the timed block so a rejected login counts as a failed call, not a fast success.
  const res = await timed("qbittorrent", async () => {
    const response = await fetch(`${url}/api/v2/auth/login`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: url },
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(15000)
    });
    refuseRedirect(response);
    const text = (await response.text()).trim();
    if (response.status === 403) {
      throw loginError(403, "qBittorrent refused the login. After several failed attempts it blocks an address for a while: wait, or restart qBittorrent");
    }
    if (response.status === 401 || text === "Fails.") {
      throw loginError(response.status, "qBittorrent rejected that username or password");
    }
    if (!response.ok) throw new UpstreamError("qbittorrent", response.status, text);
    if (text && text !== "Ok.") throw loginError(response.status, "that address answered, but not like qBittorrent's Web UI");
    return response;
  });

  const cookie = (res.headers.getSetCookie?.() || [])
    .map(value => value.split(";")[0])
    .find(value => /^(?:QBT_)?SID/i.test(value));

  if (!cookie) throw loginError(res.status, "qBittorrent accepted the login but returned no session cookie");
  return cookie;
}

// The session belongs to the address and account it was opened with. Changing either in Settings
// used to keep the old one for up to 25 minutes, sending it to the new address and hiding a password
// that did not work.
async function login() {
  const { url, user, pass } = config.qbit;
  const owner = JSON.stringify([url, user, pass]);
  if (session.cookie && session.owner === owner && session.expires > Date.now()) return session.cookie;
  session = { cookie: null, expires: 0 };
  const cookie = await authenticate({ url, user, pass });
  session = { cookie, owner, expires: Date.now() + 25 * 60 * 1000 };
  return cookie;
}

async function readVersion(url, cookie) {
  return timed("qbittorrent", async () => {
    const res = await fetch(`${url}/api/v2/app/version`, {
      headers: { Cookie: cookie, Referer: url },
      redirect: "manual",
      signal: AbortSignal.timeout(15000)
    });
    refuseRedirect(res);
    if (!res.ok) throw new UpstreamError("qbittorrent", res.status, await res.text());
    // Shown in Settings, so only something that reads as a version is passed on.
    const version = (await res.text()).trim();
    if (!/^v?\d[\w.+-]{0,30}$/.test(version)) throw loginError(res.status, "that address answered, but not like qBittorrent's Web UI");
    return version;
  });
}

/** Signs in with values that may not be saved yet and reads the version. Touches no saved session. */
export async function test(credentials) {
  return readVersion(credentials.url, await authenticate(credentials));
}

// A qBittorrent restart invalidates the cached session, so the first call afterwards answers 403.
// One fresh login and one retry, so that call does not fail just because the client restarted.
async function api(path, form = null) {
  try {
    return await call(path, form);
  } catch (err) {
    if (err instanceof UpstreamError && err.status === 403) return call(path, form);
    throw err;
  }
}

async function call(path, form) {
  const cookie = await login();
  return timed("qbittorrent", async () => {
    const res = await fetch(`${config.qbit.url}/api/v2${path}`, {
      method: form ? "POST" : "GET",
      headers: {
        Cookie: cookie,
        Referer: config.qbit.url,
        ...(form ? { "Content-Type": "application/x-www-form-urlencoded" } : {})
      },
      body: form ? new URLSearchParams(form) : undefined,
      signal: AbortSignal.timeout(20000)
    });

    if (res.status === 403) {
      session = { cookie: null, expires: 0 };
      throw new UpstreamError("qbittorrent", 403, "session expired");
    }
    if (!res.ok) throw new UpstreamError("qbittorrent", res.status, await res.text());
    // Write endpoints answer 200 with an empty body.
    return form ? null : res.json();
  });
}

// Drops torrents from the client WITHOUT touching their data. Only ever called for torrents
// whose data is already gone (health.CLEARABLE_STATES), and the caller re-checks that against
// a fresh list first, so a stale page cannot remove a torrent that has since recovered.
// Batched so a long list does not blow the form size. A failure part-way is reported with how many
// were already removed, because those are gone either way and the caller has to say so.
export async function removeEntries(hashes) {
  if (!enabled.qbit) throw new Error("qBittorrent is not configured");
  let removed = 0;
  try {
    for (let i = 0; i < hashes.length; i += 50) {
      const batch = hashes.slice(i, i + 50);
      await api("/torrents/delete", { hashes: batch.join("|"), deleteFiles: "false" });
      removed += batch.length;
    }
    return { removed, error: null };
  } catch (err) {
    return { removed, error: err.message };
  } finally {
    invalidate("qbit:torrents");
  }
}

// The files inside one torrent: name, size, and priority (0 = not downloaded, which is what
// qBittorrent's excluded file names set).
export async function files(hash) {
  const list = await api(`/torrents/files?hash=${encodeURIComponent(hash)}`);
  return (list || []).map(file => ({ name: file.name, size: file.size ?? 0, priority: file.priority ?? 1 }));
}

// Removes torrents together with their data. Only for a copy the caller has already proven is an
// extra (see files.js); everything else in Hikari removes entries and leaves the data alone.
export async function removeWithData(hashes) {
  if (!enabled.qbit) throw new Error("qBittorrent is not configured");
  try {
    await api("/torrents/delete", { hashes: hashes.join("|"), deleteFiles: "true" });
    return { removed: hashes.length };
  } finally {
    invalidate("qbit:torrents");
  }
}

const ACTIVE = new Set(["downloading", "metaDL", "stalledDL", "queuedDL", "forcedDL", "checkingDL", "allocating"]);

export function version() {
  return cached("qbit:version", 5 * 60 * 1000, async () => {
    try {
      return await readVersion(config.qbit.url, await login());
    } catch (err) {
      // The session died with a restart of qBittorrent; one fresh login, like api() does.
      if (!session.cookie || err.status !== 403) throw err;
      session = { cookie: null, expires: 0 };
      return readVersion(config.qbit.url, await login());
    }
  });
}

export function torrents() {
  if (!enabled.qbit) return Promise.resolve([]);
  return cached("qbit:torrents", 15 * 1000, async () => {
    // 200 cut off a third of a real 305-torrent client, which hid most of what needed cleaning.
    const list = await api("/torrents/info?sort=added_on&reverse=true&limit=1000");
    return list.map(t => ({
      hash: t.hash,
      name: t.name,
      category: t.category || null,
      tags: (t.tags || "").split(",").map(x => x.trim()).filter(Boolean),
      state: t.state,
      active: ACTIVE.has(t.state),
      progress: t.progress,
      size: t.size,
      downloaded: t.downloaded,
      dlspeed: t.dlspeed,
      upspeed: t.upspeed,
      ratio: Number((t.ratio ?? 0).toFixed(3)),
      eta: t.eta,
      savePath: t.save_path,
      contentPath: t.content_path,
      addedOn: t.added_on,
      // The same rule the health panel uses, minus Sonarr's grab history (index.js adds that).
      isAnime: isAnimeTorrent({ hash: t.hash, category: t.category, savePath: t.save_path }, NO_HASHES, config.animeRoot)
    }));
  });
}
