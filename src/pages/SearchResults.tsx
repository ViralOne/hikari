import { createMemo, For, Loading, Repeat, Show } from "solid-js";
import { getSearch } from "../api";
import { Card, CardSkeleton } from "../components/Card";
import { discoverPath, FILTERS, type SearchQuery } from "../routes";

export function SearchResults(props: { query: SearchQuery; token: number }) {
  const key = createMemo(() => discoverPath(props.query));
  // AniList spells seasons in capitals; the address does not have to.
  const fetchResults = (query: SearchQuery, token: number) =>
    getSearch({ ...query, season: query.season.toUpperCase(), token: String(token) });
  const results = createMemo(() => fetchResults(props.query, props.token));
  const filtered = () => FILTERS.some(name => props.query[name]);

  return (
    <section class="section" aria-live="polite">
      <Loading
        on={key()}
        fallback={
          <div class="grid">
            <Repeat count={12}>{() => <CardSkeleton />}</Repeat>
          </div>
        }
      >
        <Show
          when={results().media.length > 0}
          fallback={
            <div class="no-results">
              <h2 class="section-title">Nothing found</h2>
              <p>
                {props.query.q ? `No anime matches “${props.query.q}”` : "No anime matches"}
                {filtered()
                  ? " with these filters. Try removing one."
                  : ". Check the spelling, or try the Japanese title."}
              </p>
              <a class="btn" href="/discover">
                Clear search
              </a>
            </div>
          }
        >
          <div class="section-head">
            <h2 class="section-title">
              {results().media.length} {results().media.length === 1 ? "result" : "results"}
            </h2>
            <span class="section-note">{results().media.filter(item => item.library || item.movie).length} in your library</span>
          </div>
          <div class="grid">
            <For each={results().media}>{item => <Card anime={item} />}</For>
          </div>
        </Show>
      </Loading>
    </section>
  );
}
