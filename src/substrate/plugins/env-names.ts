/** Which environment variables a plugin may give the programs it runs. */
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
/** Variables the sandbox and cmd.exe own, compared without case. */
const RESERVED_ENV = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "TMP",
  "TEMP",
  "TMPDIR",
  "SYSTEMROOT",
  "COMSPEC",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
]);
const RESERVED_ENV_PREFIXES = ["GENEX_", "MSYS", "SRT_"];

const isReservedEnv = (name: string) =>
  RESERVED_ENV.has(name.toUpperCase()) || RESERVED_ENV_PREFIXES.some((prefix) => name.toUpperCase().startsWith(prefix));

/** A plain variable name that neither the sandbox nor the shell owns. */
export const isEnvName = (name: unknown): name is string =>
  typeof name === "string" && ENV_NAME.test(name) && !isReservedEnv(name);

/**
 * What a native job starts with or a program is steered by, beside the reserved names: the person's
 * identity and locale, and the prefixes that load code or settings into a runtime or the linker.
 */
const HOST_SET = new Set([
  "USER",
  "USERNAME",
  "LOGNAME",
  "SHELL",
  "HOMEDRIVE",
  "HOMEPATH",
  "WINDIR",
  "LANG",
  "CURL_HOME",
]);
const STEERING_PREFIXES = ["NODE_", "PYTHON", "LD_", "DYLD_", "GIT_", "LC_", "CFFIXED_", "BASH_", "ENV"];

/** A variable a native job may have pointed at a folder of its own (`scratchEnv`): the program's own and nobody else's. */
export function isScratchVariable(name: unknown): name is string {
  if (!isEnvName(name)) return false;
  const upper = name.toUpperCase();
  return !HOST_SET.has(upper) && !STEERING_PREFIXES.some((prefix) => upper.startsWith(prefix));
}
