# Template: an asset's production log

Copy everything below the line into `docs/art/production/<asset>.md` in the game. Add an entry for every
attempt, failed ones included, newest first. The entry shown belongs to an invented example.

---

# Wooden chest

**Now:** the materials stage. Newest version: `assets/src/chest/chest-v003.blend`.
**Next step:** bake the lid again with a larger extrusion, then compare with v003.
**Open defects:** a dark line along the lid's front edge.
**Approved by the person:** shape, at v002.

## v003: first bake

- From: `chest-v002.blend`, sha256 `5b0c…`
- Job: `1f0e…` · `skills/bake_maps` · `{"low": "Chest", "high": ["Chest_high"], "res": 1024}`
- Tried: normal and AO from the detailed mesh
- Seen: pictures from the front, left and above. The boards read well; a dark line on the lid's front edge
- Checks: `qa_check` passed on `Chest`. Not checked: the inside, the open pose
- Result: kept, one defect open
