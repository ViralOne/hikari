import type { AnimeDetail } from "../../api";

/**
 * seen      watched, by Jellyfin or by AniList
 * ready     in the library and not watched
 * unlinked  downloaded, but Shoko is not using the file, so Jellyfin does not show it
 * missing   aired, and the library has other episodes but not this one
 * unaired   not broadcast yet
 * none      aired, and the season is not in the library
 * unknown   aired, and the library cannot say for this one episode
 */
export type TileState = "seen" | "ready" | "unlinked" | "missing" | "unaired" | "none" | "unknown";

export type Tile = {
  number: number;
  state: TileState;
  name: string | null;
  /** The Jellyfin item, when there is one to open. */
  itemId: string | null;
  /** The file Shoko has not linked, when that is what is wrong. */
  shokoFileId: number | null;
};

export const TILE_LABEL: Record<TileState, string> = {
  seen: "Watched",
  ready: "Ready to watch",
  unlinked: "Downloaded, not linked",
  missing: "Missing file",
  unaired: "Not aired yet",
  none: "Not in library",
  unknown: "Aired"
};

type Source = Pick<
  AnimeDetail,
  "episodes" | "status" | "nextEpisode" | "watch" | "list" | "shoko" | "library" | "movie"
>;

/** Whether files of this very season are here. The matches left out cover the whole series. */
export const ownsSeason = (anime: Pick<AnimeDetail, "movie" | "watch" | "shoko">): boolean =>
  Boolean(anime.movie || (anime.watch?.season && anime.watch.onDisk > 0) || (anime.shoko?.onDisk ?? 0) > 0);

/** Whether the show is here at all, this season or another. */
export const inLibrary = (anime: Pick<AnimeDetail, "library" | "movie" | "watch" | "shoko">): boolean =>
  Boolean(
    anime.movie || anime.watch || (anime.library && anime.library.episodeFileCount > 0) || (anime.shoko?.onDisk ?? 0) > 0
  );

/** How many episodes have been broadcast, or null when nothing says. */
function airedCount(anime: Source, total: number | null): number | null {
  if (anime.nextEpisode) return Math.max(anime.nextEpisode.episode - 1, 0);
  if (anime.status === "NOT_YET_RELEASED") return 0;
  if (anime.status === "FINISHED") return total;
  return anime.watch?.aired ?? null;
}

/** One tile per episode of this season, with the most specific thing known about each. */
export function episodeTiles(anime: Source): Tile[] {
  const items = new Map((anime.watch?.episodes?.items ?? []).map(item => [item.number, item]));
  const rows = new Map(
    (anime.shoko?.report?.rows ?? []).filter(row => row.episode !== null).map(row => [row.episode!, row])
  );
  const shokoMissing = new Set(anime.shoko?.files?.missing ?? []);
  const progress = anime.list?.progress ?? 0;

  const length = anime.episodes ?? (anime.watch?.season ? anime.watch.total : null) ?? anime.shoko?.totalEpisodes ?? null;
  const aired = airedCount(anime, length);
  // An airing show can have no announced length, so what is known to exist stands in for it.
  const count = Math.max(length ?? Math.max(aired ?? 0, progress, ...items.keys(), ...rows.keys(), 0), 0);

  // With a file listed per episode, one that is not there is missing rather than unknown.
  const perEpisode = items.size > 0 || Boolean(anime.shoko?.onDisk);

  const stateOf = (number: number): TileState => {
    const item = items.get(number);
    if (item) return item.played || number <= progress ? "seen" : "ready";

    const row = rows.get(number)?.state;
    if (row === "not-aired") return "unaired";
    if (row === "on-disk-unlinked" || row === "on-disk-not-hashed") return "unlinked";
    if (row === "not-downloaded") return "missing";

    if (number <= progress) return "seen";
    if (aired !== null && number > aired) return "unaired";
    if (!inLibrary(anime)) return "none";
    if (!ownsSeason(anime)) return "unknown";
    if (items.size === 0 && anime.shoko && !shokoMissing.has(number)) return "ready";
    return perEpisode && aired !== null ? "missing" : "unknown";
  };

  return Array.from({ length: count }, (_unused, index) => {
    const number = index + 1;
    return {
      number,
      state: stateOf(number),
      name: items.get(number)?.name ?? null,
      itemId: items.get(number)?.id ?? null,
      shokoFileId: rows.get(number)?.shokoFile?.fileId ?? null
    };
  });
}

/** The episode to start on: the one in the address, else the first not watched, else the last. */
export function pickTile(tiles: Tile[], wanted: number | null): Tile | null {
  return (
    tiles.find(tile => tile.number === wanted) ?? tiles.find(tile => tile.state !== "seen") ?? tiles[tiles.length - 1] ?? null
  );
}

export const TILES_PER_PAGE = 60;

/** A show with hundreds of episodes is drawn a stretch at a time. */
export const tilePage = (number: number) => Math.floor((number - 1) / TILES_PER_PAGE);
