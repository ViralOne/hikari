import { config, enabled } from "./config.js";
import { cached, invalidate } from "./cache.js";
import { request } from "./http.js";
import { normalize, similarity, usable } from "./match.js";

// Tuned against fixtures/match-cases.json (20 known-correct pairs, 160 known-wrong).
// 0.80 gives precision 1.000 / recall 1.000; 0.75 admitted one false positive
// ("Re:Zero 4th Season" matching "Farming Life in Another World" at 0.787).
export const SONARR_MATCH_THRESHOLD = 0.8;

function api(path, options = {}) {
  if (!enabled.sonarr) throw new Error("Sonarr is not configured");
  return request("sonarr", `${config.sonarr.url}/api/v3${path}`, {
    ...options,
    headers: { "X-Api-Key": config.sonarr.key, "Content-Type": "application/json", ...(options.headers || {}) }
  });
}

// Sonarr's seriesType drives absolute episode numbering, which anime releases need.
// Jellyseerr can only set it when TMDB tagged the show as anime, so this is the repair path.
export async function setSeriesType(id, seriesType) {
  const series = await api(`/series/${id}`);
  const previous = series.seriesType;

  if (previous === seriesType) return { changed: false, previous, seriesType };

  await api(`/series/${id}`, { method: "PUT", body: JSON.stringify({ ...series, seriesType }) });
  invalidate("sonarr:series");
  invalidate("sonarr:match:");
  return { changed: true, previous, seriesType };
}

export function version() {
  return cached("sonarr:version", 5 * 60 * 1000, async () => `v${(await api("/system/status")).version}`);
}

// Every episode of one series, with air dates and file state. Air date is the only field that
// survives the AniDB-to-TVDB numbering difference, so it is what missing episodes match on.
export function episodes(seriesId) {
  return cached(`sonarr:episodes:${seriesId}`, 60 * 1000, async () => {
    const list = await api(`/episode?seriesId=${Number(seriesId)}&includeEpisodeFile=true`);
    return list.map(item => ({
      id: item.id,
      seasonNumber: item.seasonNumber,
      episodeNumber: item.episodeNumber,
      absoluteEpisodeNumber: item.absoluteEpisodeNumber ?? null,
      title: item.title || null,
      airDate: item.airDate || null,
      airDateUtc: item.airDateUtc || null,
      hasFile: Boolean(item.hasFile),
      monitored: Boolean(item.monitored),
      // The relative path is what ties a Sonarr episode to the file Shoko hashed: the two
      // mount the library at different roots, so only the tail can be compared.
      relativePath: item.episodeFile?.relativePath || null,
      size: item.episodeFile?.size ?? null,
      // Slash-separated ISO 639-2 codes as Sonarr's media scan reports them ("eng/jpn"). The file
      // problems check uses them to find episodes nobody can follow.
      subtitles: item.episodeFile?.mediaInfo?.subtitles || "",
      audioLanguages: item.episodeFile?.mediaInfo?.audioLanguages || "",
      sceneName: item.episodeFile?.sceneName || null,
      episodeFileId: item.episodeFileId || null
    }));
  });
}

// Unmonitored episodes are skipped by the search command, so they have to be monitored first
// or the search silently does nothing.
export async function monitorEpisodes(episodeIds) {
  return setEpisodeMonitoring(episodeIds, true);
}

export async function setEpisodeMonitoring(episodeIds, monitored) {
  if (!episodeIds.length) return { changed: 0 };
  await api("/episode/monitor", {
    method: "PUT",
    body: JSON.stringify({ episodeIds, monitored: Boolean(monitored) })
  });
  invalidate("sonarr:episodes:");
  return { changed: episodeIds.length };
}

// Season-level monitoring is what Sonarr's own searches and its RSS sync read, so narrowing the
// episodes without narrowing the seasons leaves Sonarr free to pull the rest of the show in later on
// its own. These three cover the three things a user can mean:
//
//   keepOnlySeason    this cour and nothing else -- what a fresh request for one cour needs
//   addSeason         this cour as well as whatever is already monitored
//   monitorAllSeasons the whole series, for when that is genuinely what was asked for
//
// Season 0 is specials, and Sonarr treats it separately everywhere else. None of these touch it:
// silently turning specials on or off is never what was meant.
//
// seriesType is set in the same PUT rather than through setSeriesType: both send the whole series
// object back, and two sequential read-modify-writes on the same record is how one silently undoes
// the other.
async function writeSeasons(id, decide, seriesType) {
  const series = await api(`/series/${id}`);
  const previousType = series.seriesType;

  const seasons = (series.seasons || []).map(season =>
    season.seasonNumber === 0 ? { ...season } : { ...season, monitored: decide(season) }
  );

  await api(`/series/${id}`, {
    method: "PUT",
    body: JSON.stringify({ ...series, monitored: true, seasons, ...(seriesType ? { seriesType } : {}) })
  });
  invalidate("sonarr:series");
  invalidate("sonarr:match:");

  const before = new Map((series.seasons || []).map(season => [season.seasonNumber, season.monitored]));
  return {
    seriesType: seriesType
      ? { changed: previousType !== seriesType, previous: previousType, seriesType }
      : { changed: false, previous: previousType, seriesType: previousType },
    unmonitored: seasons.filter(s => s.seasonNumber > 0 && before.get(s.seasonNumber) && !s.monitored).map(s => s.seasonNumber),
    monitored: seasons.filter(s => s.seasonNumber > 0 && !before.get(s.seasonNumber) && s.monitored).map(s => s.seasonNumber)
  };
}

// `keep` names seasons to leave exactly as they are. Seasons with files on disk belong there: they
// predate this request, the user is plainly managing them, and switching their monitoring off is a
// side effect of a request for a different cour that nobody asked for.
export async function keepOnlySeason(id, seasonNumber, { keep = [], seriesType = null } = {}) {
  const target = Number(seasonNumber);
  const protected_ = new Set(keep.map(Number));

  const result = await writeSeasons(
    id,
    season => (protected_.has(season.seasonNumber) ? season.monitored : season.seasonNumber === target),
    seriesType
  );

  return { seasonNumber: target, kept: [...protected_].sort((a, b) => a - b), ...result };
}

// Additive: nothing that is already monitored is turned off. This is "get season 2 as well", which
// on a show whose TMDB seasons are lumped together cannot be expressed as a Jellyseerr request at
// all -- Jellyseerr already considers the whole show requested.
export async function addSeason(id, seasonNumber, { seriesType = null } = {}) {
  const target = Number(seasonNumber);
  const result = await writeSeasons(id, season => season.monitored || season.seasonNumber === target, seriesType);
  return { seasonNumber: target, kept: [], ...result };
}

export async function monitorAllSeasons(id, { seriesType = null } = {}) {
  const result = await writeSeasons(id, () => true, seriesType);
  return { seasonNumber: null, kept: [], ...result };
}

// The full queue including which episode each item is for, so callers can tell a wanted download
// from one Jellyseerr kicked off for the wrong season. Uncached: it is read to decide what to
// delete, and a stale read there deletes the wrong thing.
export async function queueForSeries(seriesId) {
  const body = await api("/queue?pageSize=200&includeSeries=true&includeEpisode=true");
  return (body.records || [])
    .filter(record => record.seriesId === Number(seriesId))
    .map(record => ({
      id: record.id,
      episodeId: record.episodeId ?? null,
      seasonNumber: record.episode?.seasonNumber ?? null,
      episodeNumber: record.episode?.episodeNumber ?? null,
      title: record.title,
      size: record.size ?? 0,
      status: record.status
    }));
}

// Re-maps files already in the library to other episodes of the same series (a TVDB renumbering).
// Move mode: the file is renamed in place, never copied or deleted. Each item names one file and one
// episode; nothing is scanned, so a folder can never be swept in by accident.
export async function remapFiles(seriesId, items) {
  const definitions = await api("/qualitydefinition");
  const fallback = definitions.find(item => item.quality.name === "WEBDL-1080p")?.quality;
  const files = [];
  for (const item of items) {
    const parsed = await api(`/parse?title=${encodeURIComponent(item.path.split("/").pop())}`).catch(() => null);
    const quality = parsed?.parsedEpisodeInfo?.quality || { quality: fallback, revision: { version: 1, real: 0, isRepack: false } };
    files.push({
      path: item.path, seriesId: Number(seriesId), episodeIds: [Number(item.episodeId)], quality,
      languages: parsed?.parsedEpisodeInfo?.languages?.length ? parsed.parsedEpisodeInfo.languages : [{ id: 1, name: "English" }],
      indexerFlags: 0, releaseType: "singleEpisode"
    });
  }
  const command = await api("/command", { method: "POST", body: JSON.stringify({ name: "ManualImport", importMode: "move", files }) });
  let status = command.status;
  for (let i = 0; i < 40 && (status === "queued" || status === "started" || !status); i += 1) {
    await new Promise(resolve => setTimeout(resolve, 3000));
    status = (await api(`/command/${command.id}`)).status;
  }
  invalidate(`sonarr:episodes:${seriesId}`);
  // Anything but completed is not a move, and saying it was hides files still in the wrong place.
  if (status !== "completed") throw new Error(`the import command is ${status || "unknown"}, not completed`);
  const fileIds = (await api(`/episode?seriesId=${Number(seriesId)}`)).map(item => item.episodeFileId).filter(Boolean);
  await api("/command", { method: "POST", body: JSON.stringify({ name: "RenameFiles", seriesId: Number(seriesId), files: fileIds }) });
  invalidate(`sonarr:episodes:${seriesId}`);
  return { moved: files.length };
}

// Every video file in a series folder, from Sonarr's own scan of the disk. Shoko's file list lags a
// move (after a renumbering it may list none of the season's files until it scans again), so the
// files a renumbering left behind are looked up here. Only asked for series with a pending move.
export async function folderFiles(seriesId, folder) {
  const items = await api(`/manualimport?folder=${encodeURIComponent(folder)}&seriesId=${Number(seriesId)}&filterExistingFiles=false`);
  return (items || []).map(item => ({ path: item.path, size: item.size ?? 0 })).filter(item => item.path);
}

// When files of this series last moved to another season folder by a rename (a re-map after TVDB
// renumbered it), or null. A second renumbering soon after the first is TVDB editors going back and
// forth, which the panel says, so nobody re-maps a season twice a week without knowing.
export async function lastSeasonMove(seriesId, { withinDays = 30 } = {}) {
  const history = await api(`/history/series?seriesId=${Number(seriesId)}`).catch(() => []);
  const since = Date.now() - withinDays * 24 * 60 * 60 * 1000;
  const folder = path => /(?:^|\/)season\s*(\d+)\//i.exec(path || "")?.[1] ?? null;
  const moves = (history || []).filter(item =>
    item.eventType === "episodeFileRenamed" && Date.parse(item.date) >= since &&
    folder(item.data?.sourceRelativePath || item.data?.sourcePath) !== null &&
    folder(item.data?.sourceRelativePath || item.data?.sourcePath) !== folder(item.data?.relativePath || item.data?.path)
  );
  return moves.length ? moves.map(item => item.date).sort().pop() : null;
}

// Replaces a file that holds the wrong episode: the grab is blocklisted, the file goes to Sonarr's
// recycle bin, and Sonarr searches for the episode again.
export async function replaceWrongEpisode(seriesId, episodeId, episodeFileId, release) {
  const history = await api(`/history/series?seriesId=${Number(seriesId)}&episodeId=${Number(episodeId)}`).catch(() => []);
  const grab = (history || []).find(item => item.eventType === "grabbed" && item.sourceTitle === release);
  if (grab) await api(`/history/failed/${grab.id}`, { method: "POST" }).catch(() => null);
  if (episodeFileId) await api(`/episodefile/${Number(episodeFileId)}`, { method: "DELETE" });
  await api("/command", { method: "POST", body: JSON.stringify({ name: "EpisodeSearch", episodeIds: [Number(episodeId)] }) });
  invalidate(`sonarr:episodes:${seriesId}`);
  return { blocklisted: Boolean(grab) };
}

// Every queue record as Sonarr has it, uncached, for the fake release guard.
export async function queueRecords() {
  const body = await api("/queue?pageSize=500&includeEpisode=true&includeSeries=true");
  return body.records || [];
}

// Removes a download, blocklists the release so it is never grabbed again, and lets Sonarr search
// for another one straight away. Only for releases proven fake (see guard.js).
export async function rejectQueueItem(queueId) {
  await api(`/queue/${Number(queueId)}?removeFromClient=true&blocklist=true&skipRedownload=false`, { method: "DELETE" });
  invalidate("sonarr:queue");
  return { rejected: true };
}

// Destructive, and the only destructive call in this module. Removes queue items and the partial
// downloads behind them.
//
// blocklist stays false on purpose: these releases are not bad, they are simply for a season that
// was not asked for, and blocklisting them would stop Sonarr ever grabbing them if that season is
// requested later. Callers must pass ids they resolved themselves from queueForSeries.
export async function removeQueueItems(queueIds) {
  // One at a time, and one failure does not stop the rest. A season pack is several queue items for
  // one download, so removing the first makes the others 404: gone is what was asked for.
  const ids = [];
  for (const id of queueIds) {
    try {
      await api(`/queue/${Number(id)}?removeFromClient=true&blocklist=false&skipRedownload=true`, {
        method: "DELETE"
      });
      ids.push(id);
    } catch (err) {
      if (err.status === 404) ids.push(id);
      else console.warn(`[hikari] could not remove sonarr queue item ${id}: ${err.message}`);
    }
  }

  invalidate("sonarr:queue");
  return { removed: ids.length, ids };
}

// Search commands Sonarr is currently running for one series. Jellyseerr triggers a search the
// moment it adds a series, and that command outlives the request response: one observed
// MissingEpisodeSearch was still going two minutes later, grabbing episodes the whole time.
//
// RssSync and other library-wide commands carry no seriesId and are deliberately never matched:
// cancelling those would affect every series in the library.
const SEARCH_COMMANDS = new Set([
  "MissingEpisodeSearch",
  "SeriesSearch",
  "SeasonSearch",
  "EpisodeSearch",
  "CutoffUnmetEpisodeSearch"
]);

export async function runningSearchesFor(seriesId) {
  const list = await api("/command");
  return (Array.isArray(list) ? list : [])
    .filter(command => command.status === "started" || command.status === "queued")
    .filter(command => SEARCH_COMMANDS.has(command.name))
    .filter(command => Number(command.body?.seriesId) === Number(seriesId))
    .map(command => ({ id: command.id, name: command.name, status: command.status }));
}

// Cancelling a search is not destructive: it stops Sonarr looking, and anything already grabbed is
// dealt with separately by the queue sweep.
//
// Sonarr only cancels commands that have not started yet. A started one answers 409 "Unable to
// cancel task", so this reports whether it actually worked rather than assuming: claiming a search
// was stopped when it is still running is worse than admitting it could not be.
export async function cancelCommand(id) {
  try {
    await api(`/command/${Number(id)}`, { method: "DELETE" });
    return { id: Number(id), cancelled: true };
  } catch (err) {
    return { id: Number(id), cancelled: false, error: err.status === 409 ? "already started" : err.message };
  }
}

// Sonarr adds a series asynchronously after Jellyseerr's request lands, so it is not there to
// correct on the first look. Polls the series list until it appears.
//
// `fallback` is tried once the ids fail, because Sonarr does not always record a tmdbId: 3 of the
// 176 series in the library this was built against have none. Without it those shows would silently
// skip narrowing and download whichever season Jellyseerr picked, which is the whole failure being
// prevented. The caller supplies a title matcher rather than this module guessing.
export async function waitForSeries({ tmdbId, tvdbId, timeoutMs = 25000, intervalMs = 1500, fallback = null }) {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    invalidate("sonarr:series");
    const list = await series().catch(() => []);
    const found = list.find(
      item =>
        (tvdbId && item.tvdbId === Number(tvdbId)) || (tmdbId && item.tmdbId && item.tmdbId === Number(tmdbId))
    );
    if (found) return found;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
  }

  if (fallback) {
    invalidate("sonarr:series");
    invalidate("sonarr:match:");
    return (await fallback().catch(() => null)) || null;
  }

  return null;
}

// Sonarr lists a new series before it has fetched the episodes, so there is a moment with none.
export async function waitForEpisodes(seriesId, { timeoutMs = 30000, intervalMs = 1500 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const list = await episodes(seriesId).catch(() => []);
    if (list.length > 0 || Date.now() >= deadline) return list;
    await new Promise(resolve => setTimeout(resolve, intervalMs));
    invalidate(`sonarr:episodes:${seriesId}`);
  }
}

// Triggers a real indexer search and grab. Only ever called with ids Hikari resolved itself.
export async function searchEpisodes(episodeIds) {
  const command = await api("/command", {
    method: "POST",
    body: JSON.stringify({ name: "EpisodeSearch", episodeIds })
  });
  invalidate("sonarr:queue");
  return { commandId: command.id ?? null, status: command.status ?? null };
}

export function series() {
  // Writes through Hikari invalidate this; for everything else a list a few minutes old is fine to
  // answer with while the refresh runs.
  return cached("sonarr:series", 2 * 60 * 1000, async () => {
    const list = await api("/series");
    return list.map(item => ({
      id: item.id,
      tvdbId: item.tvdbId,
      tmdbId: item.tmdbId || null,
      title: item.title,
      path: item.path,
      seriesType: item.seriesType,
      tagIds: item.tags || [],
      monitored: item.monitored,
      episodeCount: item.statistics?.episodeCount ?? 0,
      episodeFileCount: item.statistics?.episodeFileCount ?? 0,
      sizeOnDisk: item.statistics?.sizeOnDisk ?? 0,
      seasons: (item.seasons || []).map(season => ({
        number: season.seasonNumber,
        files: season.statistics?.episodeFileCount ?? 0,
        aired: season.statistics?.episodeCount ?? 0,
        total: season.statistics?.totalEpisodeCount ?? 0
      })),
      // As Sonarr has them, for searches elsewhere (AniDB's title list) that the keys would mangle.
      titles: [...new Set([item.title, ...(item.alternateTitles || []).map(alt => alt.title)].filter(Boolean))],
      keys: [...new Set(
        [item.title, ...(item.alternateTitles || []).map(alt => alt.title)]
          .filter(Boolean)
          .map(normalize)
          .filter(usable)
      )]
    }));
  }, { staleFor: 8 * 60 * 1000 });
}

export function qualityProfiles() {
  return cached("sonarr:profiles", 10 * 60 * 1000, async () => {
    const list = await api("/qualityprofile");
    return Object.fromEntries(list.map(profile => [profile.id, profile.name]));
  });
}

export function downloadClients() {
  return cached("sonarr:clients", 10 * 60 * 1000, async () => {
    const list = await api("/downloadclient");
    return list
      .filter(client => client.enable)
      .map(client => ({
        name: client.name,
        implementation: client.implementation,
        category: client.fields?.find(field => field.name === "tvCategory")?.value ?? null,
        tags: client.tags || []
      }));
  });
}

// downloadId (the torrent hash) -> seriesId for every grab of an anime-type series. Sonarr files
// anime grabs under its normal tv category, so without this they could not be told apart from
// any other show's torrents. Sonarr drops a series' history when the series is deleted, so a
// hash that maps to a missing series is rare; one that maps to nothing is the usual orphan.
export function animeDownloads() {
  // Short: a grab Sonarr made a minute ago must not show up as "not managed by Sonarr".
  return cached("sonarr:anime-downloads", 90 * 1000, async () => {
    const anime = new Set((await series()).filter(item => item.seriesType === "anime").map(item => item.id));
    const byHash = new Map();
    // Grabs only (eventType 1). Capped so a decade of history cannot stall the panel.
    for (let page = 1; page <= 20; page += 1) {
      const body = await api(`/history?page=${page}&pageSize=1000&eventType=1`);
      for (const record of body.records || []) {
        if (record.downloadId && anime.has(record.seriesId)) {
          byHash.set(record.downloadId.toLowerCase(), record.seriesId);
        }
      }
      if (page * 1000 >= (body.totalRecords ?? 0)) break;
    }
    return byHash;
  }, { staleFor: 3 * 60 * 1000 });
}

// Sonarr's tag id -> label. Series only carry ids, so anything that shows a tag needs this.
export function tags() {
  return cached("sonarr:tags", 10 * 60 * 1000, async () => {
    const list = await api("/tag");
    return new Map(list.map(tag => [tag.id, tag.label]));
  });
}

// Folders under each root that Sonarr does not manage. Anything there is invisible to Sonarr's
// and Maintainerr's cleanup, which is how Kaya-chan survived being "handled" twice.
export function rootFolders() {
  return cached("sonarr:rootfolders", 5 * 60 * 1000, async () => {
    const list = await api("/rootfolder");
    return list.map(folder => ({
      path: folder.path,
      unmapped: (folder.unmappedFolders || []).map(entry => entry.name)
    }));
  });
}

export function queue() {
  return cached("sonarr:queue", 15 * 1000, async () => {
    const body = await api("/queue?pageSize=100&includeSeries=true&includeEpisode=true");
    return (body.records || []).map(record => ({
      id: record.id,
      series: record.series?.title || "Unknown",
      seriesType: record.series?.seriesType || null,
      episode: record.episode
        ? `S${String(record.episode.seasonNumber).padStart(2, "0")}E${String(record.episode.episodeNumber).padStart(2, "0")}`
        : null,
      title: record.title,
      quality: record.quality?.quality?.name || null,
      size: record.size ?? 0,
      sizeleft: record.sizeleft ?? 0,
      status: record.status,
      trackedStatus: record.trackedDownloadState || null,
      messages: (record.statusMessages || []).flatMap(m => m.messages || []).slice(0, 3)
    }));
  });
}

// Matching is O(series x keys x titles) per anime, and discover annotates 120 of them across
// four rows. Cache per AniList id for the same window as the series list itself.
//
// `shoko` is optional and only ever helps: when present it supplies TvDB ids, which match
// Sonarr exactly. The cache key carries them because the same AniList id resolved with and
// without the bridge can legitimately give different answers.
export function findMatch(anime, shoko) {
  if (!enabled.sonarr) return Promise.resolve(null);
  if (anime.format === "MOVIE") return Promise.resolve(null);
  const bridge = shoko?.tvdbIds?.length ? shoko.tvdbIds.join(",") : "0";
  return cached(`sonarr:match:${anime.id}:${bridge}`, 2 * 60 * 1000, () => computeMatch(anime, shoko));
}

async function computeMatch(anime, shoko) {
  let list;
  try {
    list = await series();
  } catch {
    return null;
  }

  // AniList idMal -> Shoko -> AniDB -> TvDB -> Sonarr. Every hop is an id, so a hit here is
  // correct by construction and no threshold can turn it into a false positive.
  for (const tvdbId of shoko?.tvdbIds || []) {
    const exact = list.find(item => item.tvdbId === tvdbId);
    if (exact) return shape(exact, 1, "shoko:tvdb");
  }

  const titles = [anime.title.english, anime.title.romaji, anime.title.native].filter(Boolean);
  let best = null;

  for (const item of list) {
    for (const key of item.keys) {
      for (const title of titles) {
        const score = similarity(title, key);
        if (!best || score > best.score) best = { score, item };
      }
    }
  }

  if (!best || best.score < SONARR_MATCH_THRESHOLD) return null;
  return shape(best.item, best.score, "title");
}

function shape(item, confidence, via) {
  return {
    id: item.id,
    tvdbId: item.tvdbId,
    title: item.title,
    path: item.path,
    seriesType: item.seriesType,
    monitored: item.monitored,
    episodeCount: item.episodeCount,
    episodeFileCount: item.episodeFileCount,
    sizeOnDisk: item.sizeOnDisk,
    complete: item.episodeCount > 0 && item.episodeFileCount >= item.episodeCount,
    confidence: Number(confidence.toFixed(3)),
    via
  };
}
