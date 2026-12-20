"""Trace assets/ket-cat-reference.jpg into separate animatable SVG paths.

Run:  python3 -I tools/trace_cat.py
Out:  assets/cat-parts.json   (path data per body part, shifted so the cat starts near 0,0)
      assets/ket-cat.svg      (static cat, neutral pose)
Needs numpy, opencv-python, scikit-image, Pillow.
"""
import json, os
import numpy as np, cv2
from PIL import Image
from skimage import measure

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "assets", "ket-cat-reference.jpg")
OX, OY = 190, 240          # shift so the viewBox starts at 0,0
VW, VH = 730, 590

img = np.array(Image.open(SRC).convert("RGB")).astype(np.float32)
H, W = img.shape[:2]
blue = cv2.GaussianBlur(img[:, :, 2], (0, 0), 1.2)      # body b~100, background b~24
lum = img.mean(axis=2)
yy, xx = np.mgrid[0:H, 0:W]


def smooth_path(poly, tol=0.5):
    """closed polyline (row,col) -> cubic bezier path (Catmull-Rom, sharp corners kept), shifted by OX,OY"""
    poly = measure.approximate_polygon(poly, tol)[:-1]
    pts = [(p[1] - OX, p[0] - OY) for p in poly]
    n = len(pts)

    def corner(i):
        a, b, c = pts[(i - 1) % n], pts[i], pts[(i + 1) % n]
        v1 = (b[0] - a[0], b[1] - a[1]); v2 = (c[0] - b[0], c[1] - b[1])
        l1 = (v1[0] ** 2 + v1[1] ** 2) ** .5; l2 = (v2[0] ** 2 + v2[1] ** 2) ** .5
        if l1 < 1e-6 or l2 < 1e-6:
            return False
        return (v1[0] * v2[0] + v1[1] * v2[1]) / (l1 * l2) < 0.45     # sharper than ~63 degrees

    d = f"M{pts[0][0]:.1f} {pts[0][1]:.1f}"
    for i in range(n):
        j = (i + 1) % n
        p0, p1, p2, p3 = pts[(i - 1) % n], pts[i], pts[j], pts[(i + 2) % n]
        c1 = p1 if corner(i) else (p1[0] + (p2[0] - p0[0]) / 6, p1[1] + (p2[1] - p0[1]) / 6)
        c2 = p2 if corner(j) else (p2[0] - (p3[0] - p1[0]) / 6, p2[1] - (p3[1] - p1[1]) / 6)
        d += f"C{c1[0]:.1f} {c1[1]:.1f} {c2[0]:.1f} {c2[1]:.1f} {p2[0]:.1f} {p2[1]:.1f}"
    return d + "Z"


def trace(field, level, min_len=12, pad=2):
    cs = measure.find_contours(np.pad(field, pad), level)
    return [c - pad for c in cs if len(c) >= min_len and np.allclose(c[0], c[-1])]


def area(c):
    return cv2.contourArea(c[:, ::-1].astype(np.float32))


# ---- full silhouette, eye/whisker holes filled ----
M = (cv2.GaussianBlur((blue > 62).astype(np.float32), (0, 0), 1.0) > 0.5).astype(np.uint8)
M = cv2.morphologyEx(M, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (9, 9)))
cnts, _ = cv2.findContours(M, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)
M = np.zeros_like(M); cv2.drawContours(M, cnts, -1, 1, -1)

# ---- split into parts by region cuts that sit on the natural body edge; appendages overlap into the body ----
inarms_y = (yy >= 515) & (yy <= 645)
cut_tail   = (xx >= 782) | ((xx >= 728) & (yy >= 640)) | ((xx >= 706) & (yy >= 692))
cut_armL   = (xx < 250) & inarms_y
cut_armR   = (xx >= 728) & inarms_y
cut_feet   = (yy >= 762) & ((xx < 430) | (xx > 548))
body_m = (M & ~(cut_tail | cut_armL | cut_armR | cut_feet)).astype(np.uint8)

zones = {
    "tail":  ((xx >= 782) | ((xx >= 690) & (yy >= 660))) & (yy >= 515),
    "armL":  (xx <= 275) & inarms_y,
    "armR":  (xx >= 715) & (xx < 782) & inarms_y,
    "footL": (yy >= 752) & (xx < 430),
    "footR": (yy >= 752) & (xx > 548),
}
parts = {}


def add(mask, name):
    f = cv2.GaussianBlur(mask.astype(np.float32), (0, 0), 1.6)
    cs = trace(f, 0.5)
    cs.sort(key=lambda c: -area(c))
    parts[name] = smooth_path(cs[0])


add(body_m, "body")
for k, z in zones.items():
    add((M & z).astype(np.uint8), k)

# ---- face: white blobs ----
white = (cv2.GaussianBlur(lum, (0, 0), 0.8) > 170).astype(np.uint8)
n, lab, stats, cent = cv2.connectedComponentsWithStats(white)
eyes, whiskers = [], []
for i in range(1, n):
    x, y, w, h, a = stats[i]
    if a < 60 or y < 300 or y > 600 or x < 230 or x > 720:
        continue
    cs = trace(cv2.GaussianBlur((lab == i).astype(np.float32), (0, 0), 0.8), 0.5)
    if not cs:
        continue
    if h > 38 and w < 50 and 380 < x < 580:
        (cx, cy), (ax, ay), _ = cv2.fitEllipse(cs[0][:, ::-1].astype(np.float32))
        eyes.append({"cx": round(cx - OX, 1), "cy": round(cy - OY, 1),
                     "rx": round(min(ax, ay) / 2, 1), "ry": round(max(ax, ay) / 2, 1)})
    else:
        whiskers.append({"d": smooth_path(cs[0], 0.4), "cx": round(float(cent[i][0]) - OX, 1),
                         "cy": round(float(cent[i][1]) - OY, 1), "side": "L" if cent[i][0] < 512 else "R"})
eyes.sort(key=lambda e: e["cx"])
whiskers.sort(key=lambda w: (w["side"], w["cy"]))

ys, xs = np.where(M > 0)
meta = {
    "viewBox": [0, 0, VW, VH],
    "bbox": [int(xs.min() - OX), int(ys.min() - OY), int(xs.max() - OX), int(ys.max() - OY)],
    "color": "#284064", "eye": "#f6f6f6", "spark": "#eecb7e",
    "pivots": {
        "armL": [280 - OX, 565 - OY], "armR": [715 - OX, 565 - OY],
        "footL": [385 - OX, 748 - OY], "footR": [592 - OX, 748 - OY],
        "tail": [705 - OX, 695 - OY],
        "ground": 818 - OY, "centerX": 487 - OX, "headTop": 254 - OY,
    },
}
json.dump({"meta": meta, "parts": parts, "eyes": eyes, "whiskers": whiskers},
          open(os.path.join(ROOT, "assets", "cat-parts.json"), "w"), indent=1)

svg = [f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {VW} {VH}">', '<g fill="#284064">']
for k in ["tail", "footL", "footR", "body", "armL", "armR"]:
    svg.append(f'<path d="{parts[k]}"/>')
svg.append('</g><g fill="#f6f6f6">')
for e in eyes:
    svg.append(f'<ellipse cx="{e["cx"]}" cy="{e["cy"]}" rx="{e["rx"]}" ry="{e["ry"]}"/>')
for w in whiskers:
    svg.append(f'<path d="{w["d"]}"/>')
svg.append("</g></svg>")
open(os.path.join(ROOT, "assets", "ket-cat.svg"), "w").write("\n".join(svg))
print("eyes", len(eyes), "whiskers", len(whiskers), "bbox", meta["bbox"])
