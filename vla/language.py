"""Prompt -> task, for pick-and-place only (English and Vietnamese). Rules, no model: every word it acts on is listed here, so what it understood can be shown.

Anything it cannot act on is refused with a reason. It never guesses a destination.
"""
from __future__ import annotations

import re
import unicodedata

import colors as palette

# One table for colours: the words here are the same entries the OpenCV detector uses, so a colour the parser knows is a colour the detector can look for.
COLORS = palette.words()
COLOR_NAMES = {'red': 'đỏ', 'orange': 'cam', 'yellow': 'vàng', 'green': 'xanh lá', 'blue': 'xanh dương', 'black': 'đen', 'white': 'trắng'}
NUMBERS = {'one': 1, 'a': 1, 'an': 1, 'một': 1, 'two': 2, 'hai': 2, 'three': 3, 'ba': 3, 'four': 4, 'bốn': 4, 'five': 5, 'năm': 5}
SHAPES = {'block': ('block', 'blocks', 'cube', 'cubes', 'khối', 'khối gỗ', 'hộp nhỏ'), 'object': ('object', 'thing', 'item', 'it', 'vật', 'đồ vật', 'vật thể'),
          'halogen': ('halogen', 'halogen bulb', 'lamp', 'bulb', 'bóng đèn halogen', 'đèn halogen', 'bóng halogen', 'bóng đèn', 'đèn')}
CONTAINERS = {'tray': ('tray', 'khay', 'khay trứng', 'egg tray'), 'box': ('box', 'hộp'), 'bin': ('bin', 'bowl', 'cup', 'thùng', 'bát', 'cốc')}
SIDES = {'left': ('left', 'trái'), 'right': ('right', 'phải'), 'front': ('front', 'forward', 'phía trước'), 'back': ('back', 'behind', 'phía sau')}
PICK = ('pick up', 'pickup', 'pick', 'grab', 'grasp', 'take', 'lift', 'nhặt', 'gắp', 'cầm', 'lấy')
PLACE = ('place', 'put', 'move', 'drop', 'bring', 'transfer', 'đặt', 'bỏ', 'để', 'chuyển', 'đưa', 'di chuyển', 'thả')
UNSUPPORTED = ('throw', 'push', 'stack', 'pour', 'cut', 'rotate', 'fold', 'open the', 'close the', 'ném', 'đẩy', 'xếp chồng', 'rót', 'cắt', 'xoay', 'gấp')
NEGATION = ('do not', "don't", 'never', 'stop', 'đừng', 'không được', 'dừng')


def normalize(text: str) -> str:
    text = unicodedata.normalize('NFC', str(text or '')).lower()
    return ' '.join(re.sub(r'[^\w\s\']', ' ', text).split())


def _find(text: str, words) -> int:
    """Index of the first whole-word occurrence of any of `words`, or -1."""
    hits = [m.start() for word in words if (m := re.search(rf'(?<!\w){re.escape(word)}(?!\w)', text))]
    return min(hits) if hits else -1


def _first(text: str, table: dict) -> str | None:
    found = [(at, key) for key, words in table.items() if (at := _find(text, words)) >= 0]
    return min(found)[1] if found else None


def refuse(code: str, reason: str) -> dict:
    return {'ok': False, 'code': code, 'reason': reason}


def _task(intent: str, target: dict, destination: dict | None) -> dict:
    """The task as a structure the vision and the planner share: PICK(selector) then PLACE(selector). Nothing downstream looks at the words of the prompt again."""
    steps = [{'action': 'PICK', 'selector': {'class': target['shape'], 'color': target['color'], 'count': 1}}]
    if destination:
        steps.append({'action': 'PLACE', 'selector': dict(destination)})
    return {'ok': True, 'intent': intent, 'object': target, 'destination': destination, 'steps': steps}


def parse(prompt: str) -> dict:
    """{'ok': True, 'intent': 'pick'|'pick_place', 'object': {color, shape}, 'destination': None|{type, color, side}} or a refusal."""
    text = normalize(prompt)
    if not text:
        return refuse('EMPTY', 'Hãy nhập yêu cầu, ví dụ "Pick up the red block and put it in the tray".')
    if len(text) > 300:
        return refuse('TOO_LONG', 'Yêu cầu dài quá 300 ký tự.')
    if _find(text, NEGATION) >= 0:
        return refuse('NEGATION', 'Yêu cầu có phủ định hoặc "dừng". Dùng nút STOP để dừng robot.')
    if _find(text, UNSUPPORTED) >= 0:
        return refuse('UNSUPPORTED_ACTION', 'Chỉ hỗ trợ gắp (pick) và gắp-đặt (pick and place).')
    pick_at, place_at = _find(text, PICK), _find(text, PLACE)
    if pick_at < 0 and place_at < 0:
        return refuse('NO_INTENT', 'Không thấy động từ gắp hoặc đặt (pick up, put, move, gắp, đặt, chuyển…).')
    steps_at = [m for m in re.finditer(r'(?<!\w)(and then|then|after that|afterwards|sau đó|rồi|tiếp theo)(?!\w)', text)]
    for m in steps_at:       # "pick X then place it in Y" is ONE task; a second pick verb after the separator makes it a second one
        if _find(text[m.end():], PICK) >= 0:
            first, second = parse(text[:m.start()]), parse(text[m.end():])
            return {**refuse('MULTI_TASK', 'Mỗi lần Run chỉ thực hiện một cặp gắp-đặt; hãy chạy lần lượt từng bước.'), 'steps': [t.get('steps') or t for t in (first, second)]}

    # split "what" from "where": the destination starts at a preposition, or at a container / side word
    cut = re.search(r'(?<!\w)(into|in to|onto|inside|in|on|to|at|vào|lên|sang|qua|về|đến|tới|ở)(?!\w)', text)
    what, where = (text[:cut.start()], text[cut.end():]) if cut else (text, '')
    if not where and place_at >= 0:
        side_at = _find(text, [w for words in SIDES.values() for w in words])
        if side_at >= 0:
            what, where = text[:side_at], text[side_at:]

    colors_in_what = [c for c, words in COLORS.items() if _find(what, words) >= 0]
    if len(colors_in_what) > 1:
        return refuse('MULTI_OBJECT', 'Mỗi lần chỉ gắp một vật.')
    counted = [NUMBERS[w] if w in NUMBERS else int(w) for w in re.findall(r"(?<!\w)(\d{1,2}|" + '|'.join(map(re.escape, NUMBERS)) + r")(?!\w)", what) if w in NUMBERS or w.isdigit()]
    plural = re.search(r'(?<!\w)(blocks|cubes|objects|items|things)(?!\w)', what)
    count = max(counted) if counted else (2 if plural else 1)
    if count > 1:
        return {**refuse('MULTI_OBJECT', f'Yêu cầu có {count if counted else "nhiều"} vật. Mỗi lần Run chỉ gắp một vật; hãy chạy lần lượt từng vật.'), 'count': count}
    target = {'color': colors_in_what[0] if colors_in_what else None, 'shape': _first(what, SHAPES)}
    if target['shape'] is None and target['color'] is None:
        return refuse('NO_OBJECT', 'Chưa rõ gắp vật nào (ví dụ "the red block", "khối xanh lá").')
    target['shape'] = target['shape'] or 'object'

    if not where:
        if place_at >= 0 and pick_at < 0:
            return refuse('NO_DESTINATION', 'Chưa rõ đặt vào đâu (khay, hộp, bên trái, bên phải…).')
        if place_at >= 0:
            return refuse('NO_DESTINATION', 'Có yêu cầu đặt nhưng chưa rõ đặt vào đâu.')
        return _task('pick', target, None)

    side, container, color = _first(where, SIDES), _first(where, CONTAINERS), _first(where, COLORS)
    if container:
        destination = {'type': container, 'color': color, 'side': None}
    elif side:
        destination = {'type': 'side', 'color': None, 'side': side}
    else:
        return refuse('UNKNOWN_DESTINATION', 'Không hiểu nơi đặt. Hỗ trợ: tray/khay, box/hộp, bin/thùng, left, right, front, back.')
    return _task('pick_place', target, destination)


def describe(task: dict) -> str:
    colors = {**COLOR_NAMES, **{name: name for name in COLORS if name not in COLOR_NAMES}, None: ''}
    name = {'block': 'khối', 'halogen': 'bóng đèn halogen'}.get(task['object']['shape'], 'vật') + f" {colors[task['object']['color']]}".rstrip()
    dest = task.get('destination')
    if not dest:
        return f'Gắp {name}, nhấc lên rồi đặt lại chỗ cũ'
    if dest['type'] == 'side':
        where = {'left': 'sang bên trái', 'right': 'sang bên phải', 'front': 'ra phía trước', 'back': 'ra phía sau'}[dest['side']]
    else:
        where = 'vào ' + {'tray': 'khay', 'box': 'hộp', 'bin': 'thùng'}[dest['type']] + (f" {colors[dest['color']]}" if dest['color'] else '')
    return f'Gắp {name} và đặt {where}'
