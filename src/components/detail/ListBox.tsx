import { flush, For, Show } from "solid-js";
import { ANILIST_STATUSES, type AnimeDetail } from "../../api";
import { watchedPayload } from "../../list";
import type { DetailActions } from "./actions";

/** Your AniList entry: where it stands, and how far you are. */
export function ListBox(props: { anime: AnimeDetail; actions: DetailActions }) {
  const actions = () => props.actions;
  /** The furthest episode Jellyfin has watched, which is what AniList progress is compared against. */
  const watched = () => props.anime.watch?.episodes?.progress ?? 0;

  const setStatus = async (select: HTMLSelectElement) => {
    const entry = props.anime.list;
    const status = select.value;
    // Completing a title that is not on the list yet also says how many episodes that was.
    await actions().saveList(
      props.anime.id,
      !entry && status === "COMPLETED" ? watchedPayload(props.anime) : { status }
    );
    flush();
    // A refused change must not leave the box showing a status AniList does not have.
    if (actions().outcome()?.ok === false) select.value = props.anime.list?.status ?? "";
  };

  return (
    <Show when={props.anime.list || actions().listConfigured()}>
      <section class="win-list">
        <div class="win-head">
          <h3>Your list</h3>
          <span>AniList</span>
        </div>

        <Show
          when={actions().writable()}
          fallback={
            <p class="win-note">
              {props.anime.list
                ? `${props.anime.list.statusLabel}, episode ${props.anime.list.progress}${props.anime.list.total ? ` of ${props.anime.list.total}` : ""}.`
                : "Not on your list."}{" "}
              To change it here, allow writing in <a href="/settings/anilist/account">AniList settings</a>.
            </p>
          }
        >
          <select
            class="field win-status"
            aria-label="List status"
            disabled={actions().busy()}
            value={props.anime.list?.status ?? ""}
            onChange={event => setStatus(event.currentTarget)}
          >
            <Show when={!props.anime.list}>
              <option value="" disabled>
                Not on your list
              </option>
            </Show>
            <For each={ANILIST_STATUSES}>{option => <option value={option.value}>{option.label}</option>}</For>
          </select>

          <Show when={props.anime.list}>
            {entry => (
              <>
                <div class="win-stepper">
                  <button
                    class="btn"
                    aria-label="One episode back"
                    disabled={actions().busy() || actions().draftProgress(entry().progress) <= 0}
                    onClick={() => actions().setDraft(actions().draftProgress(entry().progress) - 1, entry().total)}
                  >
                    −
                  </button>
                  <input
                    class="field stepper-input"
                    type="number"
                    inputmode="numeric"
                    min="0"
                    max={entry().total ?? undefined}
                    aria-label="Episodes watched"
                    value={actions().draftProgress(entry().progress)}
                    onInput={event => {
                      // An empty field parses as 0, which would silently offer to wipe real progress on
                      // the account. Pasted text parses as NaN, which survives the clamp and makes Save
                      // look enabled while sending a progress value JSON turns into null.
                      const parsed = Number(event.currentTarget.value);
                      if (event.currentTarget.value === "" || !Number.isFinite(parsed)) return;
                      actions().setDraft(parsed, entry().total);
                    }}
                  />
                  <span>of {entry().total ?? "?"}</span>
                  <button
                    class="btn"
                    aria-label="One episode forward"
                    disabled={
                      actions().busy() ||
                      (entry().total != null && actions().draftProgress(entry().progress) >= entry().total!)
                    }
                    onClick={() => actions().setDraft(actions().draftProgress(entry().progress) + 1, entry().total)}
                  >
                    +
                  </button>
                </div>
                <Show when={actions().draftProgress(entry().progress) !== entry().progress}>
                  <button
                    class="btn primary"
                    disabled={actions().busy()}
                    onClick={() => actions().saveList(props.anime.id, { progress: actions().draftProgress(entry().progress) })}
                  >
                    Save episode {actions().draftProgress(entry().progress)}
                  </button>
                </Show>
                {/* Only ever offered as a way forward. Jellyfin reporting 0 because a Shokofin rebuild
                    orphaned its watch flags must not turn into a one-tap button that wipes real
                    progress on the account. */}
                <Show when={watched() > entry().progress}>
                  <button
                    class="btn"
                    disabled={actions().busy()}
                    title={`Jellyfin has episode ${watched()} watched and AniList has ${entry().progress}`}
                    onClick={() => actions().saveList(props.anime.id, { progress: watched() })}
                  >
                    Use {watched()} from Jellyfin
                  </button>
                </Show>
              </>
            )}
          </Show>
        </Show>
      </section>
    </Show>
  );
}
