/**
 * The add-ons part of the plugin's page: what each add-on's two states are (ready for Genex's agents, and
 * in the person's own Blender), and the person's presses that change them. Nothing here is an agent's
 * tool. A press starts one piece of work and answers at once; the page asks how it goes.
 */
import { AddonProblem, type ProblemFacts, problem, problemOf } from "./addon-problem.ts";
import { type Fetch, type Listing, readListing } from "./addon-site.ts";
import { type AddonCopy, checkedCopy, dropCopy, keepCopy, readCopies } from "./addon-copies.ts";
import { ADDONS, addonRuns, installedAddons, MIB, officialAddons, RECOMMENDED, TAKES_KEYS } from "./addons.ts";
import {
  installInBlender,
  type OwnBlender,
  type OwnBlenderDeps,
  ownBlender,
  removeFromBlender,
  requireClosed,
  switchedOn,
} from "./own-blender.ts";
import { forgetInstalled, readInstalledByGenex, rememberInstalled } from "./own-blender-record.ts";
import { say } from "./words.ts";

/** The page's add-on actions, as plugin.json declares them. */
export const AddonAction = {
  State: "addons",
  Check: "addons-check",
  Stop: "addons-stop",
  Add: "addons-add",
  Drop: "addons-drop",
  Install: "blender-install",
  Remove: "blender-remove",
} as const;
export type AddonAction = (typeof AddonAction)[keyof typeof AddonAction];

/** How many add-ons a confirmation names one by one. */
const NAMED_IN_REVIEW = 30;

/** What went wrong with one add-on, or with all of them when no add-on is named. */
interface Failure {
  id?: string;
  code: AddonProblem;
  facts: ProblemFacts;
}

/** One press at work, or the last one's end. */
interface Work {
  action: AddonAction;
  ids: readonly string[];
  done: string[];
  failures: Failure[];
  active: boolean;
}

/** What the plugin knows when a press comes in: its storage, and the Blender it found. */
export interface DeskContext {
  storage: string;
  blender: { path?: string; version?: string } | null;
}

/** What the desk needs of this computer. */
export interface DeskDeps extends OwnBlenderDeps {
  fetch: Fetch;
  /** This computer, as `win32-x64`. */
  system: string;
  /** Wait for the plugin's other Blender work, then do this. */
  inTurn<T>(signal: AbortSignal, work: () => Promise<T>): Promise<T>;
}

/** The catalogue ids a press names, each once. */
function chosen(value: unknown): string[] {
  const ids = Array.isArray(value) ? value : [];
  const isKnown = (id: unknown): id is string => typeof id === "string" && Object.hasOwn(ADDONS, id);
  if (!ids.length || !ids.every(isKnown) || new Set(ids).size !== ids.length) throw problem(AddonProblem.Choice);
  return ids;
}

/** The ones among its `ids` the press asks to switch on at once; none when it says nothing. */
function chosenOn({ ids: all, on: some }: Record<string, unknown>): string[] {
  if (some === undefined || (Array.isArray(some) && !some.length)) return [];
  const [ids, on] = [chosen(all), chosen(some)];
  if (!on.every((id) => ids.includes(id))) throw problem(AddonProblem.Choice);
  return on;
}

/** The person's own Blender; without one there is nothing to install into. */
async function needOwnBlender(context: DeskContext, deps: OwnBlenderDeps): Promise<OwnBlender> {
  const own = await ownBlender(context.blender, deps);
  if (!own) throw problem(AddonProblem.NoOwnBlender);
  return own;
}

/** What the official site offers for the Blender the plugin found. */
const listingFor = (context: DeskContext, deps: DeskDeps, signal: AbortSignal) =>
  readListing(deps.fetch, context.blender?.version ?? "", deps.system, signal);

/** Download the add-on into Genex's storage unless the copy there is already the site's. */
async function addCopy(context: DeskContext, deps: DeskDeps, listing: Listing, id: string, signal: AbortSignal) {
  const release = listing[id];
  if (!release) throw problem(AddonProblem.NotOffered, { blender: context.blender?.version ?? "" });
  if ("blocked" in release) throw problem(AddonProblem.Blocked, { reason: release.blocked });
  const kept = (await readCopies(context.storage))[id];
  if (kept?.sha256 !== release.sha256) await keepCopy(context.storage, id, release, deps.fetch, signal);
}

/** Every catalogue add-on with its two states: Genex's copy, and what is in the person's own Blender. */
async function addonStates(context: DeskContext, deps: OwnBlenderDeps) {
  const own = await ownBlender(context.blender, deps);
  const copies = await readCopies(context.storage);
  const installed = own ? await installedAddons(officialAddons(own.folder)) : {};
  const on = own && (await switchedOn(own.folder, Object.keys(installed)));
  const ours = own ? await readInstalledByGenex(context.storage, own.folder) : {};
  const isOn = (id: string) => (on ? { on: on.has(id) } : {});
  const addons = Object.entries(ADDONS).map(([id, addon]) => ({
    id,
    ...addon,
    ...addonRuns(id),
    recommended: RECOMMENDED.includes(id),
    ...(Object.hasOwn(TAKES_KEYS, id) ? { takesKeys: TAKES_KEYS[id] } : {}),
    ...(copies[id] ? { copy: copies[id].version } : {}),
    ...(installed[id] ? { mine: { version: installed[id], ...isOn(id), byGenex: id in ours } } : {}),
  }));
  return { blender: own ? { version: own.version, folder: own.folder } : null, addons };
}

/** The desk: one per running backend. */
export function addonDesk(deps: DeskDeps) {
  let work: Work | null = null;
  let stopper = new AbortController();

  /** Do `step` for each add-on in turn; one that fails is noted and the next goes on. */
  async function each(current: Work, step: (id: string) => Promise<void>) {
    for (const id of current.ids) {
      if (stopper.signal.aborted) throw problem(AddonProblem.Stopped);
      await step(id).then(
        () => current.done.push(id),
        (error: unknown) => {
          const failure = problemOf(error);
          // Lost packages or a Blender that was opened: going on could only make it worse.
          if (ENDS_THE_WORK.has(failure.code)) throw error;
          current.failures.push({ id, ...failure });
        },
      );
    }
  }

  /** Start the work and answer; it ends by itself. */
  function start(action: AddonAction, ids: string[], body: (current: Work) => Promise<void>) {
    if (work?.active) throw problem(AddonProblem.Busy);
    stopper = new AbortController();
    const current: Work = { action, ids, done: [], failures: [], active: true };
    work = current;
    deps
      .inTurn(stopper.signal, () => body(current))
      .catch((error: unknown) => {
        const failure = stopper.signal.aborted ? problemOf(problem(AddonProblem.Stopped)) : problemOf(error);
        current.failures.push(failure);
      })
      .finally(() => {
        current.active = false;
      });
  }

  function add(context: DeskContext, ids: string[]) {
    if (!context.blender?.version) throw problem(AddonProblem.NoBlender);
    start(AddonAction.Add, ids, async (current) => {
      const offered = await listingFor(context, deps, stopper.signal);
      await each(current, (id) => addCopy(context, deps, offered, id, stopper.signal));
    });
  }

  function drop(context: DeskContext, ids: string[]) {
    start(AddonAction.Drop, ids, (current) => each(current, (id) => dropCopy(context.storage, id)));
  }

  async function install(context: DeskContext, ids: string[], on: readonly string[]) {
    const own = await needOwnBlender(context, deps);
    await requireClosed(deps);
    start(AddonAction.Install, ids, async (current) => {
      const offered = await listingFor(context, deps, stopper.signal);
      await each(current, async (id) => {
        await addCopy(context, deps, offered, id, stopper.signal);
        const copy = (await readCopies(context.storage))[id] as AddonCopy;
        const archive = await checkedCopy(context.storage, id, copy);
        const addon = { id, version: copy.version, archive, on: on.includes(id) };
        const { isOn, log } = await installInBlender(own, context.storage, deps, addon);
        await rememberInstalled(context.storage, own.folder, id, copy.version);
        if (addon.on && isOn === false) throw problem(AddonProblem.NotSwitchedOn, { log });
      });
    });
  }

  async function remove(context: DeskContext, ids: string[]) {
    const own = await needOwnBlender(context, deps);
    const ours = await readInstalledByGenex(context.storage, own.folder);
    const others = ids.filter((id) => !Object.hasOwn(ours, id));
    if (others.length) throw problem(AddonProblem.NotOurs, { names: others.join(", ") });
    await requireClosed(deps);
    start(AddonAction.Remove, ids, (current) =>
      each(current, async (id) => {
        await removeFromBlender(own, context.storage, deps, id);
        await forgetInstalled(context.storage, own.folder, id);
      }),
    );
  }

  const presses: Record<AddonAction, (args: Record<string, unknown>, context: DeskContext) => Promise<void>> = {
    [AddonAction.State]: async () => undefined,
    // Asked before the confirmation, so the person is not asked about work that can't start.
    [AddonAction.Check]: async (_args, context) => {
      await needOwnBlender(context, deps);
      await requireClosed(deps);
    },
    [AddonAction.Stop]: async () => stopper.abort(),
    [AddonAction.Add]: async ({ ids }, context) => add(context, chosen(ids)),
    [AddonAction.Drop]: async ({ ids }, context) => drop(context, chosen(ids)),
    [AddonAction.Install]: async (args, context) => install(context, chosen(args.ids), chosenOn(args)),
    [AddonAction.Remove]: async ({ ids }, context) => remove(context, chosen(ids)),
  };

  return {
    /** The question in front of a press that downloads or changes the person's Blender, with what it does. */
    async review(action: string, args: Record<string, unknown>, context: DeskContext) {
      const ids = chosen(args.ids);
      const own = action === AddonAction.Add ? null : await needOwnBlender(context, deps);
      const on = action === AddonAction.Install ? chosenOn(args) : [];
      return reviewWords(action, ids, on, own);
    },

    /** Whether the plugin declares this add-on action. */
    has: (action: string): action is AddonAction => Object.values(AddonAction).some((known) => known === action),

    /** Do what the press asks; a refusal comes back as its code, which the page says in the person's language. */
    async act(action: AddonAction, args: Record<string, unknown>, context: DeskContext) {
      const refusal = await presses[action](args, context).then(
        () => null,
        (error: unknown) => problemOf(error),
      );
      // Taken before the states are read: work that ends meanwhile is told as ended only with its new states.
      const progress = structuredClone(work);
      return { ...(await addonStates(context, deps)), work: progress, refusal };
    },
  };
}

/** The problems after which no further add-on is tried. */
const ENDS_THE_WORK: ReadonlySet<AddonProblem> = new Set([
  AddonProblem.Stopped,
  AddonProblem.BlenderRunning,
  AddonProblem.CannotTell,
  AddonProblem.PackagesLost,
  AddonProblem.SwitchedOff,
]);

const megabytes = (bytes: number) => Math.max(0.1, Math.round((bytes / MIB) * 10) / 10);

/** The add-ons by name and size and whether they are switched on, the many past the first ones as a count. */
function namedAddons(ids: readonly string[], on: readonly string[] = []): string {
  const lines = ids.slice(0, NAMED_IN_REVIEW).map((id) => {
    const facts = { name: ADDONS[id]?.name ?? id, size: megabytes(ADDONS[id]?.bytes ?? 0) };
    return on.includes(id) ? say("{name}: {size} MB, switched on at once", facts) : say("{name}: {size} MB", facts);
  });
  const more = ids.length - lines.length;
  return [...lines, ...(more > 0 ? [say("and {more} more", { more })] : [])].join("\n");
}

/** A confirmation's question and the plain facts under it. */
function reviewWords(action: string, ids: readonly string[], on: readonly string[], own: OwnBlender | null) {
  const count = ids.length;
  const size = megabytes(ids.reduce((sum, id) => sum + (ADDONS[id]?.bytes ?? 0), 0));
  const version = own?.version ?? "";
  if (action === AddonAction.Add)
    return {
      message: say("Download {count, plural, one {# add-on} other {# add-ons}}, about {size} MB, for Genex's agents?", {
        count,
        size,
      }),
      detail: `${say("They come from extensions.blender.org, are checked against its SHA-256 and stay in Genex's own storage. Agents' Blender jobs get copies. Your Blender is not changed.")}\n\n${namedAddons(ids)}`,
    };
  if (action === AddonAction.Remove)
    return {
      message: say("Remove {count, plural, one {# add-on} other {# add-ons}} from your own Blender {version}?", {
        count,
        version,
      }),
      detail: `${say("This changes your own Blender: Genex runs Blender's own remove command as you, outside its sandbox. Blender must be closed. Settings an add-on kept in its own folder are deleted with it.")}\n\n${namedAddons(ids)}`,
    };
  return {
    message: say(
      "Install {count, plural, one {# add-on} other {# add-ons}}, about {size} MB, in your own Blender {version}?",
      { count, size, version },
    ),
    detail: `${say("This changes your own Blender: Genex downloads them from extensions.blender.org, checks them, and runs Blender's own install command as you, outside its sandbox. Save your work and close Blender first. An add-on that is switched on runs its own code in your Blender, and Blender saves that in its settings.")}\n\n${namedAddons(ids, on)}`,
  };
}
