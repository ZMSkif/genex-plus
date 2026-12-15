"""What run_script.py answers for each kind of `result` a script can leave. Nothing here needs Blender: its module is empty.

Started by tests/conformance/blender-clip-check.test.ts with the folders of the tools and of their shared helpers.
"""
import json
import sys
import types

sys.dont_write_bytecode = True
sys.path[:0] = sys.argv[1:3]
sys.modules["bpy"] = types.ModuleType("bpy")
import run_script  # noqa: E402


class Thing:
    pass


class Vector:
    """Reads like Blender's: a length and its numbers by place, and no iterator of its own."""

    def __len__(self):
        return 2

    def __getitem__(self, place):
        return (0.5, 1.5)[place]


circle = []
circle.append(circle)
SPACES = {"dict": {"result": {"tris": 12}}, "list": {"result": [1, 2]}, "text": {"result": "done"}, "none": {"result": None},
          "unset": {}, "vector": {"result": {"at": Vector(), "names": {"b", "a"}}}, "object": {"result": {"a": [Thing()]}}, "not a number": {"result": {"a": float("nan")}},
          "circle": {"result": circle}, "huge": {"result": "x" * 2_000_000}}
print(json.dumps({name: run_script.answer_of(space) for name, space in SPACES.items()}))
