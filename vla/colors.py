"""The colours the prompt parser understands and the OpenCV detector can find, in ONE table.

A prompt colour word and its HSV range live together, so adding a colour is one entry here (or in <VISTA_VLA_HOME>/detector-colors.json), never a code change in the parser,
the detector or the planner. `achromatic` colours (black, white) are also what tables and walls are made of, so the detector asks more of their shape.
"""
from __future__ import annotations

import json
import os
import re
from pathlib import Path

BUILTIN = {   # OpenCV hue 0..179, saturation and value 0..255
    'red': {'words': ('red', 'đỏ'), 'hsv': (((0, 110, 60), (8, 255, 255)), ((170, 110, 60), (179, 255, 255)))},
    'orange': {'words': ('orange', 'cam'), 'hsv': (((9, 120, 80), (19, 255, 255)),)},
    'yellow': {'words': ('yellow', 'vàng'), 'hsv': (((20, 100, 80), (34, 255, 255)),)},
    'green': {'words': ('green', 'xanh lá', 'xanh lục'), 'hsv': (((40, 70, 40), (85, 255, 255)),)},
    'blue': {'words': ('blue', 'xanh dương', 'xanh lam', 'xanh nước biển'), 'hsv': (((95, 100, 40), (130, 255, 255)),)},
    'black': {'words': ('black', 'đen'), 'hsv': (((0, 0, 0), (179, 255, 38)),), 'achromatic': True},
    'white': {'words': ('white', 'trắng'), 'hsv': (((0, 0, 200), (179, 40, 255)),), 'achromatic': True},
}


def config_path() -> Path:
    return Path(os.environ.get('VISTA_VLA_HOME') or Path.home() / '.local/share/vista-vla') / 'detector-colors.json'


def _valid(entry) -> bool:
    try:
        words, ranges = entry['words'], entry['hsv']
        return (isinstance(words, list) and words and all(isinstance(w, str) and 1 <= len(w) <= 24 for w in words) and isinstance(ranges, list) and ranges and
                all(len(r) == 2 and all(len(v) == 3 and all(isinstance(x, int) for x in v) for v in r) and all(0 <= v[0] <= 179 and 0 <= v[1] <= 255 and 0 <= v[2] <= 255 for v in r) for r in ranges))
    except (KeyError, TypeError):
        return False


def table() -> dict:
    """The built-in colours plus the valid entries of the optional config file (a bad entry is ignored, never half-applied)."""
    out = {name: {**entry} for name, entry in BUILTIN.items()}
    try:
        extra = json.loads(config_path().read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return out
    for name, entry in (extra.items() if isinstance(extra, dict) else ()):
        if re.fullmatch(r'[a-z]{3,16}', str(name)) and name not in BUILTIN and _valid(entry):
            out[name] = {'words': tuple(entry['words']), 'hsv': tuple((tuple(lo), tuple(hi)) for lo, hi in entry['hsv']), 'achromatic': bool(entry.get('achromatic'))}
    return out


def words() -> dict:
    return {name: tuple(entry['words']) for name, entry in table().items()}


def hsv_ranges() -> dict:
    return {name: entry['hsv'] for name, entry in table().items()}


def achromatic() -> set:
    return {name for name, entry in table().items() if entry.get('achromatic')}
