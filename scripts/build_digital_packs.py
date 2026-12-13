#!/usr/bin/env python3
"""Build the 12 December 2026 DTC digital packs for alanwoodyard.photo.

Standalone Python 3.10+ script. The standard library is enough: no installs.

One look specification drives both the Adobe Camera Raw / Lightroom ``.xmp``
preset and the matching ``.cube`` LUT, so the desktop preset and the 3D LUT
stay on the same grade. Grain, clarity, and texture are spatial, so they are
written into the ``.xmp`` only.

The complete bundle leaves ``mobile_reference_dng/`` as a drop slot for ten
exported reference ``.dng`` files. The monochrome kit writes
``mobile_reference_dng/README_DROP_DNG_HERE.txt`` into
``AW_Monochrome_Grain_Kit_v1.zip`` as the drop slot for four reference
``.dng`` files. Drop those four files in ``monochrome_reference_dng/``.
This script never creates or deletes DNG files. Re-run it after the exports
are in place and it will pack whatever expected names are already there.

Output (default): ``dist/digital_packs/``
"""

from __future__ import annotations

import argparse
import hashlib
import math
import sys
import uuid
import zipfile
import xml.etree.ElementTree as ET
from dataclasses import dataclass
from pathlib import Path

LUT_SIZE = 33
LUT_SAMPLES = LUT_SIZE ** 3  # 35,937
SIGNATURE_GROUP = "AW Signature v1"
MONO_GROUP = "AW Monochrome Grain v1"
RELEASE_LABEL = "12 December 2026"
ZIP_STAMP = (2026, 12, 12, 12, 0, 0)

XMP_NS = "adobe:ns:meta/"
RDF_NS = "http://www.w3.org/1999/02/22-rdf-syntax-ns#"
CRS_NS = "http://ns.adobe.com/camera-raw-settings/1.0/"
XML_NS = "http://www.w3.org/XML/1998/namespace"

HUE_NAMES = ("Red", "Orange", "Yellow", "Green", "Aqua", "Blue", "Purple", "Magenta")
HUE_CENTERS = (0.0, 30.0, 60.0, 120.0, 180.0, 240.0, 270.0, 300.0)
REC709 = (0.2126, 0.7152, 0.0722)

DESKTOP_ZIP = "AW_Signature_Desktop_XMP_v1.zip"
COMPLETE_ZIP = "AW_Signature_Complete_Bundle_v1.zip"
MONO_ZIP = "AW_Monochrome_Grain_Kit_v1.zip"
GUIDE_NAME = "AW_QuickStart_Calibration_Guide.pdf"

ET.register_namespace("x", XMP_NS)
ET.register_namespace("rdf", RDF_NS)
ET.register_namespace("crs", CRS_NS)

if LUT_SAMPLES != 35937:
    raise RuntimeError("LUT grid is no longer 33^3.")


# ---------------------------------------------------------------------------
# Look specification
# ---------------------------------------------------------------------------

Curve = tuple[tuple[int, int], ...]
IDENTITY: Curve = ((0, 0), (255, 255))


@dataclass(frozen=True, slots=True)
class Look:
    stem: str
    title: str
    group: str
    blurb: str
    mono: bool
    temperature: int
    tint: int
    exposure: float
    contrast: int
    highlights: int
    shadows: int
    whites: int
    blacks: int
    texture: int
    clarity: int
    dehaze: int
    vibrance: int
    saturation: int
    hsl: tuple[tuple[int, int, int], ...]
    grain_amount: int
    grain_size: int
    grain_frequency: int
    curve: Curve
    curve_r: Curve = IDENTITY
    curve_g: Curve = IDENTITY
    curve_b: Curve = IDENTITY
    shadow_hue: int = 0
    shadow_sat: int = 0
    highlight_hue: int = 0
    highlight_sat: int = 0
    grade_balance: int = 0
    gray_mix: tuple[int, int, int, int, int, int, int, int] = (0, 0, 0, 0, 0, 0, 0, 0)
    shoulder: float = 0.35

    def __post_init__(self) -> None:
        if len(self.hsl) != 8:
            raise ValueError(f"{self.stem}: expected 8 HSL triplets")
        if len(self.gray_mix) != 8:
            raise ValueError(f"{self.stem}: expected 8 gray-mixer values")
        _require_curve(self.stem, "master", self.curve, filmic=True)
        for name, curve in (
            ("red", self.curve_r),
            ("green", self.curve_g),
            ("blue", self.curve_b),
        ):
            _require_curve(self.stem, name, curve, filmic=False)
        for label, value, lo, hi in (
            ("temperature", self.temperature, 2000, 50000),
            ("tint", self.tint, -150, 150),
            ("contrast", self.contrast, -100, 100),
            ("highlights", self.highlights, -100, 100),
            ("shadows", self.shadows, -100, 100),
            ("whites", self.whites, -100, 100),
            ("blacks", self.blacks, -100, 100),
            ("texture", self.texture, -100, 100),
            ("clarity", self.clarity, -100, 100),
            ("dehaze", self.dehaze, -100, 100),
            ("vibrance", self.vibrance, -100, 100),
            ("saturation", self.saturation, -100, 100),
            ("grain amount", self.grain_amount, 0, 100),
            ("grain size", self.grain_size, 0, 100),
            ("grain frequency", self.grain_frequency, 0, 100),
            ("shadow hue", self.shadow_hue, 0, 360),
            ("shadow sat", self.shadow_sat, 0, 100),
            ("highlight hue", self.highlight_hue, 0, 360),
            ("highlight sat", self.highlight_sat, 0, 100),
            ("grade balance", self.grade_balance, -100, 100),
        ):
            if not lo <= value <= hi:
                raise ValueError(f"{self.stem}: {label} {value} outside {lo}..{hi}")
        if not -4.0 <= self.exposure <= 4.0:
            raise ValueError(f"{self.stem}: exposure out of range")
        if not 0.0 < self.shoulder <= 1.0:
            raise ValueError(f"{self.stem}: shoulder strength out of range")
        for triple in self.hsl:
            if len(triple) != 3 or any(not -100 <= part <= 100 for part in triple):
                raise ValueError(f"{self.stem}: HSL value out of range {triple}")
        if any(not -100 <= part <= 100 for part in self.gray_mix):
            raise ValueError(f"{self.stem}: gray mixer out of range")


def _require_curve(stem: str, name: str, points: Curve, *, filmic: bool) -> None:
    if len(points) < 2:
        raise ValueError(f"{stem} {name} curve needs at least two points")
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    if any(xs[i] >= xs[i + 1] for i in range(len(xs) - 1)):
        raise ValueError(f"{stem} {name} curve: x must strictly increase")
    if any(ys[i] > ys[i + 1] for i in range(len(ys) - 1)):
        raise ValueError(f"{stem} {name} curve: y must be non-decreasing")
    if any(not 0 <= value <= 255 for value in xs + ys):
        raise ValueError(f"{stem} {name} curve: points must stay in 0..255")
    slopes = [
        (ys[i + 1] - ys[i]) / (xs[i + 1] - xs[i]) for i in range(len(xs) - 1)
    ]
    if len(slopes) >= 2 and slopes[-1] > slopes[-2] + 1e-9:
        raise ValueError(f"{stem} {name} curve: highlight segment gets steeper")
    if filmic:
        if slopes[-1] >= slopes[-2] * 0.92:
            raise ValueError(
                f"{stem} master curve: highlight roll-off is too weak "
                f"({slopes[-1]:.3f} vs {slopes[-2]:.3f})"
            )
        mid = slopes[len(slopes) // 2]
        if slopes[0] >= mid:
            raise ValueError(f"{stem} master curve: missing a shadow toe")


def signature_looks() -> list[Look]:
    """Ten coastal signature grades. Names 02-09 follow the published catalog."""
    return [
        Look(
            stem="01_Coastal_Daylight",
            title="01 Coastal Daylight",
            group=SIGNATURE_GROUP,
            blurb="Open daylight for docks and water. Cool-neutral, held highlights, fine grain.",
            mono=False,
            temperature=5600,
            tint=4,
            exposure=0.15,
            contrast=12,
            highlights=-28,
            shadows=22,
            whites=10,
            blacks=-8,
            texture=4,
            clarity=6,
            dehaze=4,
            vibrance=12,
            saturation=-4,
            hsl=(
                (0, -6, 0),
                (-4, -8, 2),
                (-2, -4, 0),
                (8, -10, -4),
                (6, 8, 2),
                (4, 10, 0),
                (0, -4, 0),
                (0, -6, 0),
            ),
            grain_amount=8,
            grain_size=22,
            grain_frequency=55,
            curve=((0, 2), (28, 18), (72, 68), (128, 134), (188, 196), (226, 224), (255, 242)),
            shadow_hue=205,
            shadow_sat=8,
            highlight_hue=42,
            highlight_sat=10,
            shoulder=0.34,
        ),
        Look(
            stem="02_Gulf_Haze",
            title="02 Gulf Haze",
            group=SIGNATURE_GROUP,
            blurb="Lifted, low-contrast gulf light. Cyan haze, soft shoulder, light grain.",
            mono=False,
            temperature=6300,
            tint=-8,
            exposure=0.20,
            contrast=-18,
            highlights=-42,
            shadows=38,
            whites=-8,
            blacks=14,
            texture=-6,
            clarity=-12,
            dehaze=-10,
            vibrance=-4,
            saturation=-14,
            hsl=(
                (0, -12, 4),
                (0, -14, 6),
                (4, -16, 4),
                (10, -18, 2),
                (-8, -6, 6),
                (-6, -4, 4),
                (0, -10, 2),
                (0, -8, 2),
            ),
            grain_amount=12,
            grain_size=34,
            grain_frequency=42,
            curve=((0, 16), (40, 38), (96, 92), (150, 148), (200, 186), (230, 208), (255, 222)),
            shadow_hue=190,
            shadow_sat=12,
            highlight_hue=200,
            highlight_sat=8,
            grade_balance=8,
            shoulder=0.48,
        ),
        Look(
            stem="03_Morning_Magenta",
            title="03 Morning Magenta",
            group=SIGNATURE_GROUP,
            blurb="Warm highlights and magenta shadows, the morning-in-magenta grade.",
            mono=False,
            temperature=6100,
            tint=16,
            exposure=0.10,
            contrast=10,
            highlights=-18,
            shadows=16,
            whites=6,
            blacks=-6,
            texture=2,
            clarity=4,
            dehaze=0,
            vibrance=18,
            saturation=-2,
            hsl=(
                (8, 12, 2),
                (4, 4, 0),
                (-6, -8, 0),
                (12, -18, -4),
                (0, -8, 0),
                (-4, -6, -2),
                (6, 10, 2),
                (-4, 22, 6),
            ),
            grain_amount=10,
            grain_size=28,
            grain_frequency=48,
            curve=((0, 4), (30, 22), (70, 64), (128, 138), (186, 198), (224, 224), (255, 240)),
            curve_r=((0, 4), (128, 132), (255, 248)),
            curve_g=((0, 0), (128, 124), (255, 242)),
            shadow_hue=326,
            shadow_sat=20,
            highlight_hue=38,
            highlight_sat=14,
            grade_balance=-5,
            shoulder=0.36,
        ),
        Look(
            stem="04_Golden_Pond",
            title="04 Golden Pond",
            group=SIGNATURE_GROUP,
            blurb="Amber hour on the pond. Teal water in the shadows, gold in the highlights.",
            mono=False,
            temperature=7350,
            tint=10,
            exposure=0.20,
            contrast=16,
            highlights=-32,
            shadows=12,
            whites=14,
            blacks=-12,
            texture=6,
            clarity=10,
            dehaze=6,
            vibrance=14,
            saturation=4,
            hsl=(
                (-6, 8, 2),
                (-8, 16, 4),
                (-6, 18, 6),
                (8, -12, -2),
                (10, 14, -4),
                (12, 8, -6),
                (0, -4, 0),
                (-4, -6, 0),
            ),
            grain_amount=6,
            grain_size=20,
            grain_frequency=58,
            curve=((0, 0), (26, 14), (64, 52), (120, 132), (176, 196), (220, 228), (255, 242)),
            curve_r=((0, 2), (128, 136), (255, 246)),
            curve_b=((0, 8), (180, 168), (255, 230)),
            shadow_hue=186,
            shadow_sat=16,
            highlight_hue=40,
            highlight_sat=24,
            grade_balance=10,
            shoulder=0.30,
        ),
        Look(
            stem="05_Lakeshore_Blue",
            title="05 Lakeshore Blue",
            group=SIGNATURE_GROUP,
            blurb="Cool water grade. Blues and aquas carry the picture; greens stay quiet.",
            mono=False,
            temperature=4900,
            tint=-6,
            exposure=0.05,
            contrast=12,
            highlights=-24,
            shadows=8,
            whites=4,
            blacks=-10,
            texture=4,
            clarity=8,
            dehaze=8,
            vibrance=8,
            saturation=-8,
            hsl=(
                (0, -10, -2),
                (2, -12, -2),
                (6, -14, -4),
                (4, -8, -6),
                (-6, 12, 2),
                (-8, 20, -6),
                (4, 4, -2),
                (0, -8, 0),
            ),
            grain_amount=8,
            grain_size=24,
            grain_frequency=52,
            curve=((0, 2), (32, 20), (74, 66), (130, 136), (188, 192), (226, 220), (255, 234)),
            shadow_hue=215,
            shadow_sat=18,
            highlight_hue=205,
            highlight_sat=8,
            shoulder=0.34,
        ),
        Look(
            stem="06_Twilight_Boardwalk",
            title="06 Twilight Boardwalk",
            group=SIGNATURE_GROUP,
            blurb="Blue-hour boardwalk. Deep shadows, warm practical lights in the highlights.",
            mono=False,
            temperature=4600,
            tint=6,
            exposure=-0.10,
            contrast=20,
            highlights=-16,
            shadows=-8,
            whites=4,
            blacks=-18,
            texture=8,
            clarity=12,
            dehaze=4,
            vibrance=10,
            saturation=-6,
            hsl=(
                (-4, 6, -4),
                (-10, 16, 2),
                (-4, 4, -2),
                (6, -14, -8),
                (0, 4, -6),
                (6, 14, -10),
                (4, 10, -4),
                (2, 4, -2),
            ),
            grain_amount=15,
            grain_size=30,
            grain_frequency=46,
            curve=((0, 0), (28, 12), (68, 48), (124, 128), (180, 176), (220, 206), (255, 224)),
            curve_b=((0, 0), (100, 110), (255, 236)),
            shadow_hue=228,
            shadow_sat=22,
            highlight_hue=32,
            highlight_sat=18,
            grade_balance=5,
            shoulder=0.40,
        ),
        Look(
            stem="07_Moody_Dock",
            title="07 Moody Dock",
            group=SIGNATURE_GROUP,
            blurb="Crushed toe and a held shoulder for the dark dock pictures. Muted color.",
            mono=False,
            temperature=5100,
            tint=-2,
            exposure=-0.20,
            contrast=26,
            highlights=-22,
            shadows=-20,
            whites=-6,
            blacks=-28,
            texture=10,
            clarity=16,
            dehaze=12,
            vibrance=-6,
            saturation=-16,
            hsl=(
                (0, -12, -6),
                (0, -10, -4),
                (4, -16, -6),
                (6, -12, -8),
                (-4, -4, -6),
                (4, 4, -12),
                (0, -6, -4),
                (0, -8, -4),
            ),
            grain_amount=20,
            grain_size=32,
            grain_frequency=44,
            curve=((0, 0), (36, 10), (80, 48), (128, 120), (184, 176), (222, 202), (255, 218)),
            shadow_hue=215,
            shadow_sat=14,
            highlight_hue=40,
            highlight_sat=6,
            grade_balance=-10,
            shoulder=0.42,
        ),
        Look(
            stem="08_Warm_Shadow",
            title="08 Warm Shadow",
            group=SIGNATURE_GROUP,
            blurb="Open, warm shadows and a gentle print shoulder. Film-paper color.",
            mono=False,
            temperature=6550,
            tint=12,
            exposure=0.25,
            contrast=-4,
            highlights=-30,
            shadows=42,
            whites=4,
            blacks=10,
            texture=-4,
            clarity=-6,
            dehaze=-4,
            vibrance=6,
            saturation=-4,
            hsl=(
                (-4, 6, 6),
                (-6, 10, 8),
                (-4, 6, 4),
                (4, -10, 2),
                (0, -8, 2),
                (4, -10, 4),
                (0, -4, 2),
                (-2, 4, 4),
            ),
            grain_amount=12,
            grain_size=34,
            grain_frequency=40,
            curve=((0, 10), (34, 32), (80, 78), (136, 142), (190, 196), (226, 220), (255, 236)),
            shadow_hue=28,
            shadow_sat=20,
            highlight_hue=42,
            highlight_sat=12,
            grade_balance=-15,
            shoulder=0.36,
        ),
        Look(
            stem="09_Faded_Emulsion",
            title="09 Faded Emulsion",
            group=SIGNATURE_GROUP,
            blurb="Lifted blacks, rolled whites, and a green-magenta fade. Heavier grain.",
            mono=False,
            temperature=5750,
            tint=8,
            exposure=0.10,
            contrast=-22,
            highlights=-12,
            shadows=28,
            whites=-10,
            blacks=20,
            texture=0,
            clarity=-8,
            dehaze=-6,
            vibrance=-2,
            saturation=-18,
            hsl=(
                (6, -8, 4),
                (4, -10, 4),
                (8, -12, 2),
                (18, -16, 0),
                (-6, -8, 2),
                (-4, -10, 2),
                (6, 6, 2),
                (4, 12, 4),
            ),
            grain_amount=30,
            grain_size=42,
            grain_frequency=34,
            curve=((0, 22), (40, 42), (90, 86), (150, 140), (200, 180), (228, 206), (255, 228)),
            curve_g=((0, 2), (220, 214), (255, 240)),
            shadow_hue=300,
            shadow_sat=12,
            highlight_hue=70,
            highlight_sat=14,
            shoulder=0.50,
        ),
        Look(
            stem="10_Darkroom_Soft_Grain",
            title="10 Darkroom Soft Grain",
            group=SIGNATURE_GROUP,
            blurb="Quiet print curve and coarse, soft grain. The darkroom closer.",
            mono=False,
            temperature=5450,
            tint=3,
            exposure=0.05,
            contrast=8,
            highlights=-20,
            shadows=10,
            whites=2,
            blacks=-8,
            texture=8,
            clarity=-4,
            dehaze=0,
            vibrance=0,
            saturation=-10,
            hsl=(
                (-2, -6, 0),
                (-4, -4, 2),
                (-2, -8, 0),
                (4, -10, -2),
                (0, -6, 0),
                (2, -8, -2),
                (0, -4, 0),
                (0, -2, 0),
            ),
            grain_amount=38,
            grain_size=48,
            grain_frequency=32,
            curve=((0, 6), (32, 22), (72, 64), (128, 132), (186, 188), (224, 214), (255, 232)),
            shadow_hue=32,
            shadow_sat=8,
            highlight_hue=44,
            highlight_sat=8,
            shoulder=0.46,
        ),
    ]


def monochrome_looks() -> list[Look]:
    """Four order-bump black-and-white treatments."""
    return [
        Look(
            stem="01_Silver_Gelatin",
            title="01 Silver Gelatin",
            group=MONO_GROUP,
            blurb="Neutral silver-gelatin print. Moderate contrast, fine grain.",
            mono=True,
            temperature=5500,
            tint=0,
            exposure=0.05,
            contrast=22,
            highlights=-18,
            shadows=8,
            whites=6,
            blacks=-16,
            texture=10,
            clarity=8,
            dehaze=0,
            vibrance=0,
            saturation=0,
            hsl=tuple((0, 0, 0) for _ in range(8)),
            grain_amount=24,
            grain_size=26,
            grain_frequency=52,
            curve=((0, 0), (24, 12), (64, 48), (128, 138), (188, 204), (224, 228), (255, 242)),
            gray_mix=(18, 10, 0, -8, -12, 6, 0, 4),
            shoulder=0.32,
        ),
        Look(
            stem="02_Warm_Selenium",
            title="02 Warm Selenium",
            group=MONO_GROUP,
            blurb="Warm selenium tone. Softer blacks, mid grain, darker skies.",
            mono=True,
            temperature=6200,
            tint=8,
            exposure=0.10,
            contrast=12,
            highlights=-16,
            shadows=18,
            whites=0,
            blacks=4,
            texture=4,
            clarity=2,
            dehaze=-2,
            vibrance=0,
            saturation=0,
            hsl=tuple((0, 0, 0) for _ in range(8)),
            grain_amount=20,
            grain_size=34,
            grain_frequency=44,
            curve=((0, 8), (32, 26), (76, 70), (132, 134), (188, 186), (226, 214), (255, 232)),
            shadow_hue=32,
            shadow_sat=22,
            highlight_hue=40,
            highlight_sat=16,
            gray_mix=(28, 16, 6, -16, -8, -18, -4, 8),
            shoulder=0.38,
        ),
        Look(
            stem="03_Cool_Platinum",
            title="03 Cool Platinum",
            group=MONO_GROUP,
            blurb="High-key platinum. Cool paper tone and very fine grain.",
            mono=True,
            temperature=4800,
            tint=-6,
            exposure=0.35,
            contrast=-6,
            highlights=-28,
            shadows=24,
            whites=8,
            blacks=12,
            texture=-4,
            clarity=-6,
            dehaze=2,
            vibrance=0,
            saturation=0,
            hsl=tuple((0, 0, 0) for _ in range(8)),
            grain_amount=12,
            grain_size=16,
            grain_frequency=62,
            curve=((0, 14), (28, 36), (72, 84), (128, 148), (184, 196), (222, 220), (255, 236)),
            shadow_hue=208,
            shadow_sat=14,
            highlight_hue=200,
            highlight_sat=10,
            grade_balance=5,
            gray_mix=(-8, -4, -6, -4, 12, 22, 6, -6),
            shoulder=0.28,
        ),
        Look(
            stem="04_Push_Process_Grain",
            title="04 Push Process Grain",
            group=MONO_GROUP,
            blurb="Pushed contrast and heavy grain. The hard monochrome option.",
            mono=True,
            temperature=5300,
            tint=2,
            exposure=-0.05,
            contrast=38,
            highlights=-12,
            shadows=-18,
            whites=4,
            blacks=-32,
            texture=16,
            clarity=20,
            dehaze=6,
            vibrance=0,
            saturation=0,
            hsl=tuple((0, 0, 0) for _ in range(8)),
            grain_amount=58,
            grain_size=42,
            grain_frequency=34,
            curve=((0, 0), (40, 8), (84, 52), (128, 140), (176, 200), (220, 228), (255, 240)),
            shadow_hue=220,
            shadow_sat=10,
            highlight_hue=30,
            highlight_sat=6,
            grade_balance=-5,
            gray_mix=(12, 6, -10, -22, -6, 16, 8, 4),
            shoulder=0.30,
        ),
    ]


# ---------------------------------------------------------------------------
# Shared color math (LUT)
# ---------------------------------------------------------------------------


def clamp(value: float, lo: float = 0.0, hi: float = 1.0) -> float:
    return lo if value < lo else hi if value > hi else value


def smoothstep(edge0: float, edge1: float, value: float) -> float:
    if edge0 == edge1:
        return 0.0 if value < edge0 else 1.0
    t = clamp((value - edge0) / (edge1 - edge0))
    return t * t * (3.0 - 2.0 * t)


def luma(rgb: tuple[float, float, float]) -> float:
    return REC709[0] * rgb[0] + REC709[1] * rgb[1] + REC709[2] * rgb[2]


def monotone_tangents(points: Curve) -> list[float]:
    """Fritsch-Carlson tangents. The interpolant stays monotone."""
    count = len(points)
    if count == 2:
        slope = (points[1][1] - points[0][1]) / (points[1][0] - points[0][0])
        return [slope, slope]
    secant = [
        (points[i + 1][1] - points[i][1]) / (points[i + 1][0] - points[i][0])
        for i in range(count - 1)
    ]
    tangent = [0.0] * count
    tangent[0] = secant[0]
    tangent[-1] = secant[-1]
    for i in range(1, count - 1):
        if secant[i - 1] == 0.0 or secant[i] == 0.0 or secant[i - 1] * secant[i] < 0.0:
            tangent[i] = 0.0
        else:
            tangent[i] = (secant[i - 1] + secant[i]) / 2.0
    for i in range(count - 1):
        if secant[i] == 0.0:
            tangent[i] = 0.0
            tangent[i + 1] = 0.0
            continue
        a = tangent[i] / secant[i]
        b = tangent[i + 1] / secant[i]
        hyp = a * a + b * b
        if hyp > 9.0:
            scale = 3.0 / math.sqrt(hyp)
            tangent[i] = scale * a * secant[i]
            tangent[i + 1] = scale * b * secant[i]
    return tangent


def _hermite(x: float, x0: float, x1: float, y0: float, y1: float, m0: float, m1: float) -> float:
    span = x1 - x0
    t = (x - x0) / span
    t2 = t * t
    t3 = t2 * t
    return (
        (2.0 * t3 - 3.0 * t2 + 1.0) * y0
        + (t3 - 2.0 * t2 + t) * span * m0
        + (-2.0 * t3 + 3.0 * t2) * y1
        + (t3 - t2) * span * m1
    )


class CurveEval:
    def __init__(self, points: Curve) -> None:
        self.points = points
        self.tangents = monotone_tangents(points)

    def eval_unit(self, x_unit: float) -> float:
        """Evaluate the 0..255 curve. Values above 1 decay along the end slope."""
        x = x_unit * 255.0
        points = self.points
        tangents = self.tangents
        if x <= points[0][0]:
            y = points[0][1] + (x - points[0][0]) * tangents[0]
        elif x >= points[-1][0]:
            end_x, end_y = points[-1]
            slope = max(0.0, tangents[-1])
            extra = x - end_x
            scale = 48.0
            y = end_y + slope * scale * (1.0 - math.exp(-extra / scale))
        else:
            y = points[-1][1]
            for i in range(len(points) - 1):
                if x <= points[i + 1][0]:
                    y = _hermite(
                        x,
                        points[i][0],
                        points[i + 1][0],
                        points[i][1],
                        points[i + 1][1],
                        tangents[i],
                        tangents[i + 1],
                    )
                    break
        return clamp(y / 255.0)


def soft_knee(y: float, knee: float = 0.82) -> float:
    """Compress exposure headroom into 0..1 with a continuous shoulder."""
    if y <= 0.0:
        return 0.0
    if y <= knee:
        return y
    span = 1.0 - knee
    return knee + span * (1.0 - math.exp(-(y - knee) / span))


def soft_contrast(x: float, slider: int) -> float:
    """Endpoint-preserving contrast. Derivative stays positive for this gain."""
    amount = max(-1.0, min(1.0, slider / 100.0)) * 1.15
    if amount == 0.0:
        return x
    return clamp(x + amount * (x - 0.5) * x * (1.0 - x) * 4.0)


def filmic_shoulder(x: float, strength: float, knee: float = 0.74) -> float:
    """C1 highlight roll-off. Slope is 1 at the knee and 0 at white.

    The knee sits high so midtones keep the look's own curve. Only the top
    of the range is eased, which keeps highlight separation instead of parking
    every bright value on one plateau.
    """
    if x <= knee:
        return clamp(x)
    span = 1.0 - knee
    t = (x - knee) / span
    compressed = span * (1.0 - 0.32 * strength)
    t2 = t * t
    t3 = t2 * t
    # Hermite from (0, slope=span) to (compressed, slope=0), relative to the knee.
    h = (t3 - 2.0 * t2 + t) * span + (-2.0 * t3 + 3.0 * t2) * compressed
    return clamp(knee + h)


def white_balance(rgb: tuple[float, float, float], look: Look) -> tuple[float, float, float]:
    warm = (look.temperature - 5500) / 1000.0
    tint = look.tint / 10.0
    r = rgb[0] * (1.0 + 0.055 * warm + 0.018 * tint)
    g = rgb[1] * (1.0 - 0.012 * warm - 0.030 * tint)
    b = rgb[2] * (1.0 - 0.055 * warm + 0.018 * tint)
    return r, g, b


def tone_channel(x: float, look: Look, master: CurveEval, channel: CurveEval) -> float:
    gained = x * (2.0 ** look.exposure)
    y = soft_knee(gained)
    y = soft_contrast(y, look.contrast)
    y = master.eval_unit(y)
    y = channel.eval_unit(y)
    return y


def rgb_to_hsv(r: float, g: float, b: float) -> tuple[float, float, float]:
    peak = max(r, g, b)
    floor = min(r, g, b)
    delta = peak - floor
    if delta <= 1e-8 or peak <= 1e-8:
        return 0.0, 0.0, peak
    if peak == r:
        hue = 60.0 * (((g - b) / delta) % 6.0)
    elif peak == g:
        hue = 60.0 * (((b - r) / delta) + 2.0)
    else:
        hue = 60.0 * (((r - g) / delta) + 4.0)
    return hue % 360.0, delta / peak, peak


def hsv_to_rgb(h: float, s: float, v: float) -> tuple[float, float, float]:
    h = h % 360.0
    c = v * s
    m = v - c
    sector = h / 60.0
    x = c * (1.0 - abs(sector % 2.0 - 1.0))
    idx = int(sector) % 6
    table = (
        (c, x, 0.0),
        (x, c, 0.0),
        (0.0, c, x),
        (0.0, x, c),
        (x, 0.0, c),
        (c, 0.0, x),
    )
    rr, gg, bb = table[idx]
    return rr + m, gg + m, bb + m


def apply_hsl(
    rgb: tuple[float, float, float], hsl: tuple[tuple[int, int, int], ...]
) -> tuple[float, float, float]:
    hue, sat, val = rgb_to_hsv(*rgb)
    if sat < 1e-4:
        return rgb
    hue_shift = 0.0
    sat_mul = 0.0
    lum_add = 0.0
    weight = 0.0
    for (h_slider, s_slider, l_slider), center in zip(hsl, HUE_CENTERS):
        delta = abs((hue - center + 180.0) % 360.0 - 180.0)
        if delta >= 48.0:
            continue
        w = 0.5 + 0.5 * math.cos(math.pi * delta / 48.0)
        hue_shift += w * h_slider * 0.30
        sat_mul += w * (s_slider / 100.0)
        lum_add += w * (l_slider / 100.0) * 0.10
        weight += w
    if weight <= 0.0:
        return rgb
    fade = min(1.0, sat / 0.08)
    new_h = (hue + hue_shift / weight * fade) % 360.0
    new_s = clamp(sat * (1.0 + sat_mul / weight * fade))
    new_v = clamp(val + (lum_add / weight) * fade * val)
    return hsv_to_rgb(new_h, new_s, new_v)


def apply_saturation(
    rgb: tuple[float, float, float], saturation: int, vibrance: int
) -> tuple[float, float, float]:
    y = luma(rgb)
    chroma = (rgb[0] - y, rgb[1] - y, rgb[2] - y)
    spread = max(rgb) - min(rgb)
    vib = (vibrance / 100.0) * (1.0 - clamp(spread)) * 0.55
    gain = (1.0 + saturation / 100.0) * (1.0 + vib)
    return tuple(clamp(y + c * gain) for c in chroma)  # type: ignore[return-value]


def gray_weights(mix: tuple[int, ...]) -> tuple[float, float, float]:
    red, orange, yellow, green, aqua, blue, purple, magenta = (v / 100.0 for v in mix)
    wr = 0.25 + 0.10 * red + 0.07 * orange + 0.03 * yellow + 0.03 * magenta + 0.02 * purple
    wg = 0.60 + 0.04 * yellow + 0.10 * green + 0.05 * aqua + 0.02 * orange
    wb = 0.15 + 0.05 * aqua + 0.10 * blue + 0.04 * purple + 0.02 * magenta
    wr, wg, wb = max(wr, 0.02), max(wg, 0.02), max(wb, 0.02)
    total = wr + wg + wb
    return wr / total, wg / total, wb / total


def apply_split(
    rgb: tuple[float, float, float], look: Look
) -> tuple[float, float, float]:
    """Tint shadows and highlights, then restore luma so the shoulder stays put.

    Monochrome looks use a stronger paper color. Color looks stay subtle so the
    HSL grade remains the main cast.
    """
    if look.shadow_sat == 0 and look.highlight_sat == 0:
        return rgb
    y = luma(rgb)
    pivot = 0.50 + look.grade_balance / 250.0
    highlight_w = smoothstep(pivot - 0.28, pivot + 0.28, y)
    shadow_w = 1.0 - highlight_w
    if look.mono:
        shadow = hsv_to_rgb(float(look.shadow_hue), min(1.0, 0.42 + look.shadow_sat / 140.0), 1.0)
        highlight = hsv_to_rgb(
            float(look.highlight_hue), min(1.0, 0.42 + look.highlight_sat / 140.0), 1.0
        )
        amt_s = min(0.48, look.shadow_sat / 100.0 * 1.35)
        amt_h = min(0.48, look.highlight_sat / 100.0 * 1.35)
    else:
        shadow = hsv_to_rgb(float(look.shadow_hue), min(1.0, look.shadow_sat / 100.0), 1.0)
        highlight = hsv_to_rgb(float(look.highlight_hue), min(1.0, look.highlight_sat / 100.0), 1.0)
        amt_s = look.shadow_sat / 100.0 * 0.35
        amt_h = look.highlight_sat / 100.0 * 0.35
    mixed = []
    for i in range(3):
        tint = shadow_w * amt_s * shadow[i] + highlight_w * amt_h * highlight[i]
        mix = shadow_w * amt_s + highlight_w * amt_h
        mixed.append(rgb[i] * (1.0 - mix) + tint * max(y, 0.0))
    out = (mixed[0], mixed[1], mixed[2])
    new_y = luma(out)
    if new_y <= 1e-8:
        return rgb
    scale = y / new_y
    return tuple(clamp(c * scale) for c in out)  # type: ignore[return-value]


class LutEngine:
    def __init__(self, look: Look) -> None:
        self.look = look
        self.master = CurveEval(look.curve)
        self.red = CurveEval(look.curve_r)
        self.green = CurveEval(look.curve_g)
        self.blue = CurveEval(look.curve_b)
        self.weights = gray_weights(look.gray_mix)

    def map_rgb(self, r: float, g: float, b: float) -> tuple[float, float, float]:
        look = self.look
        r, g, b = white_balance((r, g, b), look)
        r = tone_channel(r, look, self.master, self.red)
        g = tone_channel(g, look, self.master, self.green)
        b = tone_channel(b, look, self.master, self.blue)
        if look.mono:
            y = self.weights[0] * r + self.weights[1] * g + self.weights[2] * b
            rgb = (clamp(y), clamp(y), clamp(y))
        else:
            rgb = apply_hsl((clamp(r), clamp(g), clamp(b)), look.hsl)
            rgb = apply_saturation(rgb, look.saturation, look.vibrance)
        rgb = tuple(filmic_shoulder(c, look.shoulder) for c in rgb)  # type: ignore[assignment]
        rgb = apply_split(rgb, look)  # type: ignore[arg-type]
        return rgb


# ---------------------------------------------------------------------------
# Writers
# ---------------------------------------------------------------------------


def _signed_int(value: int) -> str:
    return f"+{value}" if value > 0 else str(value)


def _signed_float(value: float) -> str:
    text = f"{value:.2f}"
    return f"+{text}" if value > 0 else text


def _alt(parent: ET.Element, tag: str, text: str) -> None:
    node = ET.SubElement(parent, f"{{{CRS_NS}}}{tag}")
    alt = ET.SubElement(node, f"{{{RDF_NS}}}Alt")
    li = ET.SubElement(alt, f"{{{RDF_NS}}}li")
    li.set(f"{{{XML_NS}}}lang", "x-default")
    li.text = text


def _curve(parent: ET.Element, tag: str, points: Curve) -> None:
    node = ET.SubElement(parent, f"{{{CRS_NS}}}{tag}")
    seq = ET.SubElement(node, f"{{{RDF_NS}}}Seq")
    for x, y in points:
        li = ET.SubElement(seq, f"{{{RDF_NS}}}li")
        li.text = f"{x}, {y}"


def render_xmp(look: Look) -> str:
    preset_uuid = str(
        uuid.uuid5(uuid.NAMESPACE_URL, f"https://alanwoodyard.photo/presets/v1/{look.stem}")
    ).upper()
    root = ET.Element(f"{{{XMP_NS}}}xmpmeta")
    root.set(f"{{{XMP_NS}}}xmptk", "Adobe XMP Core 5.6.0")
    rdf = ET.SubElement(root, f"{{{RDF_NS}}}RDF")
    desc = ET.SubElement(rdf, f"{{{RDF_NS}}}Description")
    desc.set(f"{{{RDF_NS}}}about", "")

    flags = {
        "PresetType": "Normal",
        "Cluster": "",
        "UUID": preset_uuid,
        "SupportsAmount2": "True",
        "SupportsAmount": "True",
        "SupportsColor": "True",
        "SupportsMonochrome": "True" if look.mono else "False",
        "SupportsHighDynamicRange": "True",
        "SupportsNormalDynamicRange": "True",
        "SupportsSceneReferred": "True",
        "SupportsOutputReferred": "True",
        "RequiresRGBTables": "False",
        "CameraModelRestriction": "",
        "Copyright": "Alan Woodyard",
        "ContactInfo": "https://alanwoodyard.photo",
        "Version": "15.4",
        "ProcessVersion": "15.4",
        "WhiteBalance": "Custom",
        "Temperature": str(look.temperature),
        "Tint": _signed_int(look.tint),
        "Exposure2012": _signed_float(look.exposure),
        "Contrast2012": _signed_int(look.contrast),
        "Highlights2012": _signed_int(look.highlights),
        "Shadows2012": _signed_int(look.shadows),
        "Whites2012": _signed_int(look.whites),
        "Blacks2012": _signed_int(look.blacks),
        "Texture": _signed_int(look.texture),
        "Clarity2012": _signed_int(look.clarity),
        "Dehaze": _signed_int(look.dehaze),
        "Vibrance": _signed_int(look.vibrance),
        "Saturation": _signed_int(look.saturation),
        "ParametricShadows": "0",
        "ParametricDarks": "0",
        "ParametricLights": "0",
        "ParametricHighlights": "0",
        "ParametricShadowSplit": "25",
        "ParametricMidtoneSplit": "50",
        "ParametricHighlightSplit": "75",
        "Sharpness": "25",
        "SharpenRadius": "+1.0",
        "SharpenDetail": "25",
        "SharpenEdgeMasking": "20",
        "LuminanceSmoothing": "0",
        "ColorNoiseReduction": "15",
        "ColorNoiseReductionDetail": "50",
        "ColorNoiseReductionSmoothness": "50",
        "ConvertToGrayscale": "True" if look.mono else "False",
        "SplitToningShadowHue": str(look.shadow_hue),
        "SplitToningShadowSaturation": str(look.shadow_sat),
        "SplitToningHighlightHue": str(look.highlight_hue),
        "SplitToningHighlightSaturation": str(look.highlight_sat),
        "SplitToningBalance": _signed_int(look.grade_balance),
        "ColorGradeMidtoneHue": "0",
        "ColorGradeMidtoneSat": "0",
        "ColorGradeShadowLum": "0",
        "ColorGradeMidtoneLum": "0",
        "ColorGradeHighlightLum": "0",
        "ColorGradeBlending": "50",
        "ColorGradeGlobalHue": "0",
        "ColorGradeGlobalSat": "0",
        "ColorGradeGlobalLum": "0",
        "GrainAmount": str(look.grain_amount),
        "GrainSize": str(look.grain_size),
        "GrainFrequency": str(look.grain_frequency),
        "PostCropVignetteAmount": "0",
        "OverrideLookVignette": "False",
        "ToneCurveName2012": "Custom",
        "HasSettings": "True",
    }
    for hue, (h, s, l) in zip(HUE_NAMES, look.hsl):
        flags[f"HueAdjustment{hue}"] = _signed_int(h)
        flags[f"SaturationAdjustment{hue}"] = _signed_int(s)
        flags[f"LuminanceAdjustment{hue}"] = _signed_int(l)
    if look.mono:
        for hue, value in zip(HUE_NAMES, look.gray_mix):
            flags[f"GrayMixer{hue}"] = _signed_int(value)
    for key, value in flags.items():
        desc.set(f"{{{CRS_NS}}}{key}", value)

    _alt(desc, "Name", look.title)
    _alt(desc, "ShortName", look.title)
    _alt(desc, "Group", look.group)
    _alt(desc, "Description", look.blurb)
    _curve(desc, "ToneCurvePV2012", look.curve)
    _curve(desc, "ToneCurvePV2012Red", look.curve_r)
    _curve(desc, "ToneCurvePV2012Green", look.curve_g)
    _curve(desc, "ToneCurvePV2012Blue", look.curve_b)

    ET.indent(root, space=" ")
    body = ET.tostring(root, encoding="unicode")
    return (
        '<?xml version="1.0" encoding="UTF-8"?>\n'
        '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>\n'
        f"{body}\n"
        '<?xpacket end="w"?>\n'
    )


def render_cube(look: Look) -> str:
    engine = LutEngine(look)
    header = "\n".join(
        (
            f"# Alan Woodyard: {look.title}",
            f"# Group: {look.group}",
            "# Generator: scripts/build_digital_packs.py",
            "# Highlight response: filmic shoulder, slope approaches 0 at white.",
            "# Grain is XMP-only. This LUT carries tone and color.",
            "# Sample order: red index changes fastest, then green, then blue.",
            f'TITLE "AW {look.title}"',
            f"LUT_3D_SIZE {LUT_SIZE}",
            "DOMAIN_MIN 0.0 0.0 0.0",
            "DOMAIN_MAX 1.0 1.0 1.0",
            "",
        )
    )
    denom = float(LUT_SIZE - 1)
    lines: list[str] = []
    for b in range(LUT_SIZE):
        b_in = b / denom
        for g in range(LUT_SIZE):
            g_in = g / denom
            for r in range(LUT_SIZE):
                mapped = engine.map_rgb(r / denom, g_in, b_in)
                lines.append(
                    f"{mapped[0]:.6f} {mapped[1]:.6f} {mapped[2]:.6f}"
                )
    if len(lines) != LUT_SAMPLES:
        raise RuntimeError(f"{look.stem}: wrote {len(lines)} LUT samples")
    return header + "\n".join(lines) + "\n"


# WinAnsi Helvetica widths in 1000-unit ems. Used only to keep the guide on the page.
_HELVETICA_WIDTH = {
    " ": 278, "!": 278, '"': 355, "#": 556, "$": 556, "%": 889, "&": 667, "'": 191,
    "(": 333, ")": 333, "*": 389, "+": 584, ",": 278, "-": 333, ".": 278, "/": 278,
    "0": 556, "1": 556, "2": 556, "3": 556, "4": 556, "5": 556, "6": 556, "7": 556,
    "8": 556, "9": 556, ":": 278, ";": 278, "<": 584, "=": 584, ">": 584, "?": 556,
    "@": 1015, "A": 667, "B": 667, "C": 722, "D": 722, "E": 667, "F": 611, "G": 778,
    "H": 722, "I": 278, "J": 500, "K": 667, "L": 556, "M": 833, "N": 722, "O": 778,
    "P": 667, "Q": 778, "R": 722, "S": 667, "T": 611, "U": 722, "V": 667, "W": 944,
    "X": 667, "Y": 667, "Z": 611, "[": 278, "]": 278, "_": 556, "a": 556, "b": 556,
    "c": 500, "d": 556, "e": 556, "f": 278, "g": 556, "h": 556, "i": 222, "j": 222,
    "k": 500, "l": 222, "m": 833, "n": 556, "o": 556, "p": 556, "q": 556, "r": 333,
    "s": 500, "t": 278, "u": 556, "v": 500, "w": 722, "x": 500, "y": 500, "z": 500,
}


def _text_width(raw: str, size: float, bold: bool = False) -> float:
    units = sum(_HELVETICA_WIDTH.get(ch, 600) for ch in raw)
    width = units / 1000.0 * size
    return width * 1.08 if bold else width


def _pdf_escape(text: str) -> str:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _wrap(text: str, width: int) -> list[str]:
    words = text.split()
    lines: list[str] = []
    current: list[str] = []
    count = 0
    for word in words:
        extra = len(word) if not current else len(word) + 1
        if current and count + extra > width:
            lines.append(" ".join(current))
            current = [word]
            count = len(word)
        else:
            current.append(word)
            count += extra
    if current:
        lines.append(" ".join(current))
    return lines or [""]


def render_pdf(signature: list[Look], mono: list[Look]) -> bytes:
    commands: list[str] = []
    min_y = 792.0

    def fill(x: float, y: float, w: float, h: float, gray: float) -> None:
        commands.append(f"{gray:.3f} g {x:.2f} {y:.2f} {w:.2f} {h:.2f} re f")

    def text(x: float, y: float, size: float, font: str, raw: str, gray: float = 0.08) -> None:
        nonlocal min_y
        min_y = min(min_y, y)
        width = _text_width(raw, size, bold=(font == "F2"))
        if x + width > 564:
            raise RuntimeError(f"PDF line is too wide ({width:.1f}pt at x={x:.0f}): {raw}")
        commands.append(
            f"BT /{font} {size:.2f} Tf {gray:.3f} g 1 0 0 1 {x:.2f} {y:.2f} Tm ({_pdf_escape(raw)}) Tj ET"
        )

    fill(0, 728, 612, 64, 0.10)
    fill(0, 724, 612, 4, 0.55)
    text(48, 762, 18, "F2", "AW SIGNATURE", 1)
    text(48, 742, 11, "F1", "Quick-Start & Calibration Guide", 0.92)
    text(360, 744, 9, "F1", RELEASE_LABEL, 0.78)

    y = 700.0
    sections = [
        (
            "What this pack is",
            (
                "Ten signature looks for the 12 December 2026 alanwoodyard.photo drop. "
                "Each look is one Lightroom or Camera Raw preset and one matching 3D LUT. "
                "The monochrome kit is a separate order bump. Calibrate on a single raw frame before you deliver."
            ),
        ),
        (
            "1. Import the desktop presets",
            (
                "Lightroom Classic: Develop, Presets panel, click +, then Import Presets. Choose the files in presets/. "
                "They appear in the group AW Signature v1. Apply at Amount 100. "
                "Photoshop Camera Raw: Presets panel menu, Import Profiles and Presets. "
                "Each preset sets a custom white balance, a filmic tone curve, HSL, and grain. "
                "Made for process version 15.4. Older apps still open the file and may update that version."
            ),
        ),
        (
            "2. Use the matching LUT",
            (
                "Every .cube is LUT_3D_SIZE 33, which is 35,937 RGB triplets, with domain 0.0 to 1.0. "
                "Photoshop: Image, Adjustments, Color Lookup. Premiere and DaVinci Resolve load the same .cube. "
                "Pick the LUT with the same name as the preset. The LUT carries tone and color. "
                "Grain, clarity, and texture are spatial, so they stay in the .xmp only. "
                "Do not stack a LUT on top of the same-name preset."
            ),
        ),
        (
            "3. Calibrate",
            (
                "Reset one daylight raw. Apply 01 Coastal Daylight at Amount 100. "
                "The highlight shoulder is intentional, so leave Whites alone until clouds hold detail. "
                "Nudge Temperature only if a gray card is off neutral, then review the other nine looks on that same frame. "
                "Water, white boats, and skin should keep separation above the blacks."
            ),
        ),
        (
            "4. Mobile DNG slot",
            (
                "The complete bundle contains mobile_reference_dng/. That folder is the drop slot for ten reference DNGs, "
                "named 01_Coastal_Daylight.dng through 10_Darkroom_Soft_Grain.dng. "
                "Export each from Lightroom or Camera Raw with the matching preset applied and the settings embedded. "
                "This builder never creates or deletes DNG files. Re-run the pack script and any expected DNGs already in the slot are packed into the complete zip."
            ),
        ),
        (
            "5. Monochrome order bump",
            (
                "Import the four-file kit on its own. Group: AW Monochrome Grain v1. "
                + ", ".join(item.title for item in mono)
                + ". These are black-and-white treatments with their own grain. They are not part of the ten-look set."
            ),
        ),
    ]

    for heading, body in sections:
        text(48, y, 12, "F2", heading, 0.10)
        y -= 16
        for line in _wrap(body, 86):
            text(48, y, 10, "F1", line, 0.16)
            y -= 13
        y -= 7

    text(48, y, 12, "F2", "The ten signature looks", 0.10)
    y -= 16
    left = [look.title for look in signature[:5]]
    right = [look.title for look in signature[5:]]
    for index, _ in enumerate(left):
        text(48, y, 10, "F1", left[index], 0.16)
        text(300, y, 10, "F1", right[index], 0.16)
        y -= 13

    if y < 78:
        raise RuntimeError(f"Quick-start guide overflowed one page (lowest body y={y:.1f}).")

    fill(48, 58, 516, 0.6, 0.55)
    text(
        48,
        40,
        8.5,
        "F1",
        "Licensed to the purchaser for personal and client work. Do not resell or redistribute the pack.",
        0.28,
    )
    text(
        48,
        28,
        8.5,
        "F1",
        "(c) Alan Woodyard   alanwoodyard.photo   Signature v1   12 December 2026",
        0.28,
    )
    if min_y < 24:
        raise RuntimeError("PDF footer collided with the page edge.")

    stream = ("\n".join(commands) + "\n").encode("ascii")
    objects: list[bytes] = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
        b"/Resources << /Font << /F1 5 0 R /F2 6 0 R >> >> /Contents 4 0 R >>",
        b"<< /Length " + str(len(stream)).encode("ascii") + b" >>\nstream\n" + stream + b"endstream",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>",
        b"<< /Title (AW Quick-Start & Calibration Guide) /Author (Alan Woodyard) "
        b"/Subject (12 December 2026 DTC digital pack) /Creator (scripts/build_digital_packs.py) >>",
    ]
    buf = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets = [0]
    for index, body in enumerate(objects, start=1):
        offsets.append(len(buf))
        buf.extend(f"{index} 0 obj\n".encode("ascii"))
        buf.extend(body)
        buf.extend(b"\nendobj\n")
    xref = len(buf)
    buf.extend(f"xref\n0 {len(objects) + 1}\n".encode("ascii"))
    buf.extend(b"0000000000 65535 f \n")
    for offset in offsets[1:]:
        buf.extend(f"{offset:010d} 00000 n \n".encode("ascii"))
    buf.extend(
        (
            f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R /Info 7 0 R >>\n"
            f"startxref\n{xref}\n%%EOF\n"
        ).encode("ascii")
    )
    return bytes(buf)


def desktop_readme() -> str:
    return "\n".join(
        (
            "Alan Woodyard: Signature Desktop Presets v1",
            RELEASE_LABEL,
            "",
            "presets/ holds 10 Lightroom Classic and Adobe Camera Raw .xmp presets.",
            "Import them from Develop > Presets > + > Import Presets.",
            "Group name: AW Signature v1. Calibrate at Amount 100.",
            "",
            "Read AW_QuickStart_Calibration_Guide.pdf before you deliver.",
            "Matching .cube LUTs and the mobile DNG slot are in",
            "AW_Signature_Complete_Bundle_v1.zip.",
            "",
        )
    )


def complete_readme(found: int) -> str:
    return "\n".join(
        (
            "Alan Woodyard: Signature Complete Bundle v1",
            RELEASE_LABEL,
            "",
            "presets/                 10 desktop .xmp presets",
            "luts/                    10 matching 33x33x33 .cube LUTs",
            "mobile_reference_dng/    drop slot for 10 calibration .dng files",
            "AW_QuickStart_Calibration_Guide.pdf",
            "",
            f"DNG slot on this build: {found} of 10 reference files present.",
            "See mobile_reference_dng/README_DROP_DNG_HERE.txt.",
            "Do not stack a LUT on top of the same-name preset.",
            "",
        )
    )


def mono_readme(mono: list[Look]) -> str:
    lines = [
        "Alan Woodyard: Monochrome & Grain Kit v1",
        RELEASE_LABEL,
        "",
        "Order-bump pack. Four black-and-white .xmp presets and matching .cube LUTs.",
        "Group name: AW Monochrome Grain v1.",
        "",
    ]
    lines.extend(f"  {look.title}" for look in mono)
    lines.extend(
        (
            "",
            "Grain is in the .xmp. The .cube carries the monochrome tone and tint.",
            "These looks are not part of the ten-look signature set.",
            "See AW_QuickStart_Calibration_Guide.pdf.",
            "",
        )
    )
    return "\n".join(lines)


def dng_slot_readme(signature: list[Look], found: list[str]) -> str:
    found_set = set(found)
    lines = [
        "MOBILE REFERENCE SLOT: 10 DNG FILES",
        "",
        "This folder is the drop slot for the Dec 12 complete bundle.",
        "The builder does not create, modify, or delete .dng files.",
        "",
        "Before you ship AW_Signature_Complete_Bundle_v1.zip, export one DNG",
        "per signature look and place it in this folder using these exact names:",
        "",
    ]
    for look in signature:
        mark = "present" if f"{look.stem}.dng" in found_set else "missing"
        lines.append(f"  {look.stem}.dng    [{mark}]")
    lines.extend(
        (
            "",
            "How to export:",
            "  1. Open the calibration raw in Lightroom Classic or Adobe Camera Raw.",
            "  2. Apply the matching AW Signature v1 preset at Amount 100.",
            "  3. Export a DNG with the develop settings embedded.",
            "  4. Name the file exactly as listed above.",
            "  5. Re-run:  python scripts/build_digital_packs.py",
            "",
            "Expected files already in dist/digital_packs/mobile_reference_dng/",
            "are copied into the complete zip. Anything else named .dng is left",
            "on disk and is not packed.",
            "",
            "The desktop XMP zip and the monochrome kit do not use this slot.",
            "",
        )
    )
    return "\n".join(lines)


def mono_dng_slot_readme(mono: list[Look], found: list[str]) -> str:
    found_set = set(found)
    lines = [
        "MOBILE REFERENCE SLOT: 4 DNG FILES",
        "",
        "Alan Woodyard Monochrome Grain Kit v1.",
        f"This folder is the drop slot inside {MONO_ZIP}.",
        "The builder does not create, modify, or delete .dng files.",
        "",
        "Before you ship the kit, export one DNG per monochrome look",
        "and place it in this folder using these exact names:",
        "",
    ]
    for look in mono:
        mark = "present" if f"{look.stem}.dng" in found_set else "missing"
        lines.append(f"  {look.stem}.dng    [{mark}]")
    lines.extend(
        (
            "",
            "How to export:",
            "  1. Open the calibration raw in Lightroom Classic or Adobe Camera Raw.",
            f"  2. Apply the matching {MONO_GROUP} preset at Amount 100.",
            "  3. Export a DNG with the develop settings embedded.",
            "  4. Name the file exactly as listed above.",
            "  5. Re-run:  python scripts/build_digital_packs.py",
            "",
            "Expected files already in dist/digital_packs/monochrome_reference_dng/",
            f"are copied into {MONO_ZIP}.",
            "Anything else named .dng is left on disk and is not packed.",
            "",
            "Alan Woodyard",
            "alanwoodyard.photo",
            RELEASE_LABEL,
            "",
        )
    )
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Validation
# ---------------------------------------------------------------------------


class ValidationError(Exception):
    pass


def _curve_points(desc: ET.Element, tag: str) -> list[tuple[int, int]]:
    node = desc.find(f"{{{CRS_NS}}}{tag}")
    if node is None:
        raise ValidationError(f"missing crs:{tag}")
    seq = node.find(f"{{{RDF_NS}}}Seq")
    if seq is None:
        raise ValidationError(f"crs:{tag} has no rdf:Seq")
    points: list[tuple[int, int]] = []
    for li in seq.findall(f"{{{RDF_NS}}}li"):
        raw = (li.text or "").strip()
        parts = [part.strip() for part in raw.split(",")]
        if len(parts) != 2:
            raise ValidationError(f"bad curve point {raw!r} in {tag}")
        x, y = int(parts[0]), int(parts[1])
        if not 0 <= x <= 255 or not 0 <= y <= 255:
            raise ValidationError(f"curve point out of range in {tag}: {raw}")
        points.append((x, y))
    if len(points) < 2:
        raise ValidationError(f"crs:{tag} needs at least two points")
    if any(points[i][0] >= points[i + 1][0] for i in range(len(points) - 1)):
        raise ValidationError(f"crs:{tag} x values must increase")
    return points


def validate_xmp(text: str, path_label: str) -> None:
    try:
        root = ET.fromstring(text)
    except ET.ParseError as exc:
        raise ValidationError(f"{path_label}: XML parse failed: {exc}") from exc
    desc = root.find(f".//{{{RDF_NS}}}Description")
    if desc is None:
        raise ValidationError(f"{path_label}: no rdf:Description")
    master = _curve_points(desc, "ToneCurvePV2012")
    slopes = [
        (master[i + 1][1] - master[i][1]) / (master[i + 1][0] - master[i][0])
        for i in range(len(master) - 1)
    ]
    if len(slopes) >= 2 and slopes[-1] > slopes[-2] + 1e-9:
        raise ValidationError(f"{path_label}: master curve highlight gets steeper")
    for tag in ("ToneCurvePV2012Red", "ToneCurvePV2012Green", "ToneCurvePV2012Blue"):
        _curve_points(desc, tag)
    for hue in HUE_NAMES:
        for prefix in ("HueAdjustment", "SaturationAdjustment", "LuminanceAdjustment"):
            key = f"{{{CRS_NS}}}{prefix}{hue}"
            if desc.get(key) is None:
                raise ValidationError(f"{path_label}: missing crs:{prefix}{hue}")
    for key in ("GrainAmount", "GrainSize", "GrainFrequency"):
        raw = desc.get(f"{{{CRS_NS}}}{key}")
        if raw is None:
            raise ValidationError(f"{path_label}: missing crs:{key}")
        value = int(raw)
        if not 0 <= value <= 100:
            raise ValidationError(f"{path_label}: crs:{key} out of range")
    if desc.get(f"{{{CRS_NS}}}HasSettings") != "True":
        raise ValidationError(f"{path_label}: crs:HasSettings is not True")


def parse_cube(text: str, path_label: str) -> list[tuple[float, float, float]]:
    triplets: list[tuple[float, float, float]] = []
    seen_size = False
    seen_min = False
    seen_max = False
    for line_no, raw in enumerate(text.splitlines(), start=1):
        line = raw.strip()
        if not line or line.startswith("#") or line.startswith("TITLE "):
            continue
        if line == f"LUT_3D_SIZE {LUT_SIZE}":
            seen_size = True
            continue
        if line == "DOMAIN_MIN 0.0 0.0 0.0":
            seen_min = True
            continue
        if line == "DOMAIN_MAX 1.0 1.0 1.0":
            seen_max = True
            continue
        parts = line.split(" ")
        if len(parts) != 3:
            raise ValidationError(f"{path_label}:{line_no}: expected an RGB triplet")
        try:
            rgb = tuple(float(part) for part in parts)
        except ValueError as exc:
            raise ValidationError(f"{path_label}:{line_no}: invalid float") from exc
        if any(not math.isfinite(channel) or not 0.0 <= channel <= 1.0 for channel in rgb):
            raise ValidationError(f"{path_label}:{line_no}: triplet outside 0..1")
        triplets.append(rgb)  # type: ignore[arg-type]
    if not seen_size:
        raise ValidationError(f"{path_label}: missing LUT_3D_SIZE {LUT_SIZE}")
    if not seen_min or not seen_max:
        raise ValidationError(f"{path_label}: domain bounds are not 0.0 to 1.0")
    if len(triplets) != LUT_SAMPLES:
        raise ValidationError(
            f"{path_label}: expected {LUT_SAMPLES} triplets, found {len(triplets)}"
        )
    return triplets


def neutral_luma(triplets: list[tuple[float, float, float]]) -> list[float]:
    samples: list[float] = []
    for i in range(LUT_SIZE):
        index = i + LUT_SIZE * i + LUT_SIZE * LUT_SIZE * i
        red, green, blue = triplets[index]
        samples.append(REC709[0] * red + REC709[1] * green + REC709[2] * blue)
    return samples


def validate_cube_shoulder(triplets: list[tuple[float, float, float]], path_label: str) -> str:
    samples = neutral_luma(triplets)
    if any(samples[i] >= samples[i + 1] - 1e-5 for i in range(len(samples) - 1)):
        raise ValidationError(f"{path_label}: neutral axis is not strictly increasing")
    if not 0.0 <= samples[0] < 0.22:
        raise ValidationError(f"{path_label}: black level {samples[0]:.3f} is out of range")
    if not 0.68 <= samples[-1] <= 0.985:
        raise ValidationError(
            f"{path_label}: white level {samples[-1]:.3f} is not a rolled-off highlight"
        )
    diffs = [samples[i + 1] - samples[i] for i in range(len(samples) - 1)]
    # The last step should be clearly flatter than the step entering the shoulder.
    if diffs[-1] >= diffs[-6] * 0.80:
        raise ValidationError(
            f"{path_label}: highlight slope {diffs[-1]:.4f} does not roll off "
            f"from {diffs[-6]:.4f}"
        )
    return f"black {samples[0]:.3f}  white {samples[-1]:.3f}  end slope {diffs[-1]:.4f}"


def assert_single_page(pdf: bytes) -> None:
    if not pdf.startswith(b"%PDF-1.4"):
        raise ValidationError("PDF header is missing")
    if pdf.count(b"/Type /Page ") != 1 or pdf.count(b"/Type /Pages") != 1:
        raise ValidationError("PDF is not exactly one page")
    if b"/Count 1" not in pdf:
        raise ValidationError("PDF page count is not 1")


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _zip_write(zf: zipfile.ZipFile, arcname: str, data: bytes) -> None:
    info = zipfile.ZipInfo(arcname.replace("\\", "/"), ZIP_STAMP)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = 0o644 << 16
    zf.writestr(info, data)


def _zip_members(path: Path) -> dict[str, bytes]:
    with zipfile.ZipFile(path) as zf:
        bad = zf.testzip()
        if bad is not None:
            raise ValidationError(f"{path.name}: corrupt member {bad}")
        return {name: zf.read(name) for name in zf.namelist() if not name.endswith("/")}


def validate_zip_assets(members: dict[str, bytes], label: str) -> tuple[int, int]:
    xmp_count = 0
    cube_count = 0
    for name, payload in members.items():
        if name.endswith(".xmp"):
            validate_xmp(payload.decode("utf-8"), f"{label}:{name}")
            xmp_count += 1
        elif name.endswith(".cube"):
            triplets = parse_cube(payload.decode("utf-8"), f"{label}:{name}")
            validate_cube_shoulder(triplets, f"{label}:{name}")
            cube_count += 1
        elif name.endswith(".pdf"):
            assert_single_page(payload)
    return xmp_count, cube_count


# ---------------------------------------------------------------------------
# Build
# ---------------------------------------------------------------------------


def _clear_generated(directory: Path) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    for pattern in ("*.xmp", "*.cube"):
        for path in directory.glob(pattern):
            path.unlink()


def _write(path: Path, text: str) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(text, encoding="utf-8", newline="\n")


def collect_dngs(slot: Path, signature: list[Look]) -> tuple[list[Path], list[str], list[str]]:
    expected = [f"{look.stem}.dng" for look in signature]
    found: list[Path] = []
    missing: list[str] = []
    for name in expected:
        candidate = slot / name
        if candidate.is_file():
            found.append(candidate)
        else:
            missing.append(name)
    expected_lower = {name.lower() for name in expected}
    extras = sorted(
        path.name
        for path in slot.glob("*.dng")
        if path.name.lower() not in expected_lower
    )
    return found, missing, extras


def build(out_dir: Path) -> str:
    signature = signature_looks()
    mono = monochrome_looks()
    if len(signature) != 10:
        raise ValidationError("expected 10 signature looks")
    if len(mono) != 4:
        raise ValidationError("expected 4 monochrome looks")
    if signature[0].stem != "01_Coastal_Daylight" or signature[-1].stem != "10_Darkroom_Soft_Grain":
        raise ValidationError("signature endpoints drifted")

    signature_xmp = out_dir / "signature" / "xmp"
    signature_cube = out_dir / "signature" / "cube"
    mono_xmp = out_dir / "order_bump" / "xmp"
    mono_cube = out_dir / "order_bump" / "cube"
    slot = out_dir / "mobile_reference_dng"
    mono_slot = out_dir / "monochrome_reference_dng"
    for directory in (signature_xmp, signature_cube, mono_xmp, mono_cube, slot, mono_slot):
        _clear_generated(directory)
    slot.mkdir(parents=True, exist_ok=True)
    mono_slot.mkdir(parents=True, exist_ok=True)

    staged_xmp: list[tuple[Look, str]] = []
    staged_cube: list[tuple[Look, str]] = []
    report_lines: list[str] = []

    for look in signature:
        xmp = render_xmp(look)
        cube = render_cube(look)
        validate_xmp(xmp, look.stem + ".xmp")
        triplets = parse_cube(cube, look.stem + ".cube")
        shoulder = validate_cube_shoulder(triplets, look.stem + ".cube")
        _write(signature_xmp / f"{look.stem}.xmp", xmp)
        _write(signature_cube / f"{look.stem}.cube", cube)
        staged_xmp.append((look, xmp))
        staged_cube.append((look, cube))
        report_lines.append(f"  {look.stem:<28} {shoulder}")

    mono_xmp_payloads: list[tuple[Look, str]] = []
    mono_cube_payloads: list[tuple[Look, str]] = []
    for look in mono:
        xmp = render_xmp(look)
        cube = render_cube(look)
        validate_xmp(xmp, "order-bump " + look.stem + ".xmp")
        triplets = parse_cube(cube, "order-bump " + look.stem + ".cube")
        shoulder = validate_cube_shoulder(triplets, "order-bump " + look.stem + ".cube")
        _write(mono_xmp / f"{look.stem}.xmp", xmp)
        _write(mono_cube / f"{look.stem}.cube", cube)
        mono_xmp_payloads.append((look, xmp))
        mono_cube_payloads.append((look, cube))
        report_lines.append(f"  {look.stem:<28} {shoulder}")

    pdf = render_pdf(signature, mono)
    assert_single_page(pdf)
    (out_dir / GUIDE_NAME).write_bytes(pdf)

    found_paths, missing, extras = collect_dngs(slot, signature)
    found_names = [path.name for path in found_paths]
    _write(slot / "README_DROP_DNG_HERE.txt", dng_slot_readme(signature, found_names))

    mono_found_paths, mono_missing, mono_extras = collect_dngs(mono_slot, mono)
    mono_found_names = [path.name for path in mono_found_paths]
    _write(
        mono_slot / "README_DROP_DNG_HERE.txt",
        mono_dng_slot_readme(mono, mono_found_names),
    )

    desktop_root = "AW_Signature_Desktop_XMP_v1"
    complete_root = "AW_Signature_Complete_Bundle_v1"
    mono_root = "AW_Monochrome_Grain_Kit_v1"

    desktop_path = out_dir / DESKTOP_ZIP
    complete_path = out_dir / COMPLETE_ZIP
    mono_path = out_dir / MONO_ZIP

    with zipfile.ZipFile(desktop_path, "w") as zf:
        for look, payload in staged_xmp:
            _zip_write(zf, f"{desktop_root}/presets/{look.stem}.xmp", payload.encode("utf-8"))
        _zip_write(zf, f"{desktop_root}/{GUIDE_NAME}", pdf)
        _zip_write(zf, f"{desktop_root}/README.txt", desktop_readme().encode("utf-8"))

    with zipfile.ZipFile(complete_path, "w") as zf:
        for look, payload in staged_xmp:
            _zip_write(zf, f"{complete_root}/presets/{look.stem}.xmp", payload.encode("utf-8"))
        for look, payload in staged_cube:
            _zip_write(zf, f"{complete_root}/luts/{look.stem}.cube", payload.encode("utf-8"))
        _zip_write(zf, f"{complete_root}/{GUIDE_NAME}", pdf)
        _zip_write(
            zf,
            f"{complete_root}/mobile_reference_dng/README_DROP_DNG_HERE.txt",
            (slot / "README_DROP_DNG_HERE.txt").read_bytes(),
        )
        _zip_write(
            zf,
            f"{complete_root}/README.txt",
            complete_readme(len(found_paths)).encode("utf-8"),
        )
        for path in found_paths:
            info = zipfile.ZipInfo(
                f"{complete_root}/mobile_reference_dng/{path.name}",
                ZIP_STAMP,
            )
            info.compress_type = zipfile.ZIP_STORED
            info.external_attr = 0o644 << 16
            zf.writestr(info, path.read_bytes())

    with zipfile.ZipFile(mono_path, "w") as zf:
        for look, payload in mono_xmp_payloads:
            _zip_write(zf, f"{mono_root}/presets/{look.stem}.xmp", payload.encode("utf-8"))
        for look, payload in mono_cube_payloads:
            _zip_write(zf, f"{mono_root}/luts/{look.stem}.cube", payload.encode("utf-8"))
        _zip_write(zf, f"{mono_root}/{GUIDE_NAME}", pdf)
        _zip_write(
            zf,
            f"{mono_root}/mobile_reference_dng/README_DROP_DNG_HERE.txt",
            (mono_slot / "README_DROP_DNG_HERE.txt").read_bytes(),
        )
        _zip_write(zf, f"{mono_root}/README.txt", mono_readme(mono).encode("utf-8"))
        for path in mono_found_paths:
            info = zipfile.ZipInfo(
                f"{mono_root}/mobile_reference_dng/{path.name}",
                ZIP_STAMP,
            )
            info.compress_type = zipfile.ZIP_STORED
            info.external_attr = 0o644 << 16
            zf.writestr(info, path.read_bytes())

    desktop_members = _zip_members(desktop_path)
    complete_members = _zip_members(complete_path)
    mono_members = _zip_members(mono_path)
    desktop_xmp, desktop_cube = validate_zip_assets(desktop_members, DESKTOP_ZIP)
    complete_xmp, complete_cube = validate_zip_assets(complete_members, COMPLETE_ZIP)
    mono_xmp_n, mono_cube_n = validate_zip_assets(mono_members, MONO_ZIP)
    if (desktop_xmp, desktop_cube) != (10, 0):
        raise ValidationError("desktop zip must contain 10 xmp and no cube files")
    if (complete_xmp, complete_cube) != (10, 10):
        raise ValidationError("complete zip must contain 10 xmp and 10 cube files")
    if (mono_xmp_n, mono_cube_n) != (4, 4):
        raise ValidationError("monochrome zip must contain 4 xmp and 4 cube files")
    slot_member = f"{complete_root}/mobile_reference_dng/README_DROP_DNG_HERE.txt"
    if slot_member not in complete_members:
        raise ValidationError("complete zip is missing the DNG slot instruction")
    for name in found_names:
        member = f"{complete_root}/mobile_reference_dng/{name}"
        if member not in complete_members:
            raise ValidationError(f"complete zip is missing {name}")
    mono_slot_member = f"{mono_root}/mobile_reference_dng/README_DROP_DNG_HERE.txt"
    if mono_slot_member not in mono_members:
        raise ValidationError("monochrome zip is missing the DNG slot instruction")
    for name in mono_found_names:
        member = f"{mono_root}/mobile_reference_dng/{name}"
        if member not in mono_members:
            raise ValidationError(f"monochrome zip is missing {name}")

    zip_rows = []
    for path in (desktop_path, complete_path, mono_path):
        data = path.read_bytes()
        zip_rows.append(f"  {path.name:<40} {path.stat().st_size:>10} bytes  {sha256_bytes(data)}")

    extra_line = ", ".join(extras) if extras else "none"
    missing_line = ", ".join(missing) if missing else "none"
    mono_extra_line = ", ".join(mono_extras) if mono_extras else "none"
    mono_missing_line = ", ".join(mono_missing) if mono_missing else "none"
    report = "\n".join(
        (
            "AW digital pack validation: 12 December 2026",
            "status: PASS",
            "",
            "Neutral-axis highlight roll-off",
            *report_lines,
            "",
            f"signature xmp: 10/10 valid XML, with tone curves, HSL, and grain",
            f"signature cube: 10/10 with {LUT_SAMPLES} RGB triplets",
            f"order-bump xmp: 4/4 valid XML",
            f"order-bump cube: 4/4 with {LUT_SAMPLES} RGB triplets",
            "pdf: 1 page",
            "zips:",
            *zip_rows,
            f"mobile DNG slot: {len(found_paths)}/10 present",
            f"  missing: {missing_line}",
            f"  ignored extra .dng names: {extra_line}",
            f"monochrome DNG slot: {len(mono_found_paths)}/4 present",
            f"  missing: {mono_missing_line}",
            f"  ignored extra .dng names: {mono_extra_line}",
            "",
        )
    )
    _write(out_dir / "VALIDATION.txt", report)
    return report


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Build the Dec 12 AW digital packs.")
    parser.add_argument(
        "--out",
        type=Path,
        default=None,
        help="Output directory. Default: <repo>/dist/digital_packs",
    )
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    repo_root = Path(__file__).resolve().parent.parent
    out_dir = args.out if args.out is not None else repo_root / "dist" / "digital_packs"
    if not out_dir.is_absolute():
        out_dir = (Path.cwd() / out_dir).resolve()
    try:
        report = build(out_dir)
    except (ValidationError, OSError, ValueError, ET.ParseError) as exc:
        print(f"BUILD FAILED: {exc}", file=sys.stderr)
        return 1
    print(report)
    print(f"Wrote {out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
