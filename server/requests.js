// The Requests view: what was asked for in Jellyseerr, by name, and how far each one has come.
//
// Jellyseerr's own list has only TMDB numbers and a status for the whole show, so "processing" could
// mean searching, half downloaded or not out for a year. The title and poster come from its detail
// call, the episode counts from Sonarr and the file from Radarr.

const LIBRARY_READY = 5;
const day = value => (typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null);

/** When what was asked for comes out: the film, or the first of the requested seasons. */
export function releaseDate(request, detail) {
  if (!detail) return null;
  const wanted = (request.seasons || []).map(season => season.seasonNumber);
  if (request.type !== "tv" || wanted.length === 0) return day(detail.releasedOn);
  const dates = detail.seasons.filter(season => wanted.includes(season.seasonNumber)).map(season => day(season.airDate));
  return dates.filter(Boolean).sort()[0] ?? null;
}

/**
 * failed, declined, approval, ready, removed, partial, unreleased or searching.
 * `series` and `movie` are the Sonarr and Radarr entries; undefined means that service could not be
 * asked, null that it has no such title. The two must not be confused: one of them means "deleted".
 */
export function progress(request, { series, movie, detail, today }) {
  if (request.status === 1) return { state: "approval" };
  if (request.status === 3) return { state: "declined" };
  if (request.status === 4) return { state: "failed" };

  const completed = request.status === 5;
  const mediaReady = request.media?.status === LIBRARY_READY;
  let known = false;
  let present = false;

  if (request.type === "tv" && series !== undefined) {
    known = series === null || Array.isArray(series.seasons);
    const wanted = (request.seasons || []).map(season => season.seasonNumber);
    const seasons = (series?.seasons ?? []).filter(season => wanted.includes(season.number));
    const sum = key => seasons.reduce((total, season) => total + season[key], 0);
    const counts = { files: sum("files"), episodes: sum("total") };
    if (counts.files > 0) {
      const done = counts.files >= counts.episodes || (completed && counts.files >= sum("aired"));
      return { state: done ? "ready" : "partial", ...counts };
    }
  } else if (request.type === "movie" && movie !== undefined) {
    known = true;
    present = Boolean(movie?.hasFile);
  }

  if (present) return { state: "ready" };
  if (completed || mediaReady) return { state: known ? "removed" : "ready" };
  if (!known && request.media?.status === 4) return { state: "partial" };

  const date = releaseDate(request, detail);
  // No date at all counts as not out, but only when the detail was there to say so.
  if (detail && (!date || date > today)) return { state: "unreleased" };
  return { state: "searching" };
}

export function describe(request, { series, movie, detail, anilistId, isAnime, today, browserUrl }) {
  const tmdbId = request.media?.tmdbId ?? null;
  const title = detail?.name || series?.title || movie?.title || null;
  const released = releaseDate(request, detail);
  return {
    id: request.id,
    mediaType: request.type,
    tmdbId,
    title,
    year: Number((day(detail?.releasedOn) ?? "").slice(0, 4)) || movie?.year || null,
    poster: detail?.poster ?? null,
    seasons: (request.seasons || []).map(season => season.seasonNumber),
    ...progress(request, { series, movie, detail, today }),
    releasedOn: released,
    isAnime,
    anilistId,
    url: browserUrl && tmdbId ? `${browserUrl}/${request.type}/${tmdbId}` : null,
    requestedBy: request.requestedBy?.displayName || null,
    createdAt: request.createdAt
  };
}

/** Runs `job` over every item, a few at a time, keeping the order. */
export async function mapLimit(items, limit, job) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await job(items[index]);
      }
    })
  );
  return results;
}
