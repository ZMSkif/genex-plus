/**
 * A new version of the app, downloaded by main and waiting for a restart: read at each bootstrap
 * (it may have arrived before this window) and announced by `UiEvent.UpdateReady` after. The
 * sidebar offers Relaunch to update while it waits; it also installs at the next quit. After it,
 * the version this launch runs, while the person has not been told of it (`../updated-version.ts`).
 */
import { createStore, type StoreApi } from "zustand/vanilla";
import type { ReadyUpdate } from "../../shared/app-update.ts";

export interface UpdateState {
  /** The downloaded update, or null while there is none. */
  ready: ReadyUpdate | null;
  /** The running version the sidebar says it was updated to, or null once answered. */
  updatedTo: string | null;
}

export const initialUpdate = (): UpdateState => ({ ready: null, updatedTo: null });

/** Main downloaded `update`, or (null) holds none. */
export function updateDownloaded(state: UpdateState, update: ReadyUpdate | null): UpdateState {
  return { ...state, ready: update };
}

/** This launch runs `version`, which the person has not been told of; null once they have. */
export const updatedVersion = (state: UpdateState, version: string | null): UpdateState => ({
  ...state,
  updatedTo: version,
});

export type UpdateStore = StoreApi<UpdateState>;

export function createUpdateStore(): UpdateStore {
  return createStore<UpdateState>()(() => initialUpdate());
}
