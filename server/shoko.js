import { config, enabled } from "./config.js";
import { cached, invalidate } from "./cache.js";
import { request } from "./http.js";

function api(path, options = {}) {
  if (!enabled.shoko) throw new Error("Shoko is not configured");
  return request("shoko", `${config.shoko.url}/api/v3${path}`, {
    ...options,
    headers: {
      apikey: config.shoko.key,
      Accept: "application/json",
      "Content-Type": "application/json",
      ...(options.headers || {})
    },
    timeout: 30000
  });
}

export function version() {
  return cached("shoko:version", 5 * 60 * 1000, async () => {
    const status = await api("/Init/Status");
    return status.State || "unknown";
  });
}

// Shoko is authoritative on anime episode counts because it reads AniDB, which numbers
// specials and split cours correctly where TMDB does not. One call carries every series
// plus its sizes, so this stays cheap.
export function seriesIndex() {
  if (!enabled.shoko) {
    return Promise.resolve({ byMal: new Map(), byAnidb: new Map(), byTmdb: new Map(), byTvdb: new Map(), byTvdbAll: new Map(), byShoko: new Map() });
  }

  // Paged walk of the whole library. Served stale within the grace and refreshed behind, because a
  // series index minutes old is still the right index for every title in it.
  return cached("shoko:series", 5 * 60 * 1000, async () => {
    // Shoko rejects pageSize above 100, so walk the pages.
    const items = [];
    for (let page = 1; page <= 20; page += 1) {
      const body = await api(`/Series?pageSize=100&page=${page}&includeDataFrom=AniDB`);
      const batch = body.List || [];
      items.push(...batch);
      if (batch.length < 100) break;
      if (body.Total != null && items.length >= body.Total) break;
    }

    const byMal = new Map();
    const byAnidb = new Map();
    const byTmdb = new Map();
    const byTvdb = new Map();
    // Every series per TVDB id: AniDB gives each season its own entry, and they often share one id.
    const byTvdbAll = new Map();

    for (const item of items) {
      const ids = item.IDs || {};
      const sizes = item.Sizes || {};
      const local = sizes.Local || {};
      const missing = sizes.Missing || {};
      const total = sizes.Total || {};
      const watched = sizes.Watched || {};

      const entry = {
        shokoId: ids.ID,
        name: item.Name,
        anidbId: ids.AniDB ?? null,
        malIds: ids.MAL || [],
        // Shoko records the TvDB id AniDB maps to, and Sonarr keys every series by tvdbId.
        // That pair is an exact bridge, which is what lets the Sonarr match skip title
        // similarity entirely for anything Shoko knows about.
        tvdbIds: (ids.TvDB || []).map(Number).filter(Number.isFinite),
        tmdbShowIds: ids.TMDB?.Show || [],
        onDisk: local.Episodes ?? 0,
        missing: missing.Episodes ?? 0,
        totalEpisodes: total.Episodes ?? 0,
        watched: watched.Episodes ?? 0,
        specials: { onDisk: local.Specials ?? 0, missing: missing.Specials ?? 0 },
        sources: Object.entries(sizes.FileSources || {})
          .filter(([, count]) => count > 0)
          .map(([name, count]) => ({ name, count }))
      };

      for (const mal of entry.malIds) byMal.set(Number(mal), entry);
      if (entry.anidbId) byAnidb.set(Number(entry.anidbId), entry);
      for (const tmdb of entry.tmdbShowIds) byTmdb.set(Number(tmdb), entry);
      for (const tvdb of entry.tvdbIds) {
        byTvdb.set(Number(tvdb), entry);
        byTvdbAll.set(Number(tvdb), [...(byTvdbAll.get(Number(tvdb)) || []), entry]);
      }
    }

    const byShoko = new Map(items.map(item => [item.IDs?.ID, byAnidb.get(Number(item.IDs?.AniDB))]).filter(([, entry]) => entry));
    return { byMal, byAnidb, byTmdb, byTvdb, byTvdbAll, byShoko };
  }, { staleFor: 20 * 60 * 1000 });
}

// AniList exposes idMal, and Shoko records MAL ids, so that pair is an exact bridge for
// entries whose Jellyfin item only carries an AniDB id.
export async function infoFor(anime) {
  if (!enabled.shoko) return null;

  let index;
  try {
    index = await seriesIndex();
  } catch {
    return null;
  }

  const entry = anime.malId ? index.byMal.get(Number(anime.malId)) : null;
  const via = entry ? "mal" : null;

  if (!entry) return null;
  return { ...entry, via };
}

// Every file Shoko has hashed, with whether it is linked to a series. A file with no cross
// reference is what Shoko's UI calls unrecognised: it exists, it is hashed, but AniDB never
// matched it, so it counts as a missing episode even though it is sitting on the disk.
//
// There is no server-side filter for "unlinked": `include` only takes Ignored, MediaInfo,
// XRefs, AbsolutePaths and ImportLimbo, and an unknown query parameter is silently dropped.
// An earlier version passed include_unrecognized=only and got the unfiltered total back,
// which reported every file in the collection as unrecognised.
export function fileIndex() {
  if (!enabled.shoko) return Promise.resolve({ total: 0, unlinked: 0, byTail: new Map() });

  return cached("shoko:files:index", 5 * 60 * 1000, async () => {
    const files = [];
    for (let page = 1; page <= 500; page += 1) {
      const body = await api(`/File?pageSize=100&page=${page}&include=XRefs`);
      const batch = body.List || [];
      files.push(...batch);
      if (batch.length < 100) break;
      if (body.Total != null && files.length >= body.Total) break;
    }

    const byTail = new Map();
    const unlinkedFiles = [];
    // One entry per file, not per location: a file with two locations was counted twice, which
    // inflated the number shown in the panel and put a duplicate in the sweep's candidate list.
    const counted = new Set();

    for (const file of files) {
      const linked = (file.SeriesIDs || []).length > 0;
      // What the file is linked to, and whether AniDB vouched for it by hash. A link made by hand
      // (here or by Hikari) is "User" and proves nothing about how the two sides number a season.
      const links = (file.SeriesIDs || []).map(xref => ({
        shokoSeriesId: xref.SeriesID?.ID ?? null,
        shokoEpisodeIds: (xref.EpisodeIDs || []).map(ep => ep.ID).filter(id => id != null),
        verified: (xref.EpisodeIDs || []).length > 0 && xref.EpisodeIDs.every(ep => ep.Source && ep.Source !== "User")
      }));

      for (const location of file.Locations || []) {
        const entry = {
          fileId: file.ID,
          linked,
          links,
          size: file.Size ?? 0,
          path: location.RelativePath,
          // When Shoko first saw the file. The automatic linker uses it to leave new files
          // alone for a while, so AniDB gets its chance before anything is linked by hand.
          created: file.Created ?? null
        };
        // Shoko keeps the record of a file Sonarr has since replaced, and marks its place as not
        // accessible. There is nothing left to link, so it is not a problem to report; and it must
        // not stand in for a file that is there under the same name.
        const gone = location.IsAccessible === false;
        const tail = pathTail(location.RelativePath);
        if (tail && !(gone && byTail.has(tail))) byTail.set(tail, entry);
        if (!linked && !gone && !counted.has(file.ID)) {
          counted.add(file.ID);
          unlinkedFiles.push(entry);
        }
      }
    }

    return { total: files.length, unlinked: unlinkedFiles.length, unlinkedFiles, byTail };
  }, { staleFor: 20 * 60 * 1000 });
}

// Shoko and Sonarr mount the library at different roots, so only the tail of the path can be
// compared. Two segments keeps "Season 1/01.mkv" style names from colliding across shows.
export function pathTail(path) {
  if (!path) return null;
  return path
    .replace(/\\/g, "/")
    .split("/")
    .filter(Boolean)
    .slice(-2)
    .join("/")
    .toLowerCase();
}

// Ask AniDB about the file again. Harmless: it either finds a match or changes nothing.
export async function rescanFile(fileId) {
  await api(`/File/${Number(fileId)}/Rescan`, { method: "POST" });
  invalidate("shoko:");
  return { rescanned: true };
}

// Collection-wide maintenance. Allowlisted rather than proxied by name: Shoko's Action group
// also holds SyncMyList and the Purge commands, which are genuinely destructive.
//
// All three are queued jobs, so they return immediately and the numbers move a while later.
const ACTIONS = {
  // Asks AniDB again for every file it has no record for. The first thing to try for a file
  // that is on disk but unlinked.
  "refresh-anidb": { path: "/Action/UpdateMissingAniDBFileInfo", label: "retry AniDB on files with missing info" },
  // Drops database rows for files that no longer exist. removeFromMyList stays false so this
  // cannot touch your AniDB list. Sonarr replacing a file with an upgrade leaves one of these
  // behind, and it counts as unlinked until it is cleared.
  "forget-deleted": { path: "/Action/RemoveMissingFiles/false", label: "forget files that are no longer on disk" },
  // Hashes anything in the import folder Shoko has not seen yet.
  "import-new": { path: "/Action/ImportNewFiles", label: "import new files" }
};

export function actionLabel(name) {
  return ACTIONS[name]?.label ?? null;
}

export async function runAction(name) {
  const action = ACTIONS[name];
  if (!action) throw new Error(`unknown action ${name}`);
  await api(action.path);
  invalidate("shoko:");
  return { queued: true, action: name, label: action.label };
}

// AniDB only learns about a specific release once someone submits it, which for a fresh
// WEB-DL can take days or never happen. AVDump submits the hashes and media info (no video),
// after which Shoko matches the file on its own. Needs the AniDB UDP API key in Shoko's
// settings ("AVDump Key"); without it Shoko answers 400 and nothing is sent.
export async function avdumpStatus() {
  return api("/AVDump/Status");
}

export async function avdumpFiles(fileIds) {
  const ids = [...new Set(fileIds.map(Number).filter(Number.isInteger))];
  if (ids.length === 0) return { queued: 0 };
  // Shoko rejects the whole batch if any one file has no reachable path, and a file deleted
  // since the last index refresh is exactly that. Retry once without the ones it named.
  try {
    await api("/AVDump/DumpFiles", { method: "POST", body: JSON.stringify({ FileIDs: ids, Priority: true }) });
    invalidate("shoko:");
    return { queued: ids.length, skipped: 0 };
  } catch (err) {
    const detail = typeof err.body === "string" ? err.body : JSON.stringify(err.body ?? "");
    const missing = new Set([...detail.matchAll(/file with id (\d+)/g)].map(m => Number(m[1])));
    const rest = ids.filter(id => !missing.has(id));
    if (missing.size === 0 || rest.length === 0) throw err;
    await api("/AVDump/DumpFiles", { method: "POST", body: JSON.stringify({ FileIDs: rest, Priority: true }) });
    invalidate("shoko:");
    return { queued: rest.length, skipped: missing.size };
  }
}

// The fix when AniDB simply has no record of the release: point the file at the episode by
// hand. Metadata only, nothing on disk is touched.
export async function linkFile(fileId, episodeIds) {
  await api(`/File/${Number(fileId)}/Link`, {
    method: "POST",
    body: JSON.stringify({ EpisodeIDs: episodeIds.map(Number) })
  });
  invalidate("shoko:");
  return { linked: episodeIds.length };
}

// Asks AniDB for a series' current episode list. Shoko keeps its own copy and only refreshes it
// now and then, so a new episode can be on disk before Shoko knows it exists. AniDB bans clients
// that ask too often, so each series is asked at most once every 12 hours from here.
const refreshedAt = new Map();
export async function refreshAnidbSeries(anidbId) {
  const id = Number(anidbId);
  if (!Number.isInteger(id) || id <= 0) return { refreshed: false };
  const last = refreshedAt.get(id) || 0;
  if (Date.now() - last < 12 * 60 * 60 * 1000) return { refreshed: false, throttled: true };
  refreshedAt.set(id, Date.now());
  await api(`/Series/AniDB/${id}/Refresh?force=true&immediate=true`, { method: "POST" });
  invalidate("shoko:");
  return { refreshed: true };
}

// Deletes a file from disk through Shoko, which also drops its record. Only for extra copies.
export async function deleteFile(fileId) {
  await api(`/File/${Number(fileId)}?removeFiles=true&removeFolder=false`, { method: "DELETE" });
  invalidate("shoko:");
  return { deleted: true };
}

// Undoes a link, so the file is back among the unlinked. Metadata only, like linkFile.
export async function unlinkFile(fileId) {
  await api(`/File/${Number(fileId)}/Link`, { method: "DELETE" });
  invalidate("shoko:");
  return { unlinked: true };
}

// AniDB's title dump, searched locally by Shoko, so it costs AniDB nothing. Finds anime Shoko has
// no series for yet, which is the one case the link dialog cannot solve with what Shoko has.
export async function searchAnidb(query) {
  const body = await api(
    `/Series/AniDB/Search?query=${encodeURIComponent(query)}&pageSize=12&includeTitles=false`
  );
  return (body.List || []).map(item => ({
    anidbId: item.ID,
    shokoId: item.ShokoID ?? null,
    title: item.Title,
    type: item.Type || null,
    airDate: item.AirDate ?? null,
    episodes: item.EpisodeCount ?? null
  }));
}

// Creates Shoko's series entry for an AniDB anime and returns its id, or null while AniDB is still
// being asked. One request per click of a person, so it stays well inside AniDB's rate limits.
export async function createSeries(anidbId) {
  const id = Number(anidbId);
  await api(`/Series/AniDB/${id}/Refresh?force=true&createSeriesEntry=true&immediate=true`, { method: "POST" });
  invalidate("shoko:");
  const series = await api(`/Series/AniDB/${id}/Series`).catch(() => null);
  return series?.IDs?.ID ?? null;
}

// Release group and source per episode. Only worth fetching for a single opened title.
export function fileDetail(shokoId) {
  return cached(`shoko:files:${shokoId}`, 30 * 60 * 1000, async () => {
    // Paged: Shoko caps a page at 100, and a long-running show has far more episodes than that.
    const list = [];
    for (let page = 1; page <= 50; page += 1) {
      const body = await api(
        `/Series/${shokoId}/Episode?pageSize=100&page=${page}&includeMissing=true&includeUnaired=true&includeDataFrom=AniDB&includeFiles=true`
      );
      const batch = body.List || [];
      list.push(...batch);
      if (batch.length < 100 || (body.Total != null && list.length >= body.Total)) break;
    }

    const episodes = [];
    const groups = new Map();

    for (const episode of list) {
      const anidb = episode.AniDB || {};
      if (anidb.Type && anidb.Type !== "Normal" && anidb.Type !== "Episode") continue;

      const files = episode.Files || [];
      const first = files[0]?.AniDB || {};
      const rawGroup = first.ReleaseGroup;
      const group = typeof rawGroup === "object" && rawGroup ? rawGroup.Name : rawGroup || null;

      if (group) groups.set(group, (groups.get(group) || 0) + 1);

      episodes.push({
        episode: anidb.EpisodeNumber ?? null,
        title: episode.Name || null,
        // Needed to link a file by hand, which is the only fix when AniDB has no record of
        // the release.
        shokoEpisodeId: episode.IDs?.ID ?? null,
        airDate: anidb.AirDate ?? null,
        // Every language AniDB has, since Sonarr's title is usually, not always, the English one.
        // Used only to tell apart episodes that aired on the same day.
        titles: [episode.Name, ...(anidb.Titles || []).map(item => item.Name)].filter(Boolean),
        hasFile: files.length > 0,
        group,
        source: first.Source || null
      });
    }

    // Unaired episodes are listed (a release often lands the day before AniDB's Japanese air date,
    // and the linker needs the episode to point at), but they are not "missing" yet.
    const today = new Date().toISOString().slice(0, 10);
    const missing = episodes
      .filter(item => !item.hasFile && (!item.airDate || item.airDate <= today))
      .map(item => item.episode);

    return {
      episodes,
      missing,
      groups: [...groups.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count),
      mixedGroups: groups.size > 1
    };
  });
}
