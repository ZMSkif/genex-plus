/**
 * Free assets on the Assets canvas: CC0 models, textures and skies from Poly Haven, browsed by kind
 * and the search box's words (the most downloaded first while it is empty). Add brings one into the
 * game with its licence beside it; Give to the agent then leaves a line naming its file in this
 * game's chat composer, for the person to finish and send.
 */
import type { JSX } from "react";
import { useEffect, useState } from "react";
import { type FreeAddOutcome, type FreeAsset, FreeKind } from "../../../shared/free-assets.ts";
import { CARD_IMAGE_H, CARD_W } from "../../assets-layout.ts";
import { composeInChatWhenOpen } from "../../compose-in-chat.ts";
import { useLibrary } from "../../state/hooks.ts";
import { studio } from "../../state/studio.ts";
import { type Notify, notifyProblem } from "../../state/toasts.ts";
import { Icon } from "../../ui/icons.tsx";
import { useMoreBelow } from "../../ui/scroll-fade.ts";
import { ViewSwitcher } from "../../ui/view-switcher.tsx";
import { FREE_ASSETS_WORDS as WORDS } from "../../words.ts";
import { freeAssetPrompt } from "./free-assets-prompts.ts";

/** How long typing rests before the library is asked. */
const SEARCH_DEBOUNCE_MS = 250;
/** How many stand-ins fill the grid while the library answers. */
const SKELETON_TILES = 8;
const STAND_INS = Array.from({ length: SKELETON_TILES }, (_, index) => `stand-in-${index}`);

/** The browser's kind filter: everything, or one kind. */
export const FreeFilter = { All: "all", ...FreeKind } as const;
export type FreeFilter = (typeof FreeFilter)[keyof typeof FreeFilter];
const FILTERS: readonly FreeFilter[] = Object.values(FreeFilter);

/** Where the grid is: on its way, answered, or the library could not be reached. */
const FoundState = { Loading: "loading", Ready: "ready", Failed: "failed" } as const;

/** What the grid shows: on its way, the matches, or why there are none. */
type Found =
  | { state: typeof FoundState.Loading }
  | { state: typeof FoundState.Ready; items: FreeAsset[] }
  | { state: typeof FoundState.Failed };

/** The library's answer for the words and the kind, asked once typing rests. */
function useFreeSearch(query: string, filter: FreeFilter): Found {
  const [found, setFound] = useState<Found>({ state: FoundState.Loading });
  const words = query.trim();
  useEffect(() => {
    let live = true;
    setFound({ state: FoundState.Loading });
    const kind = filter === FreeFilter.All ? undefined : filter;
    const timer = window.setTimeout(() => {
      studio()
        .api.freeAssetSearch(kind ? { query: words, kind } : { query: words })
        .then(
          (items) => live && setFound({ state: FoundState.Ready, items }),
          () => live && setFound({ state: FoundState.Failed }),
        );
    }, SEARCH_DEBOUNCE_MS);
    return () => {
      live = false;
      window.clearTimeout(timer);
    };
  }, [words, filter]);
  return found;
}

/** Leave a line naming the added file in this game's chat, for the person to finish and send. */
export function giveToAgent(project: string, asset: FreeAsset, outcome: FreeAddOutcome): void {
  const main = outcome.files.find((file) => file.endsWith(`/${outcome.mainName}`)) ?? outcome.files[0] ?? "";
  composeInChatWhenOpen({ project, text: freeAssetPrompt(asset.title, main) });
}

/** Bring a free asset into the game, say so with Give to the agent, and read the game's files again. */
export function useFreeAdd(project: string, onNotice: Notify) {
  const title = useLibrary((s) => s.games.find((game) => game.name === project)?.title ?? project);
  return (asset: FreeAsset): Promise<FreeAddOutcome | null> =>
    studio()
      .api.freeAssetAdd({ project, source: asset.source, id: asset.id })
      .then((outcome) => {
        studio().toasts.offer(WORDS.added(asset.title, title), {
          label: WORDS.toAgent,
          run: () => giveToAgent(project, asset, outcome),
        });
        studio().library.refreshAssets(project);
        return outcome;
      })
      .catch((error: unknown) => {
        notifyProblem(onNotice)(error);
        return null;
      });
}

/** The tile's button: To chat once added, Adding… on the way, else Add. */
function tileLabel(added: boolean, busy: boolean): string {
  if (added) return WORDS.toAgent;
  return busy ? WORDS.adding : WORDS.add;
}

/** A free asset: its picture, its name and licence on hover, Add, then Give to the agent. */
export function FreeTile({
  project,
  asset,
  add,
}: {
  project: string;
  asset: FreeAsset;
  add: (asset: FreeAsset) => Promise<FreeAddOutcome | null>;
}): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState<FreeAddOutcome | null>(null);
  const press = (): void => {
    if (added) {
      giveToAgent(project, asset, added);
      return;
    }
    setBusy(true);
    void add(asset)
      .then(setAdded)
      .finally(() => setBusy(false));
  };
  return (
    <div
      data-free-tile={asset.id}
      title={WORDS.tileTitle(asset.title, asset.authors.join(", "))}
      className="asset-tile asset-search-tile"
      style={{ width: CARD_W, height: CARD_IMAGE_H }}
    >
      <img src={asset.thumbnail} alt="" draggable={false} loading="lazy" className="h-full w-full object-cover" />
      <span className="asset-free-name asset-glass">{asset.title}</span>
      <button
        type="button"
        data-free-add={asset.id}
        data-free-added={added ? "" : undefined}
        aria-label={added ? WORDS.toAgentLabel(asset.title) : WORDS.addLabel(asset.title)}
        disabled={busy}
        className="asset-add asset-glass"
        onClick={press}
      >
        <Icon name={added ? "chat" : "plus"} size={12} strokeWidth={2} />
        {tileLabel(added !== null, busy)}
      </button>
    </div>
  );
}

/** The kind filter over the free assets' grid. */
export function FreeKinds({ filter, onFilter }: { filter: FreeFilter; onFilter: (filter: FreeFilter) => void }) {
  return (
    <ViewSwitcher
      sans
      label={WORDS.kindsLabel}
      items={FILTERS.map((key) => ({ key, label: WORDS.kinds[key] }))}
      active={filter}
      onSelect={onFilter}
      dataAttribute="data-free-kind"
      className="no-drag"
    />
  );
}

/** The grid over the dot grid: the library's credit and the kinds, then its matches, stand-ins or why there are none. */
export function FreeAssetsBrowser({
  project,
  query,
  filter,
  onFilter,
  onNotice,
}: {
  project: string;
  query: string;
  filter: FreeFilter;
  onFilter: (filter: FreeFilter) => void;
  onNotice: Notify;
}): JSX.Element {
  const more = useMoreBelow<HTMLDivElement>();
  const found = useFreeSearch(query, filter);
  const add = useFreeAdd(project, onNotice);
  return (
    <div ref={more} data-free-assets data-free-state={found.state} className="asset-search-results scroll-fade">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="asset-search-head">
          <span>{WORDS.heading}</span>
          <span className="asset-search-count">{WORDS.credit}</span>
        </div>
        <FreeKinds filter={filter} onFilter={onFilter} />
      </div>
      {found.state === FoundState.Failed ? <p className="text-small text-ink-3">{WORDS.failed}</p> : null}
      {found.state === FoundState.Ready && found.items.length === 0 ? (
        <p className="text-small text-ink-3">{WORDS.noMatches}</p>
      ) : null}
      <div className="asset-search-tiles">
        {found.state === FoundState.Loading
          ? STAND_INS.map((key) => (
              <span key={key} aria-hidden className="asset-skeleton" style={{ width: CARD_W, height: CARD_IMAGE_H }} />
            ))
          : null}
        {found.state === FoundState.Ready
          ? found.items.map((asset) => <FreeTile key={asset.id} project={project} asset={asset} add={add} />)
          : null}
      </div>
    </div>
  );
}
