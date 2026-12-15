"""Set pictures side by side, reference or earlier version against render, and measure how far the outlines differ.

One row per pair: the first picture, the second, and both outlines on top of each other (red: only in
the first, blue: only in the second). Outlines are scaled to one height before they are compared, so
a wrong overall size does not show here.
"""
import os
import sys

import bpy
import numpy as np

sys.path.insert(0, os.path.dirname(__file__))
import _bpyx as bx  # noqa: E402

BANDS = 10          # horizontal slices whose widths are compared
GAP = 12            # pixels between pictures
PAPER = 0.16        # the sheet's grey
FULL_ALPHA = 0.999  # a picture with a lower alpha anywhere is cut out by its alpha
MIN_SUBJECT = 0.002  # a smaller share of the picture is no subject
MAX_SHARE = 0.98    # a larger one means the background was not told apart


def _load(path):
    """The picture as rows from the top, RGBA between 0 and 1."""
    image = bpy.data.images.load(path, check_existing=False)
    try:
        width, height = image.size
        if not width or not height:
            raise ValueError(f"{os.path.basename(path)} is not a picture Blender reads")
        data = np.empty(width * height * 4, dtype=np.float32)
        image.pixels.foreach_get(data)
    finally:
        bpy.data.images.remove(image)
    return np.clip(data.reshape(height, width, 4)[::-1], 0, 1)


def _mask(picture, tolerance):
    """What is subject: opaque pixels, or those unlike the colour along the picture's edge."""
    alpha = picture[..., 3]
    if alpha.min() < FULL_ALPHA:
        return alpha > 0.5
    rgb = picture[..., :3]
    edge = np.concatenate([rgb[0], rgb[-1], rgb[:, 0], rgb[:, -1]])
    return np.abs(rgb - np.median(edge, axis=0)).max(axis=2) > tolerance / 255


def _scaled(picture, height):
    """Nearest pixel scaling: enough for a sheet, and a mask stays a mask."""
    source_height, source_width = picture.shape[:2]
    width = max(1, round(source_width * height / source_height))
    rows = (np.arange(height) * source_height // height).astype(int)
    columns = (np.arange(width) * source_width // width).astype(int)
    return picture[rows][:, columns]


def _cropped(mask):
    rows, columns = np.where(mask.any(axis=1))[0], np.where(mask.any(axis=0))[0]
    return mask[rows[0]:rows[-1] + 1, columns[0]:columns[-1] + 1]


def _widened(mask, width):
    """The mask centred in a frame of this width."""
    left = (width - mask.shape[1]) // 2
    framed = np.zeros((mask.shape[0], width), dtype=bool)
    framed[:, left:left + mask.shape[1]] = mask
    return framed


def _band_widths(mask):
    """Each slice's widest row, as a share of the subject's height."""
    return [float(band.sum(axis=1).max()) / mask.shape[0] for band in np.array_split(mask, BANDS)]


def _measured(first, second, height, tolerance):
    """The outlines' agreement, and both drawn over each other; None when a subject was not found."""
    masks = [_mask(first, tolerance), _mask(second, tolerance)]
    if any(not MIN_SUBJECT < mask.mean() < MAX_SHARE for mask in masks):
        return None, None
    a, b = (_scaled(_cropped(mask), height) for mask in masks)
    aspects = [a.shape[1] / height, b.shape[1] / height]
    width = max(a.shape[1], b.shape[1])
    a, b = _widened(a, width), _widened(b, width)
    overlay = np.full((height, width, 4), PAPER, dtype=np.float32)
    overlay[a & b, :3] = 0.75
    overlay[a & ~b, :3] = (0.9, 0.25, 0.2)
    overlay[b & ~a, :3] = (0.25, 0.5, 0.95)
    widths = [second - first for first, second in zip(_band_widths(a), _band_widths(b))]
    return {
        "iou": round(float((a & b).sum() / (a | b).sum()), 4),
        "aspect": [round(x, 4) for x in aspects],
        "band_width_diff_top_to_bottom": [round(x, 4) for x in widths],
    }, overlay


def _sheet(rows, height):
    width = max(sum(cell.shape[1] + GAP for cell in row) for row in rows) + GAP
    sheet = np.full((len(rows) * (height + GAP) + GAP, width, 4), PAPER, dtype=np.float32)
    for index, row in enumerate(rows):
        top, left = GAP + index * (height + GAP), GAP
        for cell in row:
            alpha = cell[..., 3:4]
            spot = sheet[top:top + height, left:left + cell.shape[1]]
            spot[..., :3] = cell[..., :3] * alpha + spot[..., :3] * (1 - alpha)
            left += cell.shape[1] + GAP
    sheet[..., 3] = 1
    return sheet


def _save(sheet, path):
    height, width = sheet.shape[:2]
    image = bpy.data.images.new("comparison", width, height, alpha=False)
    image.pixels.foreach_set(sheet[::-1].ravel())
    image.filepath_raw = path
    image.file_format = "PNG"
    image.save()


def run(first, second, out, px=512, tolerance=40):
    if len(first) != len(second):
        raise ValueError(f"{len(first)} first pictures need as many second ones, not {len(second)}")
    rows, pairs = [], []
    for left, right in zip(first, second):
        pictures = [_load(left), _load(right)]
        measured, overlay = _measured(*pictures, px, tolerance)
        overlays = [] if overlay is None else [overlay]
        for mask in overlays:
            mask[..., 3] = 1
        rows.append([_scaled(picture, px) for picture in pictures] + overlays)
        pairs.append({"first": os.path.basename(left), "second": os.path.basename(right),
                      **(measured or {"note": "no subject told apart from its background: use pictures with a clear "
                                              "alpha or a plain background, or another tolerance"})})
    _save(_sheet(rows, px), out)
    return {"ok": True, "sheet": out, "pairs": pairs}


if __name__ == "__main__":
    p = bx.parser(__doc__)
    p.add_argument("--first", nargs="+", required=True, help="reference pictures, or the renders of the version before")
    p.add_argument("--second", nargs="+", required=True, help="the renders to judge, from the same angles and in the same order")
    p.add_argument("--out", required=True)
    p.add_argument("--px", type=int, default=512, help="height of each picture on the sheet")
    p.add_argument("--tolerance", type=int, default=40, help="0-255: how far from the edge colour a pixel counts as subject")
    bx.cli(run, p)
