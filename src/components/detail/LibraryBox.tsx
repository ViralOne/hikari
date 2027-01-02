import { For, Show } from "solid-js";
import type { AnimeDetail } from "../../api";
import { bytes } from "../../format";
import type { DetailActions } from "./actions";

/** What is on disk, and whether the three things that track it agree. */
export function LibraryBox(props: { anime: AnimeDetail; actions: DetailActions }) {
  const actions = () => props.actions;
  const entry = () => props.anime.library ?? props.anime.movie ?? null;
  const isFilm = () => Boolean(props.anime.movie) || props.anime.format === "MOVIE";

  const onDisk = () => {
    const { watch, shoko } = props.anime;
    if (watch?.season) return watch.total ? `${watch.onDisk} of ${watch.total}` : `${watch.onDisk} episodes`;
    if (shoko) return `${shoko.onDisk} of ${shoko.totalEpisodes}`;
    const held = entry();
    if (!held) return "Nothing";
    if (isFilm()) return held.episodeFileCount > 0 ? bytes(held.sizeOnDisk) : "Nothing";
    return `${held.episodeFileCount} of ${held.episodeCount}, all seasons`;
  };

  const behind = () => {
    const { watch, list } = props.anime;
    return Boolean(watch?.scoped && watch.episodes && list && list.progress > watch.episodes.progress);
  };

  const matchedBy = () => {
    const held = entry();
    if (!held) return null;
    if (held.via === "shoko:tvdb") return "TVDB id, exact";
    if (held.via === "tmdb") return "TMDB id, exact";
    return `Title, ${Math.round(held.confidence * 100)}% similar`;
  };

  return (
    <section class="win-section">
      <div class="win-head">
        <h3>Library</h3>
        <Show when={props.anime.watch?.episodes}>
          {episodes => <span>{episodes().played} of {episodes().total} files watched</span>}
        </Show>
      </div>

      <div class="lib-facts">
        <div>
          <span>On disk</span>
          <b>{onDisk()}</b>
        </div>
        {/* Left out without a match: Shoko finds shows by MyAnimeList id, which it often lacks for new
            ones, so no match says nothing about the files. */}
        <Show when={props.anime.shoko}>
          {shoko => (
            <div>
              <span>Shoko</span>
              <b>{shoko().onDisk} recognised</b>
            </div>
          )}
        </Show>
        <div>
          <span>{isFilm() ? "Radarr" : "Sonarr"}</span>
          <b>{entry() ? (entry()!.monitored ? "Monitored" : "Not monitored") : "Not added"}</b>
        </div>
      </div>
      <Show when={entry()?.path}>{path => <div class="lib-path">{path()}</div>}</Show>

      <Show when={props.anime.library && props.anime.library.seriesType !== "anime" && !isFilm()}>
        <div class="notice bad">
          Sonarr has this as <strong>{props.anime.library!.seriesType}</strong>. Anime releases use absolute episode
          numbering, so imports will mismatch until this is <strong>anime</strong>.
        </div>
        <button class="btn" disabled={actions().busy()} onClick={() => actions().fixSeriesType(props.anime.library!.id)}>
          Set series type to anime
        </button>
      </Show>

      {/* Jellyfin keys played flags to item ids, so a Shokofin VFS rebuild orphans the
          whole history and a watched season reads as 0. AniList usually survives that, so
          it can be copied back. */}
      {/* Against the furthest watched episode, not how many are watched: with the first
          nine of a season undownloaded those are nine apart, and comparing the count
          offers to "catch Jellyfin up" to progress it is already ahead of. */}
      <Show
        when={behind()}
      >
        <Show
          when={actions().playedPlan()}
          fallback={
            <button
              class="btn"
              disabled={actions().busy()}
              onClick={() => actions().syncJellyfin(props.anime.id, undefined, false)}
            >
              Mark {props.anime.list!.progress} episode
              {props.anime.list!.progress === 1 ? "" : "s"} played in Jellyfin (from AniList)
            </button>
          }
        >
          {plan => (
            <div class="plan">
              <Show
                when={plan().episodes.length > 0}
                fallback={
                  <div class="notice info">
                    Jellyfin already has {plan().covers} episode
                    {plan().covers === 1 ? "" : "s"} marked played
                    {plan().byEpisode ? ` up to episode ${plan().upTo}` : ""}.
                  </div>
                }
              >
                <div class="box-title">
                  {plan().executed ? "Marked" : "Would mark"} {plan().episodes.length} of {plan().total}{" "}
                  played in {plan().item}
                </div>
                <For each={plan().episodes}>
                  {item => (
                    <div class="plan-row">
                      <span class="plan-ep">
                        S{String(item.season ?? 0).padStart(2, "0")}E
                        {String(item.episode ?? 0).padStart(2, "0")}
                      </span>
                      <span class="dim">{item.name}</span>
                    </div>
                  )}
                </For>
                <Show when={!plan().executed}>
                  <button
                    class="btn primary"
                    disabled={actions().busy()}
                    onClick={() => actions().syncJellyfin(props.anime.id, plan().upTo, true)}
                  >
                    Mark them played
                  </button>
                  <div class="hint">
                    Only marks played, never unmarks, and only{" "}
                    {plan().byEpisode
                      ? `up to episode ${plan().upTo}`
                      : `the first ${plan().upTo} of this item`}
                    .
                  </div>
                </Show>
              </Show>
            </div>
          )}
        </Show>
      </Show>

      <Show when={entry() || props.anime.shoko || props.anime.watch}>
        <details class="lib-more">
          <summary>How these were matched</summary>
          <dl>
            <Show when={matchedBy()}>
              {via => (
                <div>
                  <dt>{isFilm() ? "Radarr" : "Sonarr"}</dt>
                  <dd>
                    {entry()!.title}. {via()}
                  </dd>
                </div>
              )}
            </Show>
            <Show when={props.anime.watch}>
              {watch => (
                <div>
                  <dt>Jellyfin</dt>
                  <dd>
                    {watch().name}, by {watch().via}
                    {watch().season ? "" : ". This can cover other seasons too, so single episodes are not shown as watched"}
                  </dd>
                </div>
              )}
            </Show>
            <Show when={props.anime.shoko}>
              {shoko => (
                <div>
                  <dt>Shoko</dt>
                  <dd>
                    {shoko().name}, by {shoko().via}
                  </dd>
                </div>
              )}
            </Show>
            <Show when={props.anime.shoko?.files?.groups?.length ? props.anime.shoko.files.groups : null}>
              {groups => (
                <div>
                  <dt>Releases</dt>
                  <dd>
                    {groups().map(group => `${group.name} (${group.count})`).join(", ")}
                    {props.anime.shoko?.files?.mixedGroups ? ". Subtitle style and quality may change between episodes" : ""}
                  </dd>
                </div>
              )}
            </Show>
            <Show when={props.anime.shoko?.sources.length ? props.anime.shoko.sources : null}>
              {sources => (
                <div>
                  <dt>Source</dt>
                  <dd>{sources().map(source => `${source.name} (${source.count})`).join(", ")}</dd>
                </div>
              )}
            </Show>
            <Show when={entry() && entry()!.sizeOnDisk > 0}>
              <div>
                <dt>Size</dt>
                <dd>{bytes(entry()!.sizeOnDisk)}</dd>
              </div>
            </Show>
          </dl>
        </details>
      </Show>
    </section>
  );
}
