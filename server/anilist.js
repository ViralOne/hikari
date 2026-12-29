import { config } from "./config.js";
import { cached, prime } from "./cache.js";
import { request } from "./http.js";
import { createQueue, readLimits } from "./anilist-queue.js";
import * as images from "./images.js";

// Overridable only so the integration tests can point it at an in-process fake (scripts/lib/fakes.mjs).
const ENDPOINT = (process.env.ANILIST_URL || "https://graphql.anilist.co").trim();

const MEDIA_FIELDS = `
  id
  idMal
  title { romaji english native }
  description(asHtml: false)
  coverImage { extraLarge large color }
  bannerImage
  format
  status
  episodes
  duration
  season
  seasonYear
  genres
  averageScore
  popularity
  startDate { year month day }
  isAdult
  nextAiringEpisode { episode airingAt timeUntilAiring }
  studios(isMain: true) { nodes { name } }
  relations { edges { relationType node { id title { romaji } format } } }
  siteUrl
`;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// Every AniList call in the process goes through this one queue; see anilist-queue.js for why. It
// starts at the degraded limit AniList is currently running at and follows the headers from there.
const queue = createQueue({ limit: 30 });

export function queueState() {
  return queue.snapshot();
}

async function gql(query, variables, attempt = 0, token = config.anilist.token) {
  const headers = { "Content-Type": "application/json", Accept: "application/json" };
  if (token) headers.Authorization = `Bearer ${token}`;

  let body;
  try {
    body = await queue.run(() =>
      request("anilist", ENDPOINT, {
        method: "POST",
        headers,
        body: JSON.stringify({ query, variables }),
        timeout: 25000,
        onHeaders: responseHeaders => queue.observe(readLimits(responseHeaders))
      })
    );
  } catch (err) {
    // A 429 pauses the whole queue for as long as AniList asked. Trying again goes back through it,
    // so background work waits the pause out and a click is told how long rather than left hanging.
    if (err.status === 429) {
      queue.throttled(readLimits(err.headers).retryAfter);
      if (attempt < 2) return gql(query, variables, attempt + 1, token);
      throw err;
    }
    // A server error is AniList's own problem, not a limit, so it gets a short backoff of its own.
    if (err.status >= 500 && err.status < 600 && attempt < 2) {
      await sleep(attempt === 0 ? 1500 : 4000);
      return gql(query, variables, attempt + 1, token);
    }
    throw err;
  }

  if (body.errors?.length) {
    throw new Error(`AniList: ${body.errors.map(e => e.message).join("; ")}`);
  }
  return body.data;
}

/** Whose account a token belongs to, for testing one that is not saved yet. */
export async function accountFor(token) {
  try {
    const data = await gql("query { Viewer { id name } }", undefined, 0, token);
    if (data?.Viewer?.name) return data.Viewer.name;
  } catch (err) {
    if (err.status !== 400 && err.status !== 401) throw err;
  }
  throw new Error("AniList rejected that token. They last a year, so it may have expired");
}

// Same transport, but requires the token. Used for list reads and writes.
export async function gqlAuthed(query, variables) {
  if (!config.anilist.token) throw new Error("No AniList token configured");
  return gql(query, variables);
}

export function currentSeason(date = new Date()) {
  const month = date.getUTCMonth();
  const season = month < 3 ? "WINTER" : month < 6 ? "SPRING" : month < 9 ? "SUMMER" : "FALL";
  return { season, year: date.getUTCFullYear() };
}

export function shiftSeason({ season, year }, steps) {
  const order = ["WINTER", "SPRING", "SUMMER", "FALL"];
  const index = order.indexOf(season) + steps;
  return {
    season: order[((index % 4) + 4) % 4],
    year: year + Math.floor(index / 4)
  };
}

const PAGE_QUERY = `
  query ($page: Int, $perPage: Int, $sort: [MediaSort], $season: MediaSeason, $seasonYear: Int, $search: String, $format_in: [MediaFormat], $genre: String, $status: MediaStatus) {
    Page(page: $page, perPage: $perPage) {
      pageInfo { hasNextPage total }
      media(
        type: ANIME
        isAdult: false
        sort: $sort
        season: $season
        seasonYear: $seasonYear
        search: $search
        format_in: $format_in
        genre: $genre
        status: $status
      ) { ${MEDIA_FIELDS} }
    }
  }
`;

// `persist` opts a page into the restart snapshot. Only the fixed discover shapes should ask for
// it: /api/search builds its variables from the query string, and those must not reach a file on
// disk. The opt-in is a key prefix rather than a flag so the cache can allowlist by prefix alone.
export function page(variables, ttlMs = 10 * 60 * 1000, { persist = false } = {}) {
  const key = `${persist ? "anilist:discover:" : "anilist:page:"}${JSON.stringify(variables)}`;
  // Rankings drift slowly; a page a few TTLs old answered at once beats a blank rail. This is the
  // grace that also lets a restart hand back last session's discover page while it refreshes.
  return cached(
    key,
    ttlMs,
    async () => {
      const data = await gql(PAGE_QUERY, { page: 1, perPage: 30, ...variables });
      const media = data.Page.media.map(shape);
      if (persist) rememberMedia(media);
      return {
        total: data.Page.pageInfo.total,
        hasNextPage: data.Page.pageInfo.hasNextPage,
        media
      };
    },
    { staleFor: 3 * ttlMs }
  );
}

const SCHEDULE_QUERY = `
  query ($from: Int, $to: Int, $page: Int) {
    Page(page: $page, perPage: 50) {
      pageInfo { hasNextPage }
      airingSchedules(airingAt_greater: $from, airingAt_lesser: $to, sort: TIME) {
        episode
        airingAt
        media { ${MEDIA_FIELDS} }
      }
    }
  }
`;

export function schedule(fromUnix, toUnix) {
  const key = `anilist:schedule:${fromUnix}:${toUnix}`;
  return cached(
    key,
    15 * 60 * 1000,
    async () => {
      const items = [];
      for (let p = 1; p <= 4; p += 1) {
        const data = await gql(SCHEDULE_QUERY, { from: fromUnix, to: toUnix, page: p });
        for (const entry of data.Page.airingSchedules) {
          if (entry.media?.isAdult) continue;
          items.push({ episode: entry.episode, airingAt: entry.airingAt, media: shape(entry.media) });
        }
        if (!data.Page.pageInfo.hasNextPage) break;
      }
      rememberMedia(items.map(item => item.media));
      return items;
    },
    { staleFor: 45 * 60 * 1000 }
  );
}

const BY_IDS_QUERY = `
  query ($ids: [Int], $perPage: Int) {
    Page(page: 1, perPage: $perPage) {
      media(id_in: $ids, type: ANIME, isAdult: false) { ${MEDIA_FIELDS} }
    }
  }
`;

// AniList caps perPage at 50, so a longer list of ids has to be asked for in chunks. Sorted before
// keying so the same set of ids in a different order is one cache entry rather than two.
export async function byIds(ids, ttlMs = 60 * 60 * 1000) {
  const unique = [...new Set(ids.map(Number).filter(Number.isInteger))].sort((a, b) => a - b);
  if (unique.length === 0) return [];

  const chunks = [];
  for (let i = 0; i < unique.length; i += 50) chunks.push(unique.slice(i, i + 50));

  const pages = await Promise.all(
    chunks.map(chunk =>
      cached(
        `anilist:ids:${chunk.join(",")}`,
        ttlMs,
        async () => {
          const data = await gql(BY_IDS_QUERY, { ids: chunk, perPage: chunk.length });
          const media = data.Page.media.map(shape);
          rememberMedia(media);
          return media;
        },
        { staleFor: ttlMs }
      )
    )
  );
  return pages.flat();
}

const BY_ID_QUERY = `query ($id: Int) { Media(id: $id, type: ANIME) { ${MEDIA_FIELDS} } }`;

// The AniList entry for a MyAnimeList id. Shoko's index carries MAL ids and not AniList ones, so
// this is the last hop from a Jellyfin series with an AniDB id back to the entry it belongs to.
const BY_MAL_QUERY = `query ($idMal: Int) { Media(idMal: $idMal, type: ANIME) { ${MEDIA_FIELDS} } }`;

// AniList answers an unknown id with an HTTP 404. That is an answer, not an outage.
async function mediaOrNull(query, variables) {
  try {
    return shape((await gql(query, variables)).Media);
  } catch (err) {
    if (err.status === 404) return null;
    throw err;
  }
}

export function byMalId(malId) {
  const id = Number(malId);
  if (!Number.isInteger(id) || id <= 0) return Promise.resolve(null);
  return cached(
    `anilist:mal:${id}`,
    24 * 60 * 60 * 1000,
    () => mediaOrNull(BY_MAL_QUERY, { idMal: id }),
    { staleFor: 24 * 60 * 60 * 1000 }
  );
}

const MEDIA_TTL_MS = 60 * 60 * 1000;

export function byId(id) {
  return cached(
    `anilist:media:${id}`,
    MEDIA_TTL_MS,
    () => mediaOrNull(BY_ID_QUERY, { id: Number(id) }),
    { staleFor: MEDIA_TTL_MS }
  );
}

// Every list query asks for the same MEDIA_FIELDS and shapes them the same way byId does, so each
// result is also the answer byId would have fetched. Seeding it means opening a Discover card costs
// no AniList call for the title itself. Only fixed-shape lists call this: a search page's titles are
// whatever was typed, and anilist: entries are protected from eviction, so seeding from searches
// would grow the cache with every query.
function rememberMedia(media) {
  for (const item of media) {
    if (item?.id) prime(`anilist:media:${item.id}`, item, MEDIA_TTL_MS, { staleFor: MEDIA_TTL_MS });
  }
  // The same rows' images, in both card sizes (the browser picks by screen), onto the NAS ahead of
  // the first view. In the background: a page never waits on this.
  const urls = media.flatMap(item => [item?.cover, item?.cover?.replace("/cover/large/", "/cover/medium/"), item?.banner]).filter(Boolean);
  images.prewarm(urls).catch(() => {});
}

function shape(media) {
  if (!media) return null;
  return {
    id: media.id,
    malId: media.idMal,
    title: {
      romaji: media.title?.romaji || null,
      english: media.title?.english || null,
      native: media.title?.native || null,
      display: media.title?.english || media.title?.romaji || media.title?.native || "Untitled"
    },
    synopsis: (media.description || "").replace(/<[^>]+>/g, "").trim() || null,
    cover: media.coverImage?.extraLarge || media.coverImage?.large || null,
    accent: media.coverImage?.color || null,
    banner: media.bannerImage || null,
    format: media.format,
    status: media.status,
    episodes: media.episodes,
    duration: media.duration,
    season: media.season,
    seasonYear: media.seasonYear,
    genres: media.genres || [],
    score: media.averageScore,
    popularity: media.popularity,
    startDate: media.startDate,
    nextEpisode: media.nextAiringEpisode
      ? {
          episode: media.nextAiringEpisode.episode,
          airingAt: media.nextAiringEpisode.airingAt,
          timeUntil: media.nextAiringEpisode.timeUntilAiring
        }
      : null,
    studio: media.studios?.nodes?.[0]?.name || null,
    directPrequels: countPrequels(media.relations),
    siteUrl: media.siteUrl
  };
}

// How many entries hang off this one directly. Note this is one hop, not the length of the chain:
// The Apothecary Diaries 3rd Season has exactly one PREQUEL edge even though two seasons precede
// it. Use prequelDepth when the answer has to be an ordinal.
function countPrequels(relations) {
  let count = 0;
  for (const edge of relations?.edges || []) {
    if (edge.relationType === "PREQUEL" && edge.node?.format !== "MOVIE") count += 1;
  }
  return count;
}

// Broadcast continuations only. A movie, an OVA or a side story is not a season, so following one
// would inflate the ordinal and point at the wrong Sonarr season.
const CHAIN_FORMATS = new Set(["TV", "TV_SHORT"]);

// Walking the chain costs one query per hop, so refuse to walk forever if AniList ever hands back
// a cycle. Nothing legitimate comes close: the longest broadcast chains are single digits.
const MAX_CHAIN_HOPS = 8;

const CHAIN_QUERY = `
  query ($id: Int) {
    Media(id: $id, type: ANIME) {
      id
      relations {
        edges {
          relationType
          node { id format startDate { year month day } }
        }
      }
    }
  }
`;

// How many broadcast seasons precede this one. This is the ordinal the Sonarr season number is
// derived from when air dates cannot decide, so "third season" has to come back as 2 and not as
// the 1 that counting direct edges gives.
//
// Cached for a day: relations only change when AniList adds a sequel announcement.
export function prequelDepth(anilistId) {
  const id = Number(anilistId);
  if (!Number.isInteger(id) || id <= 0) return Promise.resolve(0);
  return cached(`anilist:prequel-depth:${id}`, 24 * 60 * 60 * 1000, () => walkPrequels(id), { staleFor: 24 * 60 * 60 * 1000 });
}

// The broadcast chain this title sits in, earliest season first, as AniList ids. Same rules as
// prequelDepth (TV continuations only, earliest start wins a split) walked in both directions, so
// the panel can show where in the story a title falls and what of it is already in the library.
// A hop that fails fails the walk: a half-walked chain cached for a day would be a confident wrong
// answer, so the strip is skipped this once and the next open tries again.
export function franchise(anilistId) {
  const id = Number(anilistId);
  if (!Number.isInteger(id) || id <= 0) return Promise.resolve([id]);
  return cached(`anilist:franchise:${id}`, 24 * 60 * 60 * 1000, () => walkChain(id), { staleFor: 24 * 60 * 60 * 1000 });
}

async function chainNeighbours(id) {
  const data = await gql(CHAIN_QUERY, { id });
  const edges = (data?.Media?.relations?.edges || []).filter(edge => CHAIN_FORMATS.has(edge.node?.format) && edge.node?.id);
  // Year, then month, then day; a missing part sorts last, as an unannounced date should.
  const stamp = node => (node.startDate?.year ?? 9999) * 10000 + (node.startDate?.month ?? 99) * 100 + (node.startDate?.day ?? 99);
  const byStart = (a, b) => stamp(a) - stamp(b);
  return {
    prequels: edges.filter(edge => edge.relationType === "PREQUEL").map(edge => edge.node).sort(byStart),
    sequels: edges.filter(edge => edge.relationType === "SEQUEL").map(edge => edge.node).sort(byStart)
  };
}

async function walkChain(startId) {
  const seen = new Set([startId]);
  const before = [];
  const after = [];

  for (const [direction, out] of [["prequels", before], ["sequels", after]]) {
    let current = startId;
    for (let hop = 0; hop < MAX_CHAIN_HOPS; hop += 1) {
      const next = (await chainNeighbours(current))[direction].find(node => !seen.has(node.id));
      if (!next) break;
      seen.add(next.id);
      out.push(next.id);
      current = next.id;
    }
  }

  return [...before.reverse(), startId, ...after];
}

async function walkPrequels(startId) {
  const seen = new Set([startId]);
  let current = startId;
  let depth = 0;

  for (let hop = 0; hop < MAX_CHAIN_HOPS; hop += 1) {
    let data;
    try {
      data = await gql(CHAIN_QUERY, { id: current });
    } catch {
      // A failed hop means the depth is unknown, not zero. Returning what has been counted so far
      // would be a confident wrong answer, and the caller treats null as "ask the user".
      return null;
    }

    const prequels = (data?.Media?.relations?.edges || [])
      .filter(edge => edge.relationType === "PREQUEL" && CHAIN_FORMATS.has(edge.node?.format))
      .map(edge => edge.node)
      .filter(node => node?.id && !seen.has(node.id));

    if (prequels.length === 0) return depth;

    // Several prequels means a split or a reboot. The earliest one is the start of the broadcast
    // order, which is what Sonarr's season numbering follows.
    prequels.sort((a, b) => (a.startDate?.year ?? 9999) - (b.startDate?.year ?? 9999));
    const next = prequels[0];

    seen.add(next.id);
    current = next.id;
    depth += 1;
  }

  return null;
}
