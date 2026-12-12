# Genex control

Settings → Harness → **Let tools on this computer control Genex** (off by default) opens a local
channel through which the person's own tools, such as Claude Code in a terminal, read the chats
and builds and write in a chat as the person would.

- **Where it listens.** Where the developer control does
  ([`dev/control-endpoint.ts`](../src/main/dev/control-endpoint.ts)): a named pipe with a fresh
  random name on Windows, which a web page cannot reach, and an owner-only socket elsewhere.
- **The key.** Each launch writes `genex-control.json` (the pipe, a fresh 32-byte key, the pid) in
  the app's data folder; a request without that key, or not in the request's shape, changes
  nothing. Turning the setting off closes the channel and removes the file.
- **What it does** ([`shared/genex-control.ts`](../src/shared/genex-control.ts)): `status` lists the
  chats; `read` returns a chat's latest lines (the person's messages and the lead's words); `send`
  writes in a chat through the same path as the composer (`sendUserMessage`); `stop` is the chat's
  Stop; `workers` names the newest build's workers and the call each is making.
- **The client.** `node scripts/genex-control.ts status | read <chat> [lines] | send <chat> <words> |
  stop <chat> | workers <chat>`, with `--data <folder>` for another data folder (a `studio:dev`
  profile's `core`).
