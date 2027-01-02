import { createEffect, createMemo, Errored, Loading, onSettled, Show } from "solid-js";
import { cover as coverSet } from "../img";
import { closeAnime } from "../router";
import { createDetailActions } from "./detail/actions";
import { createDetailFetcher } from "./detail/cache";
import { EpisodeGrid } from "./detail/EpisodeGrid";
import { episodeTiles, ownsSeason, pickTile } from "./detail/episodes";
import { LibraryBox } from "./detail/LibraryBox";
import { ListBox } from "./detail/ListBox";
import { MainAction } from "./detail/MainAction";
import { MissingBox } from "./detail/MissingBox";
import { PanelLinks } from "./detail/PanelLinks";
import { RequestBox } from "./detail/RequestBox";
import { SeasonSwitch } from "./detail/SeasonSwitch";
import { WindowHeader } from "./detail/WindowHeader";
import { Icon } from "./Icon";

/**
 * The anime window. A native modal dialog, so the browser keeps focus inside it, makes the page
 * behind it inert, and hands focus back when it closes.
 */
export function Detail(props: { id: number; episode: number | null; token: number; onRequested: () => void }) {
  let dialog: HTMLDialogElement | undefined;

  onSettled(() => {
    dialog?.showModal();
    return () => dialog?.close();
  });

  return (
    <dialog
      class="win"
      ref={element => (dialog = element)}
      aria-label="Anime details"
      onCancel={event => {
        // Closed by leaving the address, so the two cannot disagree.
        event.preventDefault();
        closeAnime();
      }}
      onClick={event => {
        if (event.target === dialog) closeAnime();
      }}
    >
      <button class="win-close" onClick={closeAnime} aria-label="Close">
        <Icon name="close" size={18} />
      </button>
      {/* Focused first, so the window does not open with a ring around the close button. */}
      <div class="win-body" tabindex="-1" autofocus>
        <Errored
          fallback={(error, reset) => (
            <div class="win-error">
              <h2>This title could not be loaded</h2>
              <div class="notice bad">{String(error())}</div>
              <button class="btn" onClick={reset}>
                Try again
              </button>
            </div>
          )}
        >
          <Loading fallback={<WindowSkeleton />} on={props.id}>
            <WindowContent id={props.id} episode={props.episode} token={props.token} onRequested={props.onRequested} />
          </Loading>
        </Errored>
      </div>
    </dialog>
  );
}

function WindowContent(props: { id: number; episode: number | null; token: number; onRequested: () => void }) {
  const { revision, fetchDetail } = createDetailFetcher();
  const detail = createMemo(() => fetchDetail(props.id, props.token, revision()));
  const actions = createDetailActions({ id: () => props.id, onRequested: () => props.onRequested() });

  const tiles = createMemo(() => episodeTiles(detail()));
  const picked = createMemo(() => pickTile(tiles(), props.episode));
  const isFilm = () => detail().format === "MOVIE";
  // Open in full while there is something to decide, tucked away once the season is here.
  const requestOpen = () => !ownsSeason(detail()) || Boolean(detail().cours?.narrowing) || Boolean(actions.requestedSelection());

  let scroller: HTMLDivElement | undefined;
  onSettled(() => {
    actions.loadPermissions();
    return actions.dispose;
  });
  // Another season opens at its top, not wherever the last one was scrolled to.
  createEffect(
    () => props.id,
    () => scroller?.scrollTo(0, 0)
  );

  const request = () => <RequestBox anime={detail()} actions={actions} />;

  return (
    <div class="win-grid" style={{ "--c": detail().accent ?? "var(--accent)" }} ref={element => (scroller = element)}>
      <aside class="win-rail">
        <Show when={detail().cover}>
          {cover => {
            const image = () => coverSet(cover(), "(max-width: 900px) 104px, 250px");
            return <img src={image().src} srcset={image().srcset} sizes={image().sizes} alt="" />;
          }}
        </Show>
        <MainAction anime={detail()} actions={actions} tile={picked()} />
        <ListBox anime={detail()} actions={actions} />
        <PanelLinks anime={detail()} actions={actions} />
      </aside>

      <div class="win-main">
        <WindowHeader anime={detail()} />
        <div class="win-content">
          <Show when={actions.outcome()}>
            {outcome => (
              <div class={["notice", outcome().ok ? "ok" : "bad"]} role="status" aria-live="polite">
                {outcome().message}
              </div>
            )}
          </Show>

          <MissingBox anime={detail()} actions={actions} />
          <Show when={detail().franchise}>{chain => <SeasonSwitch chain={chain()} />}</Show>
          <Show when={!isFilm()}>
            <EpisodeGrid animeId={props.id} tiles={tiles()} picked={picked()?.number ?? null} />
          </Show>

          <Show when={requestOpen()}>
            <section class="win-section" id="request" tabindex="-1">
              {request()}
            </section>
          </Show>
          <LibraryBox anime={detail()} actions={actions} />
          <Show when={!requestOpen() && detail().request?.matched}>
            <details class="lib-more">
              <summary>Request other seasons</summary>
              {request()}
            </details>
          </Show>
        </div>
      </div>
    </div>
  );
}

function WindowSkeleton() {
  return (
    <div class="win-grid" aria-busy="true">
      <aside class="win-rail">
        <div class="skeleton win-skel-cover" />
        <div class="skeleton" style={{ height: "46px" }} />
        <div class="skeleton" style={{ height: "46px" }} />
      </aside>
      <div class="win-main">
        <div class="skeleton" style={{ height: "230px", "border-radius": "0" }} />
        <div class="win-content">
          <div class="skeleton" style={{ height: "60px" }} />
          <div class="skeleton" style={{ height: "130px" }} />
          <div class="skeleton" style={{ height: "90px" }} />
        </div>
      </div>
    </div>
  );
}
