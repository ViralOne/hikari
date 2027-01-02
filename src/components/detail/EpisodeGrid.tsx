import { createMemo, createSignal, For, Show } from "solid-js";
import { animePath } from "../../routes";
import { Icon } from "../Icon";
import { TILE_LABEL, tilePage, TILES_PER_PAGE, type Tile, type TileState } from "./episodes";

const GLYPH: Record<TileState, string | null> = {
  seen: "check",
  ready: "play",
  unlinked: "unlink",
  missing: "alert",
  unaired: "clock",
  none: "download",
  unknown: null
};

/** Every episode of the season. Picking one changes the main button and the address. */
export function EpisodeGrid(props: { animeId: number; tiles: Tile[]; picked: number | null }) {
  // Picked by hand here; otherwise the stretch that holds the picked episode.
  const [turned, setTurned] = createSignal<{ id: number; page: number } | null>(null);
  const page = createMemo(() => {
    const byHand = turned();
    return byHand?.id === props.animeId ? byHand.page : tilePage(props.picked ?? 1);
  });
  const pages = createMemo(() => Math.ceil(props.tiles.length / TILES_PER_PAGE));
  const shown = createMemo(() => props.tiles.slice(page() * TILES_PER_PAGE, (page() + 1) * TILES_PER_PAGE));
  const states = createMemo(() => [...new Set(shown().map(tile => tile.state))]);

  return (
    <section class="win-section">
      <div class="win-head">
        <h3>Episodes</h3>
        <Show
          when={pages() > 1}
          fallback={<Show when={props.tiles.some(tile => tile.itemId)}><span>Pick one to play</span></Show>}
        >
          <select
            class="field"
            aria-label="Episodes shown"
            value={String(page())}
            onChange={event => setTurned({ id: props.animeId, page: Number(event.currentTarget.value) })}
          >
            <For each={Array.from({ length: pages() }, (_unused, index) => index)}>
              {index => (
                <option value={String(index)}>
                  {index * TILES_PER_PAGE + 1} to {Math.min((index + 1) * TILES_PER_PAGE, props.tiles.length)}
                </option>
              )}
            </For>
          </select>
        </Show>
      </div>

      <Show when={props.tiles.length > 0} fallback={<p class="win-note">No episodes announced yet.</p>}>
        <div class="tiles">
          <For each={shown()} keyed={tile => tile.number}>
            {tile => (
              <a
                class={["tile", tile().state, { picked: props.picked === tile().number }]}
                href={animePath(props.animeId, tile().number)}
                data-replace
                aria-current={props.picked === tile().number ? "true" : undefined}
                aria-label={`Episode ${tile().number}, ${TILE_LABEL[tile().state]}`}
                title={tile().name ?? undefined}
              >
                {tile().number}
                <Show when={GLYPH[tile().state]}>{glyph => <Icon name={glyph()} size={13} />}</Show>
              </a>
            )}
          </For>
        </div>
        <div class="tile-key" aria-hidden="true">
          <For each={states()}>
            {state => (
              <span>
                <i class={["tile", state]}>
                  <Show when={GLYPH[state]}>{glyph => <Icon name={glyph()} size={10} />}</Show>
                </i>
                {TILE_LABEL[state]}
              </span>
            )}
          </For>
        </div>
      </Show>
    </section>
  );
}
