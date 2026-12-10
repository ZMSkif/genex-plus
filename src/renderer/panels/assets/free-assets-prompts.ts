/**
 * What Give to the agent leaves in a game's chat composer for a free asset just added. A model
 * prompt, written in English and never translated: the agent reads it, and the person sees it as
 * their own words to finish and send.
 */

/** Give to the agent: the added free asset's main file, its licence beside it. */
export const freeAssetPrompt = (title: string, file: string): string =>
  `Use the free asset "${title}" in the game: \`${file}\` (Poly Haven, CC0; its LICENSE.txt is beside it). `;
