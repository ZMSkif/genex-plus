"""Scenes of plain boxes in Blender's place, for the part of clip_check that measures without it.

Started by tests/conformance/blender-clip-check.test.ts with the tools folder; prints every case's answer as one line of JSON.
"""
import json
import math
import sys
from types import SimpleNamespace

sys.dont_write_bytecode = True
sys.path.insert(0, sys.argv[1])
import clip_measure as cm  # noqa: E402


def turn(axis, degrees):
    half = math.radians(degrees) / 2
    return (math.cos(half), *(math.sin(half) * (k == axis) for k in range(3)))


STILL = ((1.0, 0.0, 0.0, 0.0), (0.0, 0.0, 0.0))


class Boxes:
    """A figure of boxes. `moves` gives what differs from rest at a frame: parts' shifts, bones' turns, the edge."""

    BOXES = {"head": ((0, 0, 1.6), 0.1), "torso": ((0, 0, 1.2), 0.15), "hand": ((0.7, 0, 1.3), 0.05),
             "sword": ((0.78, 0, 1.3), 0.06), "foot": ((0.1, 0, 0.05), 0.05)}

    def __init__(self, moves, missing=()):
        self.moves, self.missing, self.now = moves, list(missing), {}

    def rest(self):
        self.now = {}

    def at(self, frame):
        self.now = self.moves(frame)

    def _box(self, part):
        (x, y, z), half = self.BOXES[part]
        dx, dy, dz = self.now.get(part, (0, 0, 0))
        return (x + dx, y + dy, z + dz), half

    def touch(self, a, b, near=False):
        (one, p), (two, q) = self._box(a), self._box(b)
        into = min(p + q - abs(i - k) for i, k in zip(one, two)) + (0.001 if near else 0)
        return into if into > 0 else None

    def joined(self, a, b):
        return {a, b} == {"head", "torso"}

    def low(self, part):
        (_, _, z), half = self._box(part)
        return z - half

    def points(self, part):
        (x, y, z), half = self._box(part)
        return [(x + i * half, y + j * half, z + k * half) for i in (-1, 1) for j in (-1, 1) for k in (-1, 1)]

    def bones(self):
        return {name: self.now.get(name, STILL) for name in ("upper", "fore", "wrist")}

    def edge(self):
        return self.now.get("edge", ((0, 0, 1), (0, 0, 1), (0.8, 0, 1.3)))

    def gaps(self):
        return self.missing


def plan(**more):
    return SimpleNamespace(**{**dict(
        parts=["head", "torso", "hand", "sword", "foot"], items=["sword"], feet=["foot"],
        limbs={"arm": ["upper", "fore", "wrist"]}, floor=0.0, move=(0.0, 0.0), edge_item="sword", strike=(4, 8),
        first=1, last=13, step=0.5, fps=24.0, seconds=200.0, tol_m=0.005, slide_m=0.02, max_twist=60.0,
        jump_deg=15.0, jump_m=0.05, edge_deg=15.0), **more})


def swing(sign):
    """An edge that leads a downward blow, or trails it."""
    return lambda frame: {"edge": ((0, 0, -sign), (0, 0, -sign), (0.8, 0, 2 - 0.1 * frame))}


class Clock:
    """A second passes at each look."""

    def __init__(self):
        self.now = 0

    def __call__(self):
        self.now += 1
        return self.now


good = swing(1)
CASES = {
    "clean": (good, {}),
    "hand in head": (lambda f: {**good(f), "hand": (-0.7, 0, 0.3)} if f == 6.5 else good(f), {}),
    "sword deeper in hand": (lambda f: {**good(f), "sword": (-0.06, 0, 0) if 5 <= f <= 7 else (0, 0, 0)}, {}),
    "under the floor": (lambda f: {**good(f), "foot": (0, 0, -0.03) if f == 9 else (0, 0, 0)}, {}),
    "foot slide": (lambda f: {**good(f), "foot": (0, 0.01 * (f - 1), 0)}, {}),
    "walk on the spot": (lambda f: {**good(f), "foot": (0, 0.01 * (f - 1), 0)}, {"move": (0.0, -0.24)}),
    "foot in the air": (lambda f: {**good(f), "foot": (0, 0, 0.2)}, {}),
    "twisted forearm": (lambda f: {**good(f), "fore": (turn(1, 9 * (f - 1)), (0, 0, 0))}, {}),
    "swung, not twisted": (lambda f: {**good(f), "upper": (turn(0, 8 * (f - 1)), (0, 0, 0))}, {}),
    "jump": (lambda f: {**good(f), "wrist": (turn(0, 50 * min(1, max(0, f - 6))), (0, 0, 0))}, {}),
    "fast but steady": (lambda f: {**good(f), "wrist": (turn(0, 25 * (f - 1)), (0, 0, 0))}, {"max_twist": 180.0}),
    "edge turned over": (lambda f: {"edge": ((0, 0, 1), (0, 0, -1), (0.8, 0, 2 - 0.1 * f))}, {"strike": None}),
    "edge trails": (swing(-1), {}),
    "nothing named": (good, {"items": [], "feet": [], "limbs": {}, "floor": None, "edge_item": None, "strike": None}),
    "edge not agreed": (lambda f: {"edge": ((0, 0, -1), None, (0.8, 0, 2 - 0.1 * f))}, {}),
    "whole frames skipped": (good, {"step": 2.0}),
    "cut short": (good, {"seconds": 5.0}),
}
answers = {name: cm.measure(Boxes(moves), plan(**more), Clock()) for name, (moves, more) in CASES.items()}
answers["hand left out"] = cm.measure(Boxes(good, ["Body: hand.L is in no part"]), plan(), Clock())
for name, more in {"a bad step": {"step": 0.3}, "feet without a floor": {"floor": None},
                   "a strike with no edge": {"edge_item": None}, "an unknown item": {"items": ["sword", "axe"]}, "an edge of nothing held": {"items": []}}.items():
    try:
        answers[name] = cm.measure(Boxes(good), plan(**more), Clock())
    except ValueError as error:
        answers[name] = {"refused": str(error)}
answers["words"] = {text: list(cm.part(text)) for text in ("sword=Sword", "hand.R=Body:hand.R*,wrist.R", "head=Body:lib:Head")}
answers["directions"] = {text: list(cm.direction(text)) for text in ("-X", "+Z", "0,3,4")}
answers["depths"] = {name: cm.depth(*case) for name, case in {
    "straight under a face": ((0, 0, -0.02), (0, 0, 1)), "in front of it": ((0, 0, 0.02), (0, 0, 1)),
    "beside its edge, level with it": ((0.0071, 0, -1e-8), (0, 0, 1))}.items()}
print(json.dumps(answers))
