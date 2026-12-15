# Testing this Godot game

Three calls test this game the same way every time. `godot__play-scenario` plays scenarios you write and checks what happened; `godot__compare-stills` compares pictures with ones you kept; `godot__test-report` runs these with Godot's check and the game's own GUT or gdUnit4 tests, and lists what is wrong from P0 to P3. Everything is kept in `playtests/` in the Godot project, next to project.godot. Godot does not import that folder.

Use the smallest thing that answers the question. One look at one moment: `godot__screenshot`. A value as the scene plays: `godot__run-scene` with watch. Pure logic (a price formula, a damage table): a GUT or gdUnit4 test, when the project has one. Something a player does and the game must answer: a scenario.

## Write scenarios from the rules

1. List the game's rules in plain sentences from its design notes and code: "a coin gives 5", "the shop refuses when gold is short", "gold is still there after closing the game", "level 2 opens after level 1".
2. One scenario for one rule, named after it. Play the shortest way to it: start its scene directly with `scene` when the way there is not the rule.
3. Check the outcome the player gets (gold, health, the open scene, a label's text), not how the code does it. Remember the value first, then check the change, so a tuned number does not break the test.
4. Write the refusal too: the purchase that must fail, the door that stays shut, the button that is disabled.
5. Wait with `until`, not a long `wait`: it ends as soon as the condition holds, and its failure names the value found.
6. Break the rule once on purpose (change the number in the script), see the scenario fail for that reason, and put it back. A scenario that never failed proves little.
7. When one fails, read the failure before touching the scenario. Change the scenario only when the rule changed, and say so.

Aim to cover each of these the game has, and name it in `covers`: mechanics, menus, saves, economy, progression, states (pause, win, lose, title), interface. The report says which none covers.

## A scenario: `playtests/<name>.json`

The name is small letters, digits, `-` and `_`.

```json
{
  "about": "A coin pays for the potion, and the gold is still right after a restart",
  "covers": "economy",
  "scene": "res://levels/one.tscn",
  "sizes": ["1280x720", "720x1280"],
  "steps": [
    { "remember": "/root/Wallet", "property": "gold", "as": "before" },
    { "press": "right", "for": 1.5 },
    { "until": { "node": "Coin", "exists": false }, "within": 3 },
    { "check": { "node": "/root/Wallet", "property": "gold", "equals": { "remembered": "before", "plus": 5 } } },
    { "click": "HUD/Shop/Buy" },
    { "remember": "/root/Wallet", "property": "gold", "as": "after" },
    { "restart": true }
  ],
  "checks": [
    { "node": "/root/Wallet", "property": "gold", "equals": { "remembered": "after" } }
  ]
}
```

All fields but a check are optional. `scene`: the main scene when left out. `sizes`: up to 4, 1280x720 when left out; the scenario is played at each. `dice`: the number the game's random generator starts from (1), so luck repeats; a game that calls `randomize()` or makes its own RandomNumberGenerator still varies: give it a seed to set. `priority`: P0 to P3, how bad a failure is (P1). `allowErrors`: true when the game is meant to print errors here.

Steps, in order. One the game does not let happen ends the play; a `check` step that fails is noted and the play goes on, up to the next restart:
- `{"press": "right", "for": 1.5}`: a key held so many seconds; a tap without `for`. `["shift", "right"]` presses together. Keys are those of `godot__run-scene`, gamepad ones too (`pad_a`, `stick_left`).
- `{"hold": "right"}`, `{"release": "right"}`: held over the steps between.
- `{"click": "HUD/Start"}`, `{"tap": "HUD/Start"}`: the mouse or a finger on a node's middle, or on `[0.5, 0.5]`, shares of the window. A hidden, disabled or off-screen control fails the step; when something covers it, that gets the click, as it would from a player: check what the click should do.
- `{"drag": "Bag/Sword", "to": "Hand", "for": 0.3, "touch": true}`.
- `{"wait": 1}`: game seconds.
- `{"until": <check>, "within": 5}`: waits until the check holds.
- `{"check": <check>}`: now.
- `{"remember": "Player", "property": "position:x", "as": "start"}`: keeps a number or any value for later checks, also over a restart.
- `{"restart": true}`: the game is closed the way a player closes it and started again with the files it saved in `user://`. At most 3.

`checks` run after the last step. A check is one of:
- `{"node": "HUD/Score", "property": "text", "equals": "3"}`; also `above`, `below` (numbers) and `"changes": true`, or `false` for a value that must stay the same. `changes` compares with the value when that check began: the start of the game for one in `checks`, the start of the step for one in `until`. The value may be `{"remembered": "before", "plus": -50}`.
- `{"node": "Coin", "exists": false}`.
- `{"scene": "res://levels/two.tscn"}`: the scene open now.

A node's path is from the open scene's root (`HUD/Score`, `.` for the root itself), or `/root/<Autoload>`. Every scenario starts with no saves, in a folder of its own: the player's saves are never read or changed. A failed play prints each step with its game second. The errors the game printed make a play end as `errors` even when its checks pass.

It plays headless at 60 steps a second: physics, input, signals, timers and saves are real; nothing is drawn, so check looks with pictures. The wall clock (`Time.get_ticks_msec`, real dates) does not follow game time.

## Pictures: `playtests/visual.json`

```json
{
  "views": [
    { "name": "title", "scene": "res://title.tscn", "seconds": 1 },
    { "name": "level-upright", "scene": "res://levels/one.tscn", "camera": "HeroCamera", "keys": "right 0.5", "seconds": 1,
      "size": "720x1280", "tolerance": 1, "masks": [[0, 0, 1, 0.1]] }
  ]
}
```

`camera` is one in the genex_shot group; left out, the first one, or the scene's own. `tolerance` is the percent of pixels that may change (0.5). `masks` are `[left, top, width, height]` in shares of the picture: cover what moves by itself (particles, clouds, a clock) and nothing else. Call `godot__compare-stills` once, look at the pictures, then call it with `keep: true`. Keep a new baseline only when the change was wanted and you looked at it; never to make a comparison pass. A baseline fits one computer's graphics card and Godot version: after either changes, look and keep again.

## The report

`godot__test-report` before you call a game or a large change done. Fix P0 and P1; tell the person what stays open and what it lists as not tested. It is written to `playtests/report.md`, replaced each time.

## Several players: `players` in a scenario

Two to four copies of the game on this computer, each a player of its own, or a headless server the project has. Windows only: on a Mac Genex runs Godot with no network at all, and the answer lists such a scenario as not played.

```json
{
  "about": "Everyone sees the same score, and a player who left finds it again",
  "players": [
    { "name": "host", "args": ["--host", "--port={port}"],
      "steps": [
        { "until": { "node": "/root/Net", "property": "players", "equals": 3 }, "within": 15 },
        { "until": { "node": "/root/Net", "property": "players", "equals": 2 }, "within": 15 },
        { "until": { "node": "/root/Net", "property": "players", "equals": 3 }, "within": 15 } ],
      "checks": [{ "node": "HUD/Score", "property": "text", "equals": "1" }] },
    { "name": "anna", "args": ["--join", "--port={port}"],
      "steps": [{ "until": { "node": "/root/Net", "property": "players", "equals": 3 }, "within": 15 }, { "press": "space" }],
      "checks": [{ "node": "HUD/Score", "property": "text", "equals": "1" }] },
    { "name": "ben", "args": ["--join", "--port={port}"],
      "steps": [{ "until": { "node": "HUD/Score", "property": "text", "equals": "1" }, "within": 15 }, { "restart": true, "away": 2 }],
      "checks": [{ "node": "HUD/Score", "property": "text", "equals": "1" }] }
  ]
}
```

Each player has `name`, `args`, `steps`, `checks` and, when it is not the scenario's, `scene`. The other fields stay beside `players`.

- The game must take its part and its port from start arguments: `OS.get_cmdline_user_args()`. Genex puts a free port in place of `{port}`; no other port is open between the copies, and nothing outside this computer is. A game without such arguments needs a few lines for them in the script that opens the connection: ask the person first when that code is theirs. Let the host listen on 127.0.0.1 when it is started so (`set_bind_ip`), or Windows may ask about its firewall. ENet and WebSocket both work.
- Every copy is headless, so do not let "no display" mean "I am the server": go by the argument.
- They start in the order listed, each once the scene of the one before it runs. `{"ready": true}` in a player's steps holds the next ones back until then: put it after the click that opens the room.
- A player waits for the others with `until` on what its own copy shows; give it `within` 10 to 15. Seconds here are real ones, counted from one moment for all, so lines of different players compare. A run lasts 4 minutes at most.
- `{"restart": true, "away": 2}`: this player leaves, stays away 2 seconds (at most 30) and comes back with the same arguments and its own saves. Let the others check both: one player fewer, then all again.
- Nobody leaves early: a player who is done stays until all are done, then all run their `checks`, then all close.
- Each line of the answer starts with the player's name. When one copy crashes or hangs, the others fail after it: read the first failure first.

Cover at least: everyone gets into the match, a change made by one is seen by all, one leaves and comes back, and what the host must refuse (a full room, a wrong name). Not tested here, so say so: play over the internet, rooms of Genex or of another online service (there is no network), lag and lost packets, and more than four players.
