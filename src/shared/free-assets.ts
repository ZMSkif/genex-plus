/**
 * Free assets: CC0 models, textures and HDRIs from public libraries, browsed in the Assets tab and
 * brought into a game with their licence beside them. Main asks the libraries (core/free-assets.ts);
 * the renderer only names a source and an id.
 */

/** The libraries Genex asks, by their id on the wire. */
export const FreeSource = {
  PolyHaven: "polyhaven",
} as const;
export type FreeSource = (typeof FreeSource)[keyof typeof FreeSource];

/** Where Add puts free assets in a game: `assets/free/<library>/<id>/`. */
export const FREE_ASSETS_FOLDER = ["assets", "free"] as const;
/** The Assets tab's source for the files there, one asset to a folder. */
export const FREE_ASSET_SOURCE = "free";

/** What a free asset is, as the browser's filter names it. */
export const FreeKind = {
  Model: "model",
  Texture: "texture",
  Hdri: "hdri",
} as const;
export type FreeKind = (typeof FreeKind)[keyof typeof FreeKind];

/** One free asset as a search lists it. */
export interface FreeAsset {
  source: FreeSource;
  id: string;
  title: string;
  kind: FreeKind;
  /** A picture of it, on the library's own image host. */
  thumbnail: string;
  /** The library's own page for it. */
  page: string;
  authors: string[];
  /** Always "CC0" for the libraries Genex asks today. */
  license: string;
}

/** A search: words (empty lists the most downloaded) and an optional kind. */
export interface FreeSearch {
  query: string;
  kind?: FreeKind;
}

/** Which free asset to bring into which game. */
export interface FreeAddRequest {
  project: string;
  source: FreeSource;
  id: string;
}

/** What Add put in the game: its files (game-relative, posix), the one to open first, absolute. */
export interface FreeAddOutcome {
  files: string[];
  /** The main file (the model, the colour map, the HDRI) as an absolute path, for the chat. */
  main: string;
  mainName: string;
}

/** The most a search answers. */
export const FREE_SEARCH_MAX = 60;
/** The longest search words main takes. */
export const FREE_QUERY_MAX = 120;

// Poly Haven names some models in mixed case (Camera_01).
const FREE_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;

/** Whether `value` is an id a free library could have. */
export const isFreeId = (value: unknown): value is string => typeof value === "string" && FREE_ID.test(value);

/** Whether `value` names a library Genex asks. */
export const isFreeSource = (value: unknown): value is FreeSource =>
  Object.values(FreeSource).includes(value as FreeSource);

/** Whether `value` names a kind of free asset. */
export const isFreeKind = (value: unknown): value is FreeKind => Object.values(FreeKind).includes(value as FreeKind);
