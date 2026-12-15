"""Write the Blender Production plugin's catalog.json: every shipped script's own arguments, as its parser
declares them.

Started by scripts/vendor-blender-production.ts in one headless Blender with an empty profile of its own
(BLENDER_USER_RESOURCES): never start it in a person's profile. Each script runs only up to its parser:
parse_args is replaced, so no tool does any work.
"""
import argparse
import json
import os
import runpy
import sys

if not os.environ.get("BLENDER_USER_RESOURCES"):
    sys.exit("Start this through scripts/vendor-blender-production.ts: Blender needs a user folder of its own.")
plugin, target = sys.argv[sys.argv.index("--") + 1:][:2]
sys.dont_write_bytecode = True
PURPOSE_CHARS = 260
PACKS = (
    ("skills", os.path.join("vendor", "blender-skills", "skills")),
    ("image-to-3d", os.path.join("vendor", "blender-game-skills", "skills")),
    ("genex", "tools"),
)


# run_script runs a game's own script, so it is never one of run-tool's: that would be any Python under a tool's
# name. clip_measure is the part of clip_check that has no command line.
NOT_TOOLS = {"run_script.py", "clip_measure.py"}


class Described(Exception):
    """Raised in place of parsing: the parser said all it has to say."""


def option(action):
    found = {}
    if action.nargs == 0:
        found["type"] = "switch"
    else:
        found["type"] = getattr(action.type, "__name__", "str") if action.type else "str"
        if action.nargs is not None:
            found["nargs"] = action.nargs
        if action.default not in (None, "", []):
            found["default"] = action.default
    if action.required:
        found["required"] = True
    if action.choices is not None:
        found["choices"] = list(action.choices)
    if action.help:
        found["help"] = action.help
    return found


def purpose(parser, script):
    """The parser's description, else the first paragraph of the script's docstring."""
    text = parser.description
    if not text:
        with open(script, encoding="utf-8") as source:
            text = compile(source.read(), script, "exec").co_consts[0]
    text = " ".join(str(text).strip().split("\n\n")[0].split())
    return text if len(text) <= PURPOSE_CHARS else text[:PURPOSE_CHARS - 1].rstrip() + "…"


def describe(script, helpers):
    described = {}

    def stop(parser, args=None, namespace=None):
        described["purpose"] = purpose(parser, script)
        described["options"] = {
            a.option_strings[0][2:]: option(a) for a in parser._actions if a.dest != "help"
        }
        raise Described()

    argparse.ArgumentParser.parse_args = stop
    sys.argv = [script, "--"]
    sys.path[:0] = [os.path.dirname(script), helpers]
    try:
        runpy.run_path(script, run_name="__main__")
    except Described:
        pass
    finally:
        del sys.path[:2]
    if not described:
        raise RuntimeError(f"{script} never reached its parser")
    return described


def scripts(folder):
    """Each tool's script under a pack's folder, with the skill it came with."""
    for root, _, names in sorted(os.walk(folder)):
        for name in sorted(names):
            if name.endswith(".py") and name not in NOT_TOOLS:
                yield os.path.join(root, name)


catalog = {}
for pack, folder in PACKS:
    for script in scripts(os.path.join(plugin, folder)):
        tool = f"{pack}/{os.path.splitext(os.path.basename(script))[0]}"
        if tool in catalog:
            raise RuntimeError(f"two scripts are called {tool}")
        relative = os.path.relpath(script, plugin).replace(os.sep, "/")
        catalog[tool] = {"script": relative, **describe(script, os.path.join(plugin, "vendor", "blender-skills", "shared"))}
with open(target, "w", encoding="utf-8", newline="\n") as out:
    json.dump(catalog, out, indent=2, ensure_ascii=False)
    out.write("\n")
