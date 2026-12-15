"""Measure one clip, half frames too: named parts going through each other or the floor, foot slide, limb
twist, jumps, and where a held item's edge faces. Answers the worst frames and what was not covered, never
how the motion looks.

Parts are named by the call: a whole object (sword=Sword), or the surface some bones move
(hand.R=Body:hand.R*). Every bone and mesh the rig moves that no part holds is answered as not covered.
The clip is seen as the glTF exporter writes it: alone, with the bones it does not key at rest.
"""
import os
import sys
from types import SimpleNamespace

import bpy
import numpy as np
from mathutils import Matrix, Vector
from mathutils.bvhtree import BVHTree

sys.path.insert(0, os.path.dirname(__file__))
import _bpyx as bx  # noqa: E402
import clip_measure as cm  # noqa: E402

NEAR_M = 0.001            # surfaces this close in the rest pose count as touching
MAX_DEPTH_CORNERS = 400   # of one part, looked at for how deep a contact is
MAX_RAY_HITS = 64
MAX_NAMES = 12
RAYS = (Vector((1, 0.013, 0.007)), Vector((-0.011, 1, 0.017)), Vector((0.019, -0.005, 1)))


def some(names):
    """A list for people: the first names, and how many more."""
    names = sorted(names)
    return ", ".join(names[:MAX_NAMES]) + (f" and {len(names) - MAX_NAMES} more" if len(names) > MAX_NAMES else "")


def moved_by(ob, rig):
    """Whether the rig moves this object: as a skin, a child or through a constraint."""
    while ob:
        if ob == rig or any(m.type == "ARMATURE" and m.object == rig for m in ob.modifiers):
            return True
        if any(getattr(c, "target", None) == rig or any(t.target == rig for t in getattr(c, "targets", []))
               for c in ob.constraints):
            return True
        ob = ob.parent
    return False


def shown(ob):
    """Blender moves only what its view layer shows."""
    ob.hide_viewport = False
    ob.hide_set(False)
    if not ob.visible_get():
        raise ValueError(f"{ob.name} is in a hidden collection, where Blender does not move it: show it first")
    return ob


class Part:
    """One named part: its triangles, and at the present frame its corners and a tree to test them with."""

    def __init__(self, name, ob, bones):
        self.name, self.ob, self.bones = name, ob, bones
        self.corners = self.tris = self.points = None
        self._tree = None

    def move(self, world):
        self.points, self._tree = world[self.corners], None

    @property
    def tree(self):
        if self._tree is None:
            self._tree = BVHTree.FromPolygons(self.points.tolist(), self.tris.tolist(), all_triangles=True)
        return self._tree


class Scene:
    """The clip in Blender, as clip_measure asks for it."""

    def __init__(self, rig, specs, plan, edge):
        self.rig, self.plan = rig, plan
        self.parts = {name: Part(name, self._mesh(thing), self._bones(name, bones)) for name, thing, bones in specs}
        if len(self.parts) != len(specs):
            raise ValueError("two parts have one name")
        self.meshes = list(dict.fromkeys(part.ob for part in self.parts.values()))
        self.counts, self.owners = {}, {}
        self.item = edge and (self.parts[plan.edge_item], *edge)
        self.far = None

    def _mesh(self, name):
        ob = bpy.data.objects.get(name)
        if not ob or ob.type != "MESH":
            raise ValueError(f"there is no mesh {name!r} in the scene")
        return shown(ob)

    def _bones(self, part, names):
        found = set()
        for name in names:
            bone = self.rig.data.bones.get(name.removesuffix("*"))
            if not bone:
                raise ValueError(f"part {part}: {self.rig.name} has no bone {name.removesuffix('*')!r}")
            found |= {bone.name, *(b.name for b in bone.children_recursive if name.endswith("*"))}
        return found

    def rest(self):
        self.rig.data.pose_position = "REST"
        bpy.context.view_layer.update()
        self._read()

    def at(self, frame):
        self.rig.data.pose_position = "POSE"
        bpy.context.scene.frame_set(int(frame // 1), subframe=frame % 1)
        self._read()

    def _read(self):
        graph = bpy.context.evaluated_depsgraph_get()
        for ob in self.meshes:
            seen = ob.evaluated_get(graph)
            mesh = seen.to_mesh(preserve_all_data_layers=True, depsgraph=graph)
            try:
                mesh.calc_loop_triangles()
                counts = len(mesh.vertices), len(mesh.loop_triangles)
                if self.counts.get(ob) != counts:
                    self._divide(ob, mesh)
                    self.counts[ob] = counts
                flat = np.empty(counts[0] * 3, np.float32)
                mesh.vertices.foreach_get("co", flat)
            finally:
                seen.to_mesh_clear()
            matrix = np.array(seen.matrix_world)
            world = flat.reshape(-1, 3) @ matrix[:3, :3].T + matrix[:3, 3]
            for part in self.parts.values():
                if part.ob == ob:
                    part.move(world)

    def _divide(self, ob, mesh):
        """Give each part its triangles: those with two corners or more that its bones move most."""
        tris = np.empty(len(mesh.loop_triangles) * 3, np.int32)
        mesh.loop_triangles.foreach_get("vertices", tris)
        tris = tris.reshape(-1, 3)
        bones, names = self.rig.data.bones, [group.name for group in ob.vertex_groups]
        owners = []
        for vertex in mesh.vertices:
            held = [(group.weight, names[group.group]) for group in vertex.groups if names[group.group] in bones]
            owners.append(max(held)[1] if held and max(held)[0] > 0 else None)
        self.owners[ob] = set(owners)
        for part in [part for part in self.parts.values() if part.ob == ob]:
            mine = tris
            if part.bones:
                held = np.array([owner in part.bones for owner in owners])
                mine = tris[held[tris].sum(axis=1) >= 2]
            if not len(mine):
                raise ValueError(f"part {part.name} has no surface: no triangle of {ob.name} follows {some(part.bones)}")
            part.corners, flat = np.unique(mine, return_inverse=True)
            part.tris = flat.reshape(-1, 3)

    def gaps(self):
        said = []
        for ob in bpy.context.view_layer.objects:
            if ob.type == "MESH" and ob not in self.meshes and moved_by(ob, self.rig):
                said.append(f"{ob.name} moves with {self.rig.name} and is in no part{'' if ob.visible_get() else ' (hidden in this file)'}")
        for ob in self.meshes:
            mine = [part for part in self.parts.values() if part.ob == ob]
            if all(part.bones for part in mine):
                left = self.owners[ob] - set().union(*(part.bones for part in mine))
                if left - {None}:
                    said.append(f"{ob.name}: the surface that {some(left - {None})} move is in no part")
                if None in left:
                    said.append(f"{ob.name}: some corners follow no bone of {self.rig.name} and are in no part")
        return said

    def ignored(self):
        return sorted(ob.name for ob in bpy.context.view_layer.objects
                      if ob.type == "MESH" and ob.visible_get() and ob not in self.meshes and not moved_by(ob, self.rig))

    def joined(self, a, b):
        """Whether two parts of one mesh meet at a border: by place, as imported meshes are split along seams."""
        a, b = self.parts[a], self.parts[b]
        if a.ob != b.ob:
            return False
        one, two = ({tuple(point) for point in np.round(part.points, 5).tolist()} for part in (a, b))
        return not one.isdisjoint(two)

    def touch(self, a, b, near=False):
        a, b = self.parts[a], self.parts[b]
        room = NEAR_M if near else 0.0
        if (a.points.min(0) - room > b.points.max(0)).any() or (b.points.min(0) - room > a.points.max(0)).any():
            return None
        crossed = a.tree.overlap(b.tree)
        if crossed:
            return max(self._depth(a, b, {i for i, _ in crossed}), self._depth(b, a, {i for _, i in crossed}))
        if near and (self._close(a, b) or self._close(b, a)):
            return 0.0
        return max((self._swallowed(one, two) for one, two in ((a, b), (b, a))), default=0) or None

    def _close(self, part, other):
        """Whether a corner of one part lies on the other's surface."""
        low, high = other.points.min(0) - NEAR_M, other.points.max(0) + NEAR_M
        beside = part.points[((part.points >= low) & (part.points <= high)).all(axis=1)]
        return any(other.tree.find_nearest(Vector(point), NEAR_M)[0] is not None for point in beside)

    def _depth(self, part, other, tris):
        """How far the corners of these triangles are behind the other part's surface."""
        deepest = 0.0
        for i in np.unique(part.tris[sorted(tris)])[:MAX_DEPTH_CORNERS]:
            point = Vector(part.points[i])
            spot, normal, _, away = other.tree.find_nearest(point)
            if spot is not None and (point - spot).dot(normal) < 0:
                deepest = max(deepest, away)
        return deepest

    def _swallowed(self, part, other):
        """How deep a part lies inside another without crossing its surface; 0 when it does not."""
        if (part.points.min(0) < other.points.min(0)).any() or (part.points.max(0) > other.points.max(0)).any():
            return 0.0
        point, tree = Vector(part.points[0]), other.tree
        if sum(self._hits(tree, point, ray) % 2 for ray in RAYS) < 2:
            return 0.0
        return tree.find_nearest(point)[3]

    def _hits(self, tree, point, ray):
        for hits in range(MAX_RAY_HITS):
            spot = tree.ray_cast(point, ray)[0]
            if spot is None:
                return hits
            point = spot + ray * 1e-5
        return 0

    def low(self, part):
        return float(self.parts[part].points[:, 2].min())

    def points(self, part):
        return self.parts[part].points.tolist()

    def bones(self):
        found = {}
        for pose in self.rig.pose.bones:
            rest, now = pose.bone.matrix_local, pose.matrix
            if pose.parent:
                rest, now = pose.parent.bone.matrix_local.inverted() @ rest, pose.parent.matrix.inverted() @ now
            shift, turn, _ = (rest.inverted() @ now).decompose()
            found[pose.name] = tuple(turn), tuple(shift)
        return found

    def _carrier(self, part):
        """The turn that brings the item from rest to now: its own, or its bone's when it is skinned."""
        seen = part.ob.evaluated_get(bpy.context.evaluated_depsgraph_get()).matrix_world.to_3x3()
        if not any(m.type == "ARMATURE" and m.object == self.rig for m in part.ob.modifiers):
            return seen
        bones = self.owners[part.ob] - {None}
        if len(bones) != 1:
            raise ValueError(f"{part.ob.name} bends with {some(bones) or 'no bone'}: an edge has one direction only on an item one bone holds")
        pose, rig = self.rig.pose.bones[bones.pop()], self.rig.matrix_world.to_3x3()
        return rig @ pose.matrix.to_3x3() @ pose.bone.matrix_local.to_3x3().inverted() @ rig.inverted() @ seen

    def hand(self, bone):
        return (self.rig.matrix_world @ self.rig.pose.bones[bone].matrix).to_3x3().normalized()

    def edge(self):
        part, way, bone, agreed = self.item
        if self.far is None:
            grip = np.array(self.rig.matrix_world @ self.rig.pose.bones[bone].matrix.translation)
            self.far = int(np.linalg.norm(part.points - grip, axis=1).argmax())
        return (tuple((self._carrier(part) @ Vector(way)).normalized()), agreed and tuple(self.hand(bone) @ Vector(agreed)),
                tuple(part.points[self.far].tolist()))

    def edge_in_hand(self):
        """Where the edge points now in the hand's own axes: what the profile records once a person agreed."""
        _, _, bone, _ = self.item
        return bx.r(self.hand(bone).inverted() @ Vector(self.edge()[0]), 3)


def read_edge(text, rig):
    """`sword:-X=hand.R:0,0,1`: the part, its own edge axis, the bone that holds it, and the agreed direction there if any."""
    item, _, rest = text.partition("=")
    name, _, way = item.rpartition(":")
    bone, agreed = (rest, None) if rest in rig.pose.bones else (rest.rpartition(":")[0], rest.rpartition(":")[2])
    if bone not in rig.pose.bones:
        raise ValueError(f"edge {text!r}: {rig.name} has no bone {bone or rest!r}; write sword:-X=hand.R:0,0,1")
    return name, cm.direction(way), bone, cm.direction(agreed) if agreed else None


def read_limbs(texts, rig):
    limbs = {}
    for text in texts or []:
        name, _, bones = text.partition("=")
        chain = [bone for bone in bones.split(",") if bone]
        missing = [bone for bone in chain if bone not in rig.pose.bones]
        if not chain or missing:
            raise ValueError(f"limb {text!r}: " + (f"no bone {some(missing)}" if missing else "write name=bone,bone,bone"))
        limbs[name] = chain
    return limbs


def play(rig, action):
    """The clip alone on the rig, over the rest pose."""
    clip = bpy.data.actions.get(action)
    if not clip:
        raise ValueError(f"there is no action {action!r}: the file has {some(a.name for a in bpy.data.actions) or 'none'}")
    for pose in rig.pose.bones:
        pose.matrix_basis = Matrix.Identity(4)
    data = rig.animation_data_create()
    data.use_nla = False
    data.action = clip
    if data.action_slot is None:
        data.action_slot = next(iter(data.action_suitable_slots), None)
    if data.action_slot is None:
        raise ValueError(f"{action} does not move {rig.name}")
    return clip


def run(object, action, parts, items=None, feet=None, limbs=None, floor=None, move=None, edge=None, strike=None, frames=None,
        step=0.5, seconds=200.0, tol_m=0.005, slide_m=0.02, max_twist=60.0, jump_deg=15.0, jump_m=0.05, edge_deg=15.0):
    rig = bpy.data.objects.get(object)
    if not rig or rig.type != "ARMATURE":
        raise ValueError(f"there is no armature {object!r} in the scene")
    shown(rig)
    edge_item, *grip = read_edge(edge, rig) if edge else (None,)
    clip, scene = play(rig, action), bpy.context.scene
    first, last = frames or (round(v) for v in clip.frame_range)
    specs = [cm.part(text) for text in parts]
    plan = SimpleNamespace(
        parts=[name for name, _, _ in specs], items=items or [], feet=feet or [], limbs=read_limbs(limbs, rig), floor=floor,
        move=move or (0.0, 0.0), edge_item=edge_item, strike=strike, first=first, last=last, step=step,
        fps=scene.render.fps / scene.render.fps_base, seconds=seconds, tol_m=tol_m, slide_m=slide_m, max_twist=max_twist,
        jump_deg=jump_deg, jump_m=jump_m, edge_deg=edge_deg)
    cm.check(plan)
    source = Scene(rig, specs, plan, grip)
    answer = cm.measure(source, plan)
    if edge:
        source.at(first)
        answer["edge_in_hand"] = {"frame": first, "direction": source.edge_in_hand()}
    return {"ok": True, "clip": clip.name, "frames": [first, last], "step": step, "fps": round(plan.fps, 3),
            "parts": {part.name: len(part.tris) for part in source.parts.values()}, "not_moved_by_the_rig": source.ignored(),
            **answer}


if __name__ == "__main__":
    p = bx.parser(__doc__)
    p.add_argument("--object", required=True, help="the armature")
    p.add_argument("--action", required=True, help="the clip; one in each call")
    p.add_argument("--parts", nargs="+", required=True,
                   help="name=Object for a whole object, name=Object:bone,bone* for the surface those bones move (a star adds all "
                        "bones below). Name every part: both hands, head, body, limbs, feet, clothes, held items")
    p.add_argument("--items", nargs="+", default=None, help="the parts held in a hand")
    p.add_argument("--feet", nargs="+", default=None, help="the parts that stand on the floor, for foot slide")
    p.add_argument("--limbs", nargs="+", default=None, help="name=bone,bone,bone from the body outwards, for twist")
    p.add_argument("--floor", type=float, default=None, help="the floor's height in metres, usually 0")
    p.add_argument("--move", type=float, nargs=2, default=None,
                   help="metres a second along X and Y at which the game moves the character through a clip that walks on the spot")
    p.add_argument("--edge", default=None,
                   help="a held item's working edge as the profile records it, such as sword:-X=hand.R:0,0,1: the part, the edge in the "
                        "object's own axes, the bone that holds it and the agreed direction in that bone's axes. Without the direction the answer says where it points now")
    p.add_argument("--strike", type=int, nargs=2, default=None, help="first and last frame of the blow: the edge must lead there")
    p.add_argument("--frames", type=int, nargs=2, default=None, help="first and last frame; the whole clip when left out")
    p.add_argument("--step", type=float, default=0.5, help="frames between two looks; 0.5 sees half frames")
    p.add_argument("--seconds", type=float, default=200.0, help="stop looking after this long and say where")
    p.add_argument("--tol-m", type=float, default=0.005, help="metres under the floor, or deeper than at rest, that still pass")
    p.add_argument("--slide-m", type=float, default=0.02, help="metres a standing foot may drift")
    p.add_argument("--max-twist", type=float, default=60.0, help="degrees one bone may turn about its length: a place to look, not anatomy")
    p.add_argument("--jump-deg", type=float, default=15.0, help="degrees in one frame that can be a jump")
    p.add_argument("--jump-m", type=float, default=0.05, help="metres in one frame that can be a jump")
    p.add_argument("--edge-deg", type=float, default=15.0, help="degrees the edge may stray from the agreed direction")
    bx.cli(run, p)
