import { createMemo, createSignal, For, Repeat, Show } from "solid-js";
import type { RequestList, SeerRequest } from "../api";
import { StateLabel } from "../components/StateLabel";
import { requestState, shortDate } from "../format";
import { navigate } from "../router";
import { animePath } from "../routes";

// A phone shows one column, where twelve cards are several screens of scrolling.
const AT_FIRST = window.matchMedia("(max-width: 900px)").matches ? 5 : 12;

type Group = { id: string; title: string; states: SeerRequest["state"][]; note?: string };
const GROUPS: Group[] = [
  { id: "attention", title: "Needs attention", states: ["failed", "approval"], note: "open one in Jellyseerr to retry or approve it" },
  { id: "coming", title: "On the way", states: ["partial", "searching"] },
  { id: "unreleased", title: "Not out yet", states: ["unreleased"] },
  { id: "ready", title: "In your library", states: ["ready"] },
  { id: "gone", title: "No longer in your library", states: ["removed", "declined"] }
];

// Soonest first, and anything without a date after everything that has one.
const byRelease = (a: SeerRequest, b: SeerRequest) => (a.releasedOn ?? "9999").localeCompare(b.releasedOn ?? "9999");

const seasonText = (seasons: number[]) =>
  seasons.length === 0 ? "Series" : seasons.length === 1 ? `Season ${seasons[0]}` : `Seasons ${seasons.join(", ")}`;

export function Requests(props: { list: RequestList; search: string }) {
  const animeOnly = createMemo(() => new URLSearchParams(props.search).get("scope") === "anime");
  const anime = createMemo(() => props.list.items.filter(item => item.isAnime));
  const shown = createMemo(() => (animeOnly() ? anime() : props.list.items));

  const groups = createMemo(() =>
    GROUPS.map(group => {
      const items = shown().filter(item => group.states.includes(item.state));
      return { ...group, items: group.id === "unreleased" ? [...items].sort(byRelease) : items };
    }).filter(group => group.items.length > 0)
  );

  const pick = (scope: "all" | "anime") =>
    navigate(scope === "anime" ? "/activity/requests?scope=anime" : "/activity/requests", { replace: true });

  return (
    <>
      <Show when={props.list.error}>
        {error => (
          <section class="section">
            <div class="notice bad">Jellyseerr did not answer: {error()}</div>
          </section>
        )}
      </Show>
      <Show when={!props.list.error && props.list.items.length === 0}>
        <div class="empty">
          <strong>No requests yet</strong>
          {props.list.configured
            ? "Open any anime in Discover and press Request. It shows up here with its progress."
            : "Connect Jellyseerr in Settings to request anime and follow it here."}
        </div>
      </Show>
      <Show when={props.list.items.length > 0}>
        <section class="section act-bar">
          <div class="chips" role="group" aria-label="Show">
            <button class={["btn ghost tiny", { active: !animeOnly() }]} aria-pressed={animeOnly() ? "false" : "true"} onClick={() => pick("all")}>
              All {props.list.items.length}
            </button>
            <button class={["btn ghost tiny", { active: animeOnly() }]} aria-pressed={animeOnly() ? "true" : "false"} onClick={() => pick("anime")}>
              Anime {anime().length}
            </button>
          </div>
          <Show when={props.list.total > props.list.items.length}>
            <span class="section-note">
              the latest {props.list.items.length} of {props.list.total}
            </span>
          </Show>
        </section>
        <Show when={shown().length === 0}>
          <div class="empty">
            <strong>No anime among these</strong>
            Switch to All to see every request.
          </div>
        </Show>
        <For each={groups()} keyed={group => group.id}>
          {group => <RequestGroup title={group().title} note={group().note} items={group().items} />}
        </For>
      </Show>
    </>
  );
}

function RequestGroup(props: { title: string; note?: string; items: SeerRequest[] }) {
  const [open, setOpen] = createSignal(false);
  const visible = createMemo(() => (open() ? props.items : props.items.slice(0, AT_FIRST)));
  return (
    <section class="section">
      <div class="section-head">
        <h2 class="section-title">{props.title}</h2>
        <span class="section-note">
          {props.items.length}
          <Show when={props.note}>, {props.note}</Show>
        </span>
      </div>
      <div class="req-grid">
        <For each={visible()} keyed={item => item.id}>
          {item => <RequestCard item={item()} />}
        </For>
      </div>
      <Show when={props.items.length > AT_FIRST}>
        <button class="btn ghost tiny req-more" aria-expanded={open() ? "true" : "false"} onClick={() => setOpen(value => !value)}>
          {open() ? "Show fewer" : `Show all ${props.items.length}`}
        </button>
      </Show>
    </section>
  );
}

function RequestCard(props: { item: SeerRequest }) {
  // A failed or waiting request is sorted out in Jellyseerr, so that is where its card goes.
  const inside = () => (props.item.anilistId && !["failed", "approval"].includes(props.item.state) ? animePath(props.item.anilistId) : null);
  const href = () => inside() ?? props.item.url ?? undefined;
  return (
    <a class="req" href={href()} target={inside() ? undefined : "_blank"} rel={inside() ? undefined : "noreferrer"}>
      <span class="req-art">
        <Show when={props.item.poster}>
          {poster => <img src={`/img/tmdb/w154${poster()}`} alt="" loading="lazy" decoding="async" />}
        </Show>
      </span>
      <span class="req-text">
        <span class="req-title">{props.item.title ?? `TMDB ${props.item.tmdbId ?? "title"}`}</span>
        <span class="req-what">
          {props.item.mediaType === "tv" ? seasonText(props.item.seasons) : "Movie"}
          <Show when={props.item.mediaType === "movie" && props.item.year}>{year => <>, {year()}</>}</Show>
        </span>
        <StateLabel state={requestState(props.item)} raw={null} />
        <span class="req-by">
          {props.item.requestedBy ? `${props.item.requestedBy}, ` : ""}
          {shortDate(props.item.createdAt)}
        </span>
      </span>
    </a>
  );
}

export function RequestsLoading() {
  return (
    <section class="section">
      <div class="req-grid">
        <Repeat count={9}>{() => <div class="skeleton req-skeleton" />}</Repeat>
      </div>
    </section>
  );
}
