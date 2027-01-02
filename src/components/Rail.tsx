import { For, Repeat, Show } from "solid-js";
import type { Anime } from "../api";
import { Card, CardSkeleton } from "./Card";

export function Rail(props: {
  title: string;
  note?: string;
  /** Where "See all" goes, for a row that is a slice of a search. */
  more?: string;
  media: Anime[];
  onHide?: (anime: Anime) => void;
}) {
  return (
    <section class="section">
      <div class="section-head">
        <h2 class="section-title">{props.title}</h2>
        <Show when={props.note}>{note => <span class="section-note">{note()}</span>}</Show>
        <Show when={props.more}>{more => <a class="section-more" href={more()}>See all</a>}</Show>
      </div>
      <div class="rail">
        <For each={props.media}>{item => <Card anime={item} onHide={props.onHide} />}</For>
      </div>
    </section>
  );
}

export function RailSkeleton(props: { count?: number }) {
  return (
    <section class="section">
      <div class="section-head">
        <div class="skeleton" style={{ height: "17px", width: "180px" }} />
      </div>
      <div class="rail">
        <Repeat count={props.count ?? 8}>{() => <CardSkeleton />}</Repeat>
      </div>
    </section>
  );
}
