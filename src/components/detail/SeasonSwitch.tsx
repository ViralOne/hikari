import { For, Show } from "solid-js";
import type { FranchiseEntry } from "../../api";
import { seasonLabel, statusLabel } from "../../format";
import { cover as coverSet } from "../../img";
import { animePath } from "../../routes";

/** The seasons before and after this one, each a click away. Only drawn when there is a chain. */
export function SeasonSwitch(props: { chain: FranchiseEntry[] }) {
  const note = (entry: FranchiseEntry) => {
    // A match on the whole series would show one season's count under another.
    const watch = entry.watch?.season ? entry.watch : null;
    if (watch?.finished || entry.list?.status === "COMPLETED") return "Watched";
    if (watch?.started) return `${watch.played} of ${watch.total ?? watch.onDisk} watched`;
    return entry.seasonYear ? seasonLabel(entry.season, entry.seasonYear) : statusLabel(entry.status);
  };

  return (
    <nav class="seasons" aria-label="Seasons">
      <For each={props.chain}>
        {entry => (
          <a href={animePath(entry.id)} aria-current={entry.current ? "true" : undefined} title={entry.title.display} data-replace={entry.current ? "" : undefined}>
            <Show when={entry.cover}>
              {cover => {
                const image = coverSet(cover(), "36px");
                return <img src={image.src} srcset={image.srcset} sizes={image.sizes} alt="" loading="lazy" decoding="async" />;
              }}
            </Show>
            <span>
              <b>{entry.title.display}</b>
              {note(entry)}
            </span>
          </a>
        )}
      </For>
    </nav>
  );
}
