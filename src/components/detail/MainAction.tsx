import { Show } from "solid-js";
import type { AnimeDetail } from "../../api";
import { countdown } from "../../format";
import { Icon } from "../Icon";
import type { DetailActions } from "./actions";
import { ownsSeason, type Tile } from "./episodes";
import { defaultSelection, requestLabel, sendableSeasons } from "./seasons";

type Action = { label: string; icon?: string; href?: string; run?: () => void };

const jumpTo = (id: string) => {
  const section = document.getElementById(id);
  section?.scrollIntoView({ block: "start", behavior: "smooth" });
  section?.focus({ preventScroll: true });
};

/** The one thing you most likely want to do with this title, for the episode picked. */
export function MainAction(props: { anime: AnimeDetail; actions: DetailActions; tile: Tile | null }) {
  const isMovie = () => props.anime.format === "MOVIE";

  const requestAction = (): Action | null => {
    const match = props.anime.request;
    const search = props.anime.links?.search;
    if (!match?.matched) return search ? { label: "Find in Jellyseerr", icon: "external", href: search } : null;
    if (props.actions.requestedSelection()) return { label: "Requested", icon: "check" };
    if (match.notOnTmdbYet) return { label: "Not available to request yet" };

    const seasons = match.seasons ?? [];
    if (seasons.length > 0 && seasons.every(season => season.taken)) return { label: "Already requested", icon: "check" };
    if (match.mediaType === "movie" && match.status && !["none", "unknown", "deleted"].includes(match.status)) {
      return { label: "Already requested", icon: "check" };
    }

    const chosen = sendableSeasons(seasons, props.actions.selectionOverride() ?? defaultSelection(seasons, match.suggestedSeason));
    // Anything that needs a decision goes to the form that explains it, rather than guessing here.
    const clear = seasons.length === 0 || chosen.length === 1;
    if (!clear || props.anime.cours?.lumped) {
      return { label: "Choose what to request", icon: "download", run: () => jumpTo("request") };
    }
    return {
      label: requestLabel(match.mediaType, chosen),
      icon: "download",
      run: () =>
        props.actions.submit(
          match.tmdbId!,
          match.mediaType!,
          seasons.length === 0 ? "all" : chosen,
          props.anime.routing?.treatedAsAnime === false
        )
    };
  };

  const action = (): Action | null => {
    const tile = props.tile;
    const link = props.anime.links?.jellyfin;

    if (tile?.itemId && link) {
      const what = isMovie() ? "the movie" : `episode ${tile.number}`;
      return {
        label: tile.state === "seen" ? `Watch ${what} again` : `Play ${what}`,
        icon: "play",
        href: link + encodeURIComponent(tile.itemId)
      };
    }
    if (!ownsSeason(props.anime)) return requestAction();

    if (tile?.state === "missing" || tile?.state === "unlinked") {
      return props.anime.shoko?.report
        ? { label: `Fix episode ${tile.number}`, icon: "search", run: () => jumpTo("missing") }
        : null;
    }
    if (tile?.state === "unaired") {
      const next = props.anime.nextEpisode;
      return {
        label:
          next?.episode === tile.number
            ? `Episode ${tile.number} airs in ${countdown(next.timeUntil)}`
            : `Episode ${tile.number} has not aired`
      };
    }
    const series = props.anime.watch?.ids[0];
    return series && link ? { label: "Open in Jellyfin", icon: "play", href: link + encodeURIComponent(series) } : null;
  };

  return (
    <Show when={action()}>
      {current => (
        <Show
          when={current().href}
          fallback={
            <button class="btn primary main-action" disabled={props.actions.busy() || !current().run} onClick={() => current().run?.()}>
              <Show when={current().icon}>{icon => <Icon name={icon()} />}</Show>
              {current().label}
            </button>
          }
        >
          {href => (
            <a class="btn primary main-action" href={href()} target="_blank" rel="noreferrer">
              <Show when={current().icon}>{icon => <Icon name={icon()} />}</Show>
              {current().label}
            </a>
          )}
        </Show>
      )}
    </Show>
  );
}
