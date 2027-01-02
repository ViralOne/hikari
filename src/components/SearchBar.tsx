import { createEffect, createMemo, createSignal, For, onSettled, Show } from "solid-js";
import { navigate } from "../router";
import { discoverPath, FILTERS, type Filter, isSearching, type SearchQuery } from "../routes";
import { Icon } from "./Icon";

const title = (value: string) => value.charAt(0).toUpperCase() + value.slice(1).toLowerCase();
const same = (values: string[]) => values.map(value => ({ value, label: value }));

const OPTIONS: Record<Filter, Array<{ value: string; label: string }>> = {
  season: same(["Winter", "Spring", "Summer", "Fall"]),
  year: same(Array.from({ length: 30 }, (_unused, index) => String(new Date().getFullYear() + 1 - index))),
  format: [
    { value: "TV", label: "TV" },
    { value: "TV_SHORT", label: "TV short" },
    { value: "MOVIE", label: "Movie" },
    { value: "OVA", label: "OVA" },
    { value: "ONA", label: "ONA" },
    { value: "SPECIAL", label: "Special" }
  ],
  genre: same([
    "Action", "Adventure", "Comedy", "Drama", "Ecchi", "Fantasy", "Horror", "Mahou Shoujo", "Mecha", "Music",
    "Mystery", "Psychological", "Romance", "Sci-Fi", "Slice of Life", "Sports", "Supernatural", "Thriller"
  ])
};

// Long enough that a typed title is one or two lookups rather than one per letter: AniList allows
// only so many a minute, and the whole house shares them.
const TYPING_PAUSE_MS = 350;
const SEARCH_ID = "search";

/** Puts the cursor in the search box, from wherever you are. */
export function focusSearch() {
  const input = document.getElementById(SEARCH_ID) as HTMLInputElement | null;
  window.scrollTo(0, 0);
  input?.focus();
  input?.select();
}

/** The search box and filters. The address holds the search, so this only ever writes to it. */
export function SearchBar(props: { query: SearchQuery }) {
  const [text, setText] = createSignal("");
  const [open, setOpen] = createSignal(false);
  const active = createMemo(() => FILTERS.filter(key => props.query[key]));
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The last text sent to the address, to tell our own change from the back button's. */
  let sent: string | null = null;

  createEffect(
    () => props.query.q,
    value => {
      if (value !== sent) setText(value);
      sent = value;
    }
  );
  onSettled(() => () => clearTimeout(timer));

  const go = (patch: Partial<SearchQuery>, replace = false) => navigate(discoverPath({ ...props.query, ...patch }), { replace });

  const search = (value: string) => {
    clearTimeout(timer);
    const q = value.trim();
    if (q === props.query.q) return;
    sent = q;
    // The first letters make one history entry, and refining them stays in it, so Back leaves the
    // search rather than undoing it letter by letter.
    go({ q }, Boolean(props.query.q && q));
  };

  const onInput = (value: string) => {
    setText(value);
    clearTimeout(timer);
    // One letter matches everything and tells AniList nothing; Enter still sends it.
    if (value.trim().length === 1) return;
    timer = setTimeout(() => search(value), TYPING_PAUSE_MS);
  };

  const clearAll = () => {
    clearTimeout(timer);
    sent = "";
    setText("");
    navigate("/discover");
  };

  const labelFor = (key: Filter) =>
    OPTIONS[key].find(option => option.value === props.query[key])?.label ?? title(props.query[key]);

  return (
    <div class="search-bar">
      <form
        class="search-row"
        role="search"
        onSubmit={event => {
          event.preventDefault();
          search(text());
        }}
      >
        <div class="search-box">
          <Icon name="search" size={18} />
          <input
            id={SEARCH_ID}
            type="search"
            placeholder="Search anime"
            aria-label="Search anime"
            autocomplete="off"
            enterkeyhint="search"
            value={text()}
            onInput={event => onInput(event.currentTarget.value)}
          />
          <Show when={text()} fallback={<kbd title="Press / to search">/</kbd>}>
            <button
              type="button"
              onClick={() => {
                setText("");
                search("");
                document.getElementById(SEARCH_ID)?.focus();
              }}
            >
              Clear
            </button>
          </Show>
        </div>
        <button
          type="button"
          class={["btn search-filters", { active: open() }]}
          onClick={() => setOpen(value => !value)}
          aria-expanded={open() ? "true" : "false"}
          aria-controls="filters"
        >
          <Icon name="filter" size={16} />
          <span>Filters</span>
          <Show when={active().length > 0}><i>{active().length}</i></Show>
        </button>
      </form>

      <div class="filter-panel" id="filters" hidden={!open()}>
        <For each={[...FILTERS]}>
          {key => (
            <label>
              {title(key)}
              <select class="field" value={props.query[key]} onChange={event => go({ [key]: event.currentTarget.value })}>
                <option value="">Any</option>
                <For each={OPTIONS[key]}>{option => <option value={option.value}>{option.label}</option>}</For>
              </select>
            </label>
          )}
        </For>
      </div>

      <Show when={active().length > 0}>
        <div class="filter-tags">
          <For each={active()}>
            {key => (
              <button onClick={() => go({ [key]: "" })} aria-label={`Remove the ${key} filter, ${labelFor(key)}`}>
                {labelFor(key)}
                <Icon name="close" size={12} />
              </button>
            )}
          </For>
          <Show when={active().length > 1 || (active().length > 0 && isSearching({ ...props.query, season: "", year: "", format: "", genre: "" }))}>
            <button class="all" onClick={clearAll}>
              Clear all
            </button>
          </Show>
        </div>
      </Show>
    </div>
  );
}
