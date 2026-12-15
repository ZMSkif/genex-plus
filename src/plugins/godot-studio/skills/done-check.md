# Before you say it is done

Run these, in order, and fix what they find before you tell the person a change or the game is
done. Say in one line which ran and what each found; never claim a check you did not run.

1. `godot__check`: no errors. Warnings you leave, say why.
2. `godot__test` when the project has GUT or gdUnit4: every test passes. A new behavior gets a
   test when the project has a framework.
3. `godot__run-scene` of the main scene with the keys a player would press first: no runtime
   errors in its output.
4. `godot__screenshot` at `1280x720`, `2560x1080`, `720x1280` and `1080x2400` (the sizes the game
   should fit): look at each picture, and fix everything its `ui` names (controls past the edge,
   text or buttons on top of each other).
5. When the game is meant for the web, `godot__web-export`, then look at it in Live.

A QA worker (`qa` type) can run steps 1 to 4 for you while you keep building. It works in its own
copy of the game as it was when it started, hands back only what it kept in `playtests/`, and fixes nothing.
