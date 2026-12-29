import { compareTitles, episodeByTitle, episodeTitleFrom, namesAnotherShow } from "./titles.js";

// File problems: what is on disk in the anime library that should not be, or is there but cannot be
// followed.
//
// Two things go wrong without anything noticing. A second copy of an episode lands in a series
// folder (a torrent added by hand with the library as its save path, or an import that kept the old
// file), and since Sonarr does not track it, nothing ever removes it; Shoko links whichever copy
// AniDB knows, which may well be the worse one. And a release whose name promises subtitles ships
// without them, or with only French or Chinese ones, and plays without anyone knowing until it is
// opened. Both are found here from data the stack already has: Shoko's file list, Sonarr's
// episodes with their media scan, and qBittorrent's torrents.

const norm = path => (path || "").replace(/\\/g, "/").replace(/\/+$/, "");
const tailOf = path => norm(path).split("/").filter(Boolean).slice(-2).join("/").toLowerCase();
const nameOf = path => norm(path).split("/").pop() || "";
const folderKey = path => (norm(path).split("/").pop() || "").toLowerCase();

const label = (season, episode) =>
  `S${String(season).padStart(2, "0")}E${String(episode).padStart(2, "0")}`;

// "S02E07", "S2 - 07" and "Season 2/… - 07" all name the same episode; null when the name says nothing.
export function episodeFromName(path) {
  const name = nameOf(path);
  let match = /\bS(\d{1,2})E(\d{1,3})\b/i.exec(name);
  if (match) return { season: Number(match[1]), episode: Number(match[2]) };
  match = /\bS(\d{1,2})\s*-\s*(\d{1,3})\b/i.exec(name);
  if (match) return { season: Number(match[1]), episode: Number(match[2]) };
  const season = /(?:^|\/)season\s*(\d+)\//i.exec(norm(path));
  match = /\s-\s(\d{1,3})(?:v\d)?\b/.exec(name);
  if (season && match) return { season: Number(season[1]), episode: Number(match[1]) };
  return null;
}

const codes = value => (value || "").toLowerCase().split(/[\s/,]+/).filter(Boolean);

// Watchable when it has a subtitle or an audio track in one of the wanted languages. A file Sonarr
// has not scanned yet (no audio info at all) is not judged.
export function watchable(episode, wanted) {
  const audio = codes(episode.audioLanguages);
  if (audio.length === 0 && codes(episode.subtitles).length === 0) return null;
  return [...codes(episode.subtitles), ...audio].some(code => wanted.includes(code));
}

// `series` are Sonarr's anime series, `episodesBySeries` maps a series id to its episodes (with the
// file fields from sonarr.episodes), `shokoFiles` is every file Shoko knows (one entry per
// location), `torrents` is qBittorrent's list.
// `diskFiles` (series id -> [{ path }], Sonarr's folder scan) and `lastSeasonMoves` (series id -> ISO
// date of the last re-map to another season folder) are optional.
export function findFileProblems({ series, episodesBySeries, shokoFiles, torrents, wanted, shokoEpisodes = new Map(), diskFiles = new Map(), lastSeasonMoves = new Map() }) {
  const byFolder = new Map(series.map(item => [folderKey(item.path), item]));
  const torrentByName = new Map();
  for (const torrent of torrents) {
    const name = nameOf(torrent.contentPath).toLowerCase();
    if (name) torrentByName.set(name, torrent);
  }

  const extraCopies = [];
  const untracked = [];
  const seen = new Set();
  // Shoko keys a file by hash, so byte-identical copies are one file id at several locations, and
  // deleting that id deletes all of them. One tracked location protects the whole id.
  const trackedTails = new Set([...episodesBySeries.values()].flat().filter(item => item.relativePath).map(item => tailOf(item.relativePath)));
  const trackedIds = new Set(shokoFiles.filter(file => trackedTails.has(tailOf(file.path))).map(file => file.fileId));
  for (const file of shokoFiles) {
    if (trackedIds.has(file.fileId)) continue;
    if (seen.has(file.fileId)) continue;
    seen.add(file.fileId);

    const owner = byFolder.get((norm(file.path).split("/")[0] || "").toLowerCase());
    if (!owner) continue;
    const episodes = episodesBySeries.get(owner.id) || [];

    const parsed = episodeFromName(file.path);
    const sameNumber = parsed
      ? episodes.find(item => item.seasonNumber === parsed.season && item.episodeNumber === parsed.episode && item.relativePath)
      : null;
    // After a renumbering the same number can be a different episode. A title that contradicts
    // Sonarr's means this may be the only copy of another one.
    const kept = sameNumber && compareTitles(episodeTitleFrom(file.path), sameNumber.title) !== "mismatch" ? sameNumber : null;
    const named = torrentByName.get(nameOf(file.path).toLowerCase()) || null;
    // Removal deletes the torrent's data, so one that sits on a file Sonarr tracks is not this copy's.
    const torrent = named && !trackedTails.has(tailOf(named.contentPath)) ? named : null;

    // Without a copy Sonarr does track for the same episode, this is not a second copy: Sonarr has
    // lost track of the file. That happens when TVDB renumbers a season (Link Click's Season 4 became
    // Season 3, and Sonarr dropped every episode record, so the whole season looked like extras and
    // three episodes were deleted). Those are listed apart and never offered for removal.
    const entry = {
      fileId: file.fileId,
      name: nameOf(file.path),
      size: file.size ?? 0,
      linked: Boolean(file.linked),
      series: { id: owner.id, title: owner.title },
      episode: parsed ? label(parsed.season, parsed.episode) : null,
      // The copy Sonarr does track for the same episode, so the panel can show what stays.
      kept: kept ? { name: nameOf(kept.relativePath), size: kept.size ?? 0, subtitles: kept.subtitles || "" } : null,
      torrent: torrent ? { hash: torrent.hash, name: torrent.name, category: torrent.category } : null
    };
    (kept ? extraCopies : untracked).push(entry);
  }

  // Hand links that contradict Sonarr's numbering. A file Sonarr has as E06, linked by hand to AniDB
  // 7, while AniDB's episode 6 sits empty: the Goblin case, where shifted air dates put every file
  // one episode late. AniDB matches by hash are trusted and never listed. Split-cour numbering
  // (Bleach S17E50 -> AniDB 10) is not flagged, because there is no empty AniDB 50 to point at.
  const suspiciousLinks = [];
  const fileByTail = new Map();
  for (const file of shokoFiles) fileByTail.set(tailOf(file.path), file);
  for (const item of series) {
    for (const episode of episodesBySeries.get(item.id) || []) {
      if (!episode.relativePath) continue;
      const file = fileByTail.get(tailOf(episode.relativePath));
      if (!file?.linked || !Array.isArray(file.links) || file.links.some(link => link.verified)) continue;
      for (const link of file.links) {
        const list = shokoEpisodes.get(link.shokoSeriesId) || [];
        for (const shokoEpisodeId of link.shokoEpisodeIds) {
          const linked = list.find(entry => entry.shokoEpisodeId === shokoEpisodeId);
          if (!linked || linked.episode === episode.episodeNumber) continue;
          const sameNumber = list.find(entry => entry.episode === episode.episodeNumber && !entry.hasFile);
          if (!sameNumber) continue;
          suspiciousLinks.push({
            fileId: file.fileId,
            series: { id: item.id, title: item.title },
            episode: label(episode.seasonNumber, episode.episodeNumber),
            name: nameOf(episode.relativePath),
            linkedTo: linked.episode,
            expected: sameNumber.episode
          });
        }
      }
    }
  }

  // Episode titles against the episode a file is attached to. A file whose title belongs to another,
  // empty episode of the same series was renumbered (TVDB moved it): it is re-mapped, never deleted.
  // A file whose title matches no episode of the series at all is the wrong content (a spin-off or
  // recap grabbed under the main show's number): it is replaced. Files without a title in the name
  // are never judged.
  const misplaced = [];
  const wrongEpisode = [];
  const seriesById = new Map(series.map(item => [item.id, item]));
  for (const item of series) {
    const episodes = episodesBySeries.get(item.id) || [];
    const claimed = new Set();
    for (const episode of episodes) {
      if (!episode.relativePath) continue;
      const title = episodeTitleFrom(episode.sceneName) || episodeTitleFrom(episode.relativePath);
      if (!title || compareTitles(title, episode.title) !== "mismatch") continue;
      const target = episodeByTitle(title, episodes.filter(other => other.id !== episode.id));
      const path = `${norm(item.path)}/${episode.relativePath}`;
      if (target && !target.relativePath && !claimed.has(target.id)) {
        claimed.add(target.id);
        misplaced.push({ series: { id: item.id, title: item.title }, path, title, from: label(episode.seasonNumber, episode.episodeNumber),
          to: label(target.seasonNumber, target.episodeNumber), toEpisodeId: target.id });
      } else if (!target && namesAnotherShow(episode.sceneName, item.titles || [item.title])) {
        // A different title alone is not enough: groups use alternate or segment titles. The release
        // must also name a different show (a spin-off under the main show's name).
        wrongEpisode.push({ series: { id: item.id, title: item.title }, episodeId: episode.id, episodeFileId: episode.episodeFileId ?? null,
          episode: label(episode.seasonNumber, episode.episodeNumber), sonarrTitle: episode.title, fileTitle: title,
          release: episode.sceneName || nameOf(episode.relativePath) });
      }
    }
  }
  // Files Sonarr lost track of whose title names an empty episode: the other half of a renumbering.
  for (const file of untracked) {
    const owner = seriesById.get(file.series.id);
    const episodes = episodesBySeries.get(file.series.id) || [];
    const target = episodeByTitle(episodeTitleFrom(file.name), episodes);
    if (!owner || !target || target.relativePath || misplaced.some(move => move.toEpisodeId === target.id)) continue;
    const inside = (shokoFiles.find(entry => entry.fileId === file.fileId)?.path || "").split("/").slice(1).join("/");
    misplaced.push({ series: file.series, path: `${norm(owner.path)}/${inside}`, title: episodeTitleFrom(file.name), from: null,
      to: label(target.seasonNumber, target.episodeNumber), toEpisodeId: target.id });
  }
  // The same from Sonarr's scan of the folder, for files Shoko has not seen in their new place yet.
  for (const [seriesId, files] of diskFiles) {
    const owner = seriesById.get(seriesId);
    if (!owner) continue;
    const episodes = episodesBySeries.get(seriesId) || [];
    const tracked = new Set(episodes.filter(item => item.relativePath).map(item => tailOf(item.relativePath)));
    for (const file of files) {
      const path = norm(file.path);
      if (tracked.has(tailOf(path)) || misplaced.some(move => tailOf(move.path) === tailOf(path))) continue;
      const title = episodeTitleFrom(nameOf(path));
      const target = title ? episodeByTitle(title, episodes) : null;
      if (!target || target.relativePath || misplaced.some(move => move.toEpisodeId === target.id)) continue;
      misplaced.push({ series: { id: owner.id, title: owner.title }, path, title, from: null,
        to: label(target.seasonNumber, target.episodeNumber), toEpisodeId: target.id });
    }
  }
  for (const move of misplaced) move.renumberedBefore = lastSeasonMoves.get(move.series.id) ?? null;

  const unwatchable = [];
  for (const item of series) {
    for (const episode of episodesBySeries.get(item.id) || []) {
      if (!episode.relativePath || watchable(episode, wanted) !== false) continue;
      unwatchable.push({
        series: { id: item.id, title: item.title },
        episodeId: episode.id,
        episode: label(episode.seasonNumber, episode.episodeNumber),
        name: nameOf(episode.relativePath),
        release: episode.sceneName,
        subtitles: episode.subtitles || "",
        audio: episode.audioLanguages || ""
      });
    }
  }

  return {
    extraCopies: extraCopies.sort((a, b) => b.size - a.size),
    suspiciousLinks,
    misplaced,
    wrongEpisode,
    untracked: untracked.sort((a, b) => a.series.title.localeCompare(b.series.title) || a.name.localeCompare(b.name)),
    unwatchable: unwatchable.sort((a, b) => a.series.title.localeCompare(b.series.title) || a.episode.localeCompare(b.episode)),
    wanted
  };
}
