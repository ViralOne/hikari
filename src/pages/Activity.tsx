import { createMemo, createSignal, For, Loading, Match, onSettled, Repeat, Show, Switch } from "solid-js";
import { getActivity, getRequests, TORRENT_PAGE_SIZES } from "../api";
import { bytes, eta, queueState, speed, torrentState } from "../format";
import { StateLabel } from "../components/StateLabel";
import { AnimeHealthSection } from "./AnimeHealth";
import { SonarrLabel } from "../components/SonarrLabel";
import { Tabs } from "../components/Tabs";
import { navigate } from "../router";
import { ACTIVITY_TABS, activityPath, type ActivityTab } from "../routes";
import { Requests, RequestsLoading } from "./Requests";

const fetchActivity = (_token: number, _tick: number, scope: "anime" | "all", page: number, size: number) =>
  getActivity(scope, page, size);

type Scope = "all" | "anime";
const SCOPE_KEY = "hikari:activity:scope";
// Anime is the default; "all" is only kept once someone picks it.
const storedScope = (): Scope => (localStorage.getItem(SCOPE_KEY) === "all" ? "all" : "anime");

const TITLES: Record<ActivityTab, string> = { downloads: "Downloads", requests: "Requests", health: "Health" };

const fetchRequests = (_token: number, _tick: number) => getRequests();

export function Activity(props: { tab: ActivityTab; token: number; search: string }) {
  const [tick, setTick] = createSignal(0);
  onSettled(() => {
    const timer = setInterval(() => setTick(value => value + 1), 60000);
    return () => clearInterval(timer);
  });
  // Read on every tab, for the count of the ones that went wrong: a failed request says nothing
  // anywhere else, and looks exactly like one that is still on its way.
  const requests = createMemo(() => fetchRequests(props.token, tick()));
  const attention = createMemo(() => requests().items.filter(item => item.state === "failed" || item.state === "approval").length);

  const badge = () => (
    <Loading fallback={null}>
      <Show when={attention() > 0}>
        <span class="tab-count">
          {attention()}
          <span class="visually-hidden"> need attention</span>
        </span>
      </Show>
    </Loading>
  );

  return (
    <>
      <div class="section">
        <Tabs
          label="Activity"
          items={ACTIVITY_TABS.map(tab => ({
            title: TITLES[tab],
            href: activityPath(tab),
            current: props.tab === tab,
            badge: tab === "requests" ? badge : undefined
          }))}
        />
      </div>
      <Switch>
        <Match when={props.tab === "downloads"}>
          <Downloads token={props.token} search={props.search} />
        </Match>
        <Match when={props.tab === "requests"}>
          <Loading fallback={<RequestsLoading />}>
            <Requests list={requests()} search={props.search} />
          </Loading>
        </Match>
        <Match when={props.tab === "health"}>
          <AnimeHealthSection token={props.token} />
        </Match>
      </Switch>
    </>
  );
}

function Downloads(props: { token: number; search: string }) {
  // A live download dashboard that only refreshed on mount showed frozen numbers while the
  // server-side data turned over every 15s.
  const [tick, setTick] = createSignal(0);
  onSettled(() => {
    const timer = setInterval(() => setTick(value => value + 1), 15000);
    return () => clearInterval(timer);
  });

  // Anime-only is the default on an anime box; the choice is remembered.
  // The address says so first, so a refresh or a shared link shows the same rows.
  const params = createMemo(() => new URLSearchParams(props.search));
  const scope = createMemo<Scope>(() => {
    const asked = params().get("scope");
    return asked === "all" || asked === "anime" ? asked : storedScope();
  });
  // The server sends one page of torrents; a thousand rows are never fetched or drawn at once.
  const page = createMemo(() => Math.max(Math.trunc(Number(params().get("page"))) || 1, 1));
  const pageSize = createMemo<number>(
    () => TORRENT_PAGE_SIZES.find(size => size === Number(params().get("size"))) ?? TORRENT_PAGE_SIZES[0]
  );
  const show = (next: { scope?: Scope; page?: number; size?: number }) => {
    const query = new URLSearchParams(props.search);
    query.set("scope", next.scope ?? scope());
    query.set("page", String(next.page ?? 1));
    query.set("size", String(next.size ?? pageSize()));
    navigate(`/activity?${query}`, { replace: true });
  };
  const setPage = (next: number) => show({ page: next });
  const pickScope = (next: Scope) => {
    localStorage.setItem(SCOPE_KEY, next);
    show({ scope: next });
  };
  const pickSize = (next: number) => show({ size: next });

  const data = createMemo(() => fetchActivity(props.token, tick(), scope(), page(), pageSize()));
  const queue = createMemo(() =>
    scope() === "anime" ? data().queue.filter(item => item.seriesType === "anime") : data().queue
  );
  // Already scoped and paged by the server.
  const torrents = () => data().torrents;
  const paging = () => data().torrentPage;

  // Over the whole scoped list, not the visible page, so the numbers hold still while paging.
  const totals = createMemo(() => ({
    queue: queue().length,
    active: data().torrentStats.active,
    down: data().torrentStats.down,
    up: data().torrentStats.up,
    anime: data().torrentStats.anime
  }));

  return (
    <Loading
      fallback={
        <div class="section">
          <Repeat count={4}>
            {() => <div class="skeleton" style={{ height: "60px", "margin-bottom": "10px" }} />}
          </Repeat>
        </div>
      }
    >
      <section class="section act-bar">
          <div class="chips" role="group" aria-label="Show">
            <button class={["btn ghost tiny", { active: scope() === "anime" }]} aria-pressed={scope() === "anime" ? "true" : "false"} onClick={() => pickScope("anime")}>
              Anime
            </button>
            <button class={["btn ghost tiny", { active: scope() === "all" }]} aria-pressed={scope() === "all" ? "true" : "false"} onClick={() => pickScope("all")}>
              All
            </button>
          </div>
          <span class="section-note">
            {totals().queue} in Sonarr queue · {totals().active} downloading · ↓ {speed(totals().down)} · ↑{" "}
            {speed(totals().up)} · {totals().anime} anime torrents
          </span>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">Sonarr queue</h2>
        </div>
        <Show when={data().errors.queue}>
          {error => <div class="notice bad">Sonarr unreachable: {error()}</div>}
        </Show>
        <Show
          when={queue().length > 0}
          fallback={
            <Show when={!data().errors.queue}>
              <div class="notice info">{scope() === "anime" ? "No anime in the Sonarr queue." : "Queue is empty. Nothing downloading or importing."}</div>
            </Show>
          }
        >
          <div class="box" style={{ padding: "14px 6px" }}>
            <table class="table stack">
              <thead>
                <tr>
                  <th>Series</th>
                  <th>Episode</th>
                  <th>Quality</th>
                  <th>State</th>
                  <th class="num">Left</th>
                </tr>
              </thead>
              <tbody>
                <For each={queue()}>
                  {item => (
                    <tr>
                      <td class="fill">
                        <div class="truncate">{item.series}</div>
                        <Show when={item.messages.length > 0}>
                          <div class="act-message">{item.messages[0]}</div>
                        </Show>
                      </td>
                      <td>{item.episode ?? "—"}</td>
                      <td style={{ "white-space": "nowrap" }}>{item.quality ?? "—"}</td>
                      <td>
                        <StateLabel state={queueState(item.trackedStatus ?? item.status)} raw={item.trackedStatus ?? item.status} />
                      </td>
                      <td class={["num", { "empty-cell": !item.sizeleft }]} data-label="left">{item.sizeleft ? bytes(item.sizeleft) : "—"}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </section>

      <section class="section">
        <div class="section-head">
          <h2 class="section-title">Torrents</h2>
          <span class="section-note">{scope() === "anime" ? "anime only" : "anime library and anything currently active"}</span>
        </div>
        <Show when={data().errors.torrents}>
          {error => <div class="notice bad">qBittorrent unreachable: {error()}</div>}
        </Show>
        <Show
          when={torrents().length > 0}
          fallback={
            <Show when={!data().errors.torrents}>
              <div class="notice info">No matching torrents in qBittorrent.</div>
            </Show>
          }
        >
          <div class="box" style={{ padding: "14px 6px" }}>
            <table class="table stack">
              <thead>
                <tr>
                  <th>Name</th>
                  <th>State</th>
                  <th style={{ width: "110px" }}>Progress</th>
                  <th class="num">Size</th>
                  <th class="num">Ratio</th>
                  <th class="num">ETA</th>
                </tr>
              </thead>
              <tbody>
                <For each={torrents()}>
                  {torrent => (
                    <tr>
                      <td class="fill">
                        <div class="truncate" title={torrent.name}>
                          {torrent.name}
                        </div>
                        <div class="act-sub">
                          {/* Anime is matched to its Sonarr series; anything else keeps the client's own labels. */}
                          <Show when={torrent.isAnime} fallback={torrent.category || "no category"}>
                            <SonarrLabel series={torrent.sonarr} fallback={torrent.category} />
                          </Show>
                          <Show when={torrent.tags.length > 0}> · qBittorrent: {torrent.tags.join(", ")}</Show>
                        </div>
                      </td>
                      <td>
                        <StateLabel state={torrentState(torrent.state)} raw={torrent.state} />
                      </td>
                      <td class={{ "empty-cell": torrent.progress >= 1 }}>
                        <div class={["bar", { done: torrent.progress >= 1 }]}>
                          <span style={{ width: `${Math.round(torrent.progress * 100)}%` }} />
                        </div>
                      </td>
                      <td class="num">{bytes(torrent.size)}</td>
                      <td class="num" data-label="ratio">{torrent.ratio.toFixed(2)}</td>
                      <td class={["num", { "empty-cell": !torrent.active }]} data-label="ETA">{torrent.active ? eta(torrent.eta) : "—"}</td>
                    </tr>
                  )}
                </For>
              </tbody>
            </table>
          </div>
        </Show>
      </section>

      <Show when={paging().total > TORRENT_PAGE_SIZES[0]}>
        <div class="section pager" role="navigation" aria-label="Torrent pages">
          <button class="btn ghost tiny" disabled={paging().page <= 1} onClick={() => setPage(paging().page - 1)}>
            ‹ Previous
          </button>
          <span class="dim">
            Page {paging().page} of {paging().pages} · {paging().total} torrents
          </span>
          <button class="btn ghost tiny" disabled={paging().page >= paging().pages} onClick={() => setPage(paging().page + 1)}>
            Next ›
          </button>
          <span class="pager-sizes">
            <span class="dim">Show</span>
            <For each={TORRENT_PAGE_SIZES}>
              {size => (
                <button
                  class={["btn ghost tiny", { active: pageSize() === size }]}
                  aria-pressed={pageSize() === size ? "true" : "false"}
                  onClick={() => pickSize(size)}
                >
                  {size}
                </button>
              )}
            </For>
          </span>
        </div>
      </Show>
    </Loading>
  );
}
