"""What clip_check measures in a clip, with no Blender in it: positions come from a `source`, so a made-up scene can stand in.

A source answers for the frame it was last put at: rest() and at(frame) move it; touch(a, b, near) is how deep
two parts are in each other in metres, or None; joined(a, b) whether they share a surface; low(part) and
points(part) are world heights and corners; bones() gives each bone's turn (w, x, y, z) and shift from rest
in its own axes; edge() the held item's working edge, where it was agreed to point, and its far end; gaps()
says which visible geometry no part holds.
"""
import math
import time

CONTACT_M = 0.01          # a corner this near the floor stands on it
JUMP_RATIO = 3            # a jump is this many times the motion just before and after it
TURNED_OVER = 0.1         # below this a bone points so far back from rest that its twist means nothing
MAX_ROWS, MAX_WORST = 20, 6
TRAILS_DEG = 120          # an edge this far from where the item moves follows it instead of leading
CLEAR = ("These measurements found nothing in what they covered. That is not a pass: read not_covered, and the motion "
         "itself was not judged. Show the clip from the game's camera at game speed.")
FOUND = "Defects were measured. Render worst_frames from several sides, fix the cause, then check the whole clip again."


def part(text):
    """`name=Object`, or `name=Object:bone,bone*` for the surface those bones move; a star adds all bones below."""
    name, _, rest = text.partition("=")
    thing, _, bones = rest.partition(":")
    if not name or not thing:
        raise ValueError(f"{text!r} is no part: write name=Object or name=Object:bone,bone*")
    return name, thing, [bone for bone in bones.split(",") if bone]


def direction(text):
    """An axis such as -X, or three numbers, as a vector of length one."""
    axes = {f"{sign}{axis}": [way * (k == i) for k in range(3)]
            for i, axis in enumerate("XYZ") for sign, way in (("+", 1), ("-", -1))}
    try:
        way = axes.get(text) or [float(v) for v in text.split(",")]
        size = math.hypot(*way)
        if len(way) != 3 or not 0 < size < math.inf:
            raise ValueError
    except ValueError:
        raise ValueError(f"{text!r} is no direction: write an axis such as -X, or three numbers") from None
    return [v / size for v in way]


def between(a, b):
    """The angle between two directions, in degrees."""
    size = math.hypot(*a) * math.hypot(*b)
    return math.degrees(math.acos(max(-1.0, min(1.0, sum(i * k for i, k in zip(a, b)) / size)))) if size else 0.0


def turned(a, b):
    """The angle from one turn to another, in degrees."""
    return math.degrees(2 * math.acos(min(1.0, abs(sum(i * k for i, k in zip(a, b))))))


def depth(out, normal):
    """How far behind a surface a corner is, from its way off the nearest spot and the surface's normal there. Measured
    along the normal: a corner level with a face but past its edge is beside it, not behind it by that distance."""
    return max(0.0, -sum(i * k for i, k in zip(out, normal)))


def twist(turn):
    """How far a bone is turned about its own length, signed, or None when it points back the way it came."""
    w, _, y, _ = turn
    if math.hypot(w, y) < TURNED_OVER:
        return None
    angle = math.degrees(2 * math.atan2(y, w))
    return (angle + 180) % 360 - 180


class Found:
    """The defects so far, one row for each kind and place."""

    def __init__(self):
        self.rows = {}

    def add(self, kind, who, frame, amount, unit, limit):
        row = self.rows.setdefault((kind, who), {"kind": kind, "who": who, "frame": frame, "worst": amount, "unit": unit,
                                                 "limit": limit, "from": frame, "to": frame, "samples": 0})
        row["from"], row["to"] = min(row["from"], frame), max(row["to"], frame)
        row["samples"] += 1
        if amount > row["worst"]:
            row["frame"], row["worst"] = frame, amount

    def worst_first(self):
        rows = sorted(self.rows.values(), key=lambda row: -row["worst"] / (row["limit"] or 0.005))
        return [{**row, "worst": round(row["worst"], 4)} for row in rows]


class Contacts:
    """Parts inside one another. Two that touch at rest count only where they go deeper than that."""

    def __init__(self, source, plan, found, gaps):
        self.source, self.found, self.deeper = source, found, plan.tol_m
        self.pairs, joined, resting = {}, [], []
        for i, a in enumerate(plan.parts):
            for b in plan.parts[i + 1:]:
                a_b = tuple(sorted((a, b)))
                if source.joined(*a_b):
                    joined.append(f"{a} and {b}")
                    continue
                self.pairs[a_b] = source.touch(*a_b, near=True)
                if self.pairs[a_b] is not None:
                    resting.append(f"{a} and {b}")
        if joined:
            gaps.append(f"these parts share a surface at a joint, so contact there was not measured: {'; '.join(joined)}. Look at those bends yourself")
        if resting:
            gaps.append(f"these parts touch in the rest pose already: {'; '.join(resting)}. Only contact {plan.tol_m} m deeper than there is found")
        if not self.pairs:
            gaps.append("no two separate parts were named: nothing was checked for going through each other")

    def see(self, frame):
        for (a, b), rest in self.pairs.items():
            into = self.source.touch(a, b)
            if into is None or rest is not None and into <= rest + self.deeper:
                continue
            self.found.add("intersection", f"{a} and {b}", frame, into, "m", 0 if rest is None else round(rest + self.deeper, 4))

    def end(self):
        return []


class Floor:
    """Parts under the floor."""

    def __init__(self, source, plan, found):
        self.source, self.plan, self.found = source, plan, found

    def see(self, frame):
        for name in self.plan.parts:
            under = self.plan.floor - self.source.low(name)
            if under > self.plan.tol_m:
                self.found.add("under_floor", name, frame, under, "m", self.plan.tol_m)

    def end(self):
        return []


class Slide:
    """How far a foot drifts while the same corners of it stand on the floor, less the way the game moves the character."""

    def __init__(self, source, plan, found):
        self.source, self.plan, self.found = source, plan, found
        self.last, self.drift, self.stood = {}, {}, set()

    def see(self, frame):
        for foot in self.plan.feet:
            points = self.source.points(foot)
            standing = {i for i, point in enumerate(points) if point[2] <= self.plan.floor + CONTACT_M}
            was, before, at = self.last.get(foot, (set(), [], frame))
            self.last[foot] = standing, points, frame
            same = standing & was if len(points) == len(before) else set()
            if not same:
                self.drift[foot] = (0.0, 0.0)
                continue
            self.stood.add(foot)
            passed = (frame - at) / self.plan.fps
            self.drift[foot] = tuple(
                self.drift[foot][k] + sum(points[i][k] - before[i][k] for i in same) / len(same) + self.plan.move[k] * passed
                for k in (0, 1))
            slid = math.hypot(*self.drift[foot])
            if slid > self.plan.slide_m:
                self.found.add("foot_slide", foot, frame, slid, "m", self.plan.slide_m)

    def end(self):
        return [f"{foot} never came within {CONTACT_M} m of the floor for two frames in a row: its slide was not measured"
                for foot in self.plan.feet if foot not in self.stood]


class Twist:
    """Each limb bone's turn about its own length, against the rest pose and its parent."""

    def __init__(self, source, plan, found):
        self.source, self.plan, self.found = source, plan, found
        self.unclear, self.sums = {}, {}

    def see(self, frame):
        bones = self.source.bones()
        for limb, chain in self.plan.limbs.items():
            turns = [twist(bones[bone][0]) for bone in chain]
            for bone, angle in zip(chain, turns):
                if angle is None:
                    self.unclear.setdefault(f"{limb}: {bone}", frame)
                elif abs(angle) > self.plan.max_twist:
                    self.found.add("twist", f"{limb}: {bone}", frame, abs(angle), "deg", self.plan.max_twist)
            whole = abs(sum(angle or 0 for angle in turns))
            if whole >= self.sums.get(limb, (0, 0))[0]:
                self.sums[limb] = whole, frame

    def end(self):
        return [f"{who} points almost opposite to its rest pose at frame {frame}: its twist there means nothing"
                for who, frame in self.unclear.items()]


class Jumps:
    """Bones that move far more in one frame than in the frames around it."""

    def __init__(self, source, plan, found):
        self.source, self.plan, self.found = source, plan, found
        self.lag, self.seen = round(1 / plan.step), []

    def see(self, frame):
        self.seen.append((frame, self.source.bones()))

    def _moved(self, k, bone):
        if not self.lag <= k < len(self.seen):
            return None
        (turn, shift), (turn_before, shift_before) = self.seen[k][1][bone], self.seen[k - self.lag][1][bone]
        return turned(turn, turn_before), math.dist(shift, shift_before)

    def end(self):
        if len(self.seen) <= 2 * self.lag:
            return ["fewer than three frames were seen: no jumps were looked for"]
        for k in range(self.lag, len(self.seen)):
            for bone in self.seen[k][1]:
                around = [moved for moved in (self._moved(k - self.lag, bone), self._moved(k + self.lag, bone)) if moved]
                for amount, unit, limit, near in zip(self._moved(k, bone), ("deg", "m"), (self.plan.jump_deg, self.plan.jump_m),
                                                     zip(*around)):
                    if amount > limit and amount > JUMP_RATIO * max(near):
                        self.found.add("jump", bone, self.seen[k][0], amount, unit, limit)
        return []


class Edge:
    """Where the held item's working edge points: as agreed in the hand, and ahead of the item in a blow."""

    def __init__(self, source, plan, found):
        self.source, self.plan, self.found = source, plan, found
        self.who, self.agreed, self.last, self.fastest = plan.edge_item, False, None, (0, 0, 0)

    def see(self, frame):
        edge, agreed, tip = self.source.edge()
        if agreed is not None:
            self.agreed = True
            off = between(edge, agreed)
            if off > self.plan.edge_deg:
                self.found.add("edge_turned", self.who, frame, off, "deg", self.plan.edge_deg)
        if self.last and self.plan.strike and self.plan.strike[0] <= frame <= self.plan.strike[1]:
            way = [(now - was) / (frame - self.last[0]) for now, was in zip(tip, self.last[1])]
            self.fastest = max(self.fastest, (math.hypot(*way), frame, between(edge, way)))
        self.last = frame, tip

    def end(self):
        speed, frame, off = self.fastest
        if speed and off > TRAILS_DEG:
            self.found.add("edge_trails", self.who, frame, off, "deg", TRAILS_DEG)
        gaps = [] if self.agreed else [f"nobody named the agreed direction of {self.who}'s edge: whether it is held right was not checked"]
        if not self.plan.strike:
            return [*gaps, "no strike frames were named: whether the edge leads the blow was not checked"]
        return gaps if speed else [*gaps, "the held item did not move in the strike frames: whether its edge leads was not checked"]


def check(plan):
    """Refuse a call that could only be answered by leaving something out in silence."""
    whole = plan.step if plan.step >= 1 else 1 / plan.step if plan.step > 0 else 0
    if whole < 1 or abs(whole - round(whole)) > 1e-6:
        raise ValueError("step is a part of a frame such as 0.5 or 0.25, or a whole number of frames")
    for name in [*plan.items, *plan.feet]:
        if name not in plan.parts:
            raise ValueError(f"{name} is none of parts: {', '.join(plan.parts)}")
    if plan.feet and plan.floor is None:
        raise ValueError("feet need the floor: pass its height, such as 0")
    if plan.strike and not plan.edge_item:
        raise ValueError("strike frames are for the edge: pass edge as well")
    if plan.edge_item and plan.edge_item not in plan.items:
        raise ValueError(f"the edge belongs to a held item: name the part {plan.edge_item} in items")
    if plan.last <= plan.first:
        raise ValueError("the last frame must follow the first")


def watchers(source, plan, found, gaps):
    """What is measured in this call; what is not goes to gaps."""
    watching = [Contacts(source, plan, found, gaps)]
    for wanted, make, missing in (
        (plan.floor is not None, Floor, "no floor was named: nothing was checked for going under it"),
        (plan.feet, Slide, "no feet were named: foot slide was not measured"),
        (plan.limbs, Twist, "no limbs were named: twist was not measured"),
        (plan.step <= 1, Jumps, "whole frames were skipped: no jumps were looked for, and defects between the samples are missed"),
        (plan.edge_item, Edge, "no working edge was named: which way a held item faces was not checked"),
    ):
        if wanted:
            watching.append(make(source, plan, found))
        else:
            gaps.append(missing)
    if not plan.items:
        gaps.append("no held item was named: right only if the character holds nothing")
    return watching


def measure(source, plan, clock=time.monotonic):
    """Look at the clip frame by frame, until the end or the time allowed is over."""
    check(plan)
    began, found = clock(), Found()
    source.rest()
    gaps = list(source.gaps())
    watching = watchers(source, plan, found, gaps)
    steps = math.ceil((plan.last - plan.first) / plan.step - 1e-6)
    frames = [min(plan.last, plan.first + i * plan.step) for i in range(steps + 1)]
    cut = None
    for i, frame in enumerate(frames):
        if i and clock() - began > plan.seconds:
            cut = {"at_frame": frames[i - 1], "next_frames": [math.floor(frames[i - 1]), plan.last]}
            gaps.insert(0, f"the time ran out at frame {frames[i - 1]}: the rest of the clip was not seen, go on with frames {cut['next_frames']}")
            break
        source.at(frame)
        for watcher in watching:
            watcher.see(frame)
    for watcher in watching:
        gaps += watcher.end()
    rows = found.worst_first()
    twists = next((watcher.sums for watcher in watching if isinstance(watcher, Twist)), {})
    return {
        "samples": i if cut else len(frames),
        "found": rows[:MAX_ROWS],
        **({"found_more": len(rows) - MAX_ROWS} if len(rows) > MAX_ROWS else {}),
        "worst_frames": list(dict.fromkeys(row["frame"] for row in rows))[:MAX_WORST],
        "limb_twist": {limb: {"deg": round(deg, 1), "frame": frame} for limb, (deg, frame) in twists.items()},
        "not_covered": gaps,
        **({"cut_short": cut} if cut else {}),
        **({"pass": False} if rows else {}),
        "verdict": FOUND if rows else CLEAR,
    }
