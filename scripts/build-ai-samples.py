"""Rebuild vla/samples_ai/: recorded ACT observations, recorded SmolVLA observations and one synthetic table scene for the vision + IK pipeline.

    ~/.local/share/vista-vla/venv/bin/python scripts/build-ai-samples.py      # needs network once
"""
import json
from pathlib import Path

import av
import cv2
import numpy as np
import pyarrow.parquet as pq
from huggingface_hub import hf_hub_download

ROOT = Path(__file__).resolve().parents[1] / 'vla'
OUT = ROOT / 'samples_ai'
ACT_DATASET, ACT_REVISION = 'lichtphyz/rollout_act_v3_aug_desktop', '195d250ad1ad933981ad5d0a17a87478bd94c350'


def get(name):
    return hf_hub_download(ACT_DATASET, name, repo_type='dataset', revision=ACT_REVISION)


def frames(path, wanted):
    with av.open(path) as video:
        for index, frame in enumerate(video.decode(video=0)):
            if index in wanted:
                yield index, frame.to_ndarray(format='rgb24')
            if index >= max(wanted):
                return


def save(name, rgb):
    cv2.imwrite(str(OUT / name), cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 92])
    return name


def act_samples():
    table = pq.read_table(get('data/chunk-000/file-000.parquet')).to_pydict()
    wanted = {0: 'a1', 120: 'a2', 210: 'a3'}
    images = {slot: dict(frames(get(f'videos/observation.images.{slot}/chunk-000/file-000.mp4'), set(wanted))) for slot in ('front', 'wrist')}
    for index, key in wanted.items():
        row = table['index'].index(index)
        front, wrist = save(f'{key}-front.jpg', images['front'][index]), save(f'{key}-wrist.jpg', images['wrist'][index])
        yield {'id': key, 'for': 'act', 'label': f'ACT · robot của tác giả, frame {index}', 'state': [round(float(v), 3) for v in table['observation.state'][row]],
               'recordedAction': [round(float(v), 3) for v in table['action'][row]], 'prompt': 'Pick up the block and put it in the bin.',
               # jenyao/so101_act_policy calls its wrist camera "handeye": the same frame, from a different robot than it was trained on
               'images': {'front': front, 'wrist': wrist, 'handeye': wrist}, 'source': f'{ACT_DATASET}@{ACT_REVISION[:10]} (apache-2.0)'}


def smolvla_samples():
    source = json.loads((ROOT / 'samples/samples.json').read_text())
    for sample in source['samples']:
        images = {}
        for slot, name in sample['images'].items():
            images[slot] = save(f"{sample['id']}-{slot}.jpg", cv2.cvtColor(cv2.imread(str(ROOT / 'samples' / name)), cv2.COLOR_BGR2RGB))
        yield {'id': sample['id'], 'for': 'smolvla', 'label': f"SmolVLA · dataset huấn luyện, episode {sample['episode']}", 'state': sample['state'],
               'prompt': sample['recordedTask'], 'images': images, 'source': f"{source['dataset']}@{source['datasetRevision'][:10]} (apache-2.0)"}


def table_scene():
    """A drawn top view with a red, a green block and a blue tray, and the exact camera -> table mapping it was drawn with."""
    rng = np.random.default_rng(7)
    img = np.clip(np.full((480, 640, 3), (188, 186, 180), dtype=np.int16) + rng.integers(-6, 7, (480, 640, 1)), 0, 255).astype(np.uint8)

    def block(center, size, angle, color):
        points = cv2.boxPoints((center, (size, size), angle)).astype(np.int32)
        cv2.fillPoly(img, [points + 4], (140, 138, 134))
        cv2.fillPoly(img, [points], color)

    block((250, 250), 40, 12, (205, 35, 35))
    block((390, 300), 38, -20, (30, 160, 60))
    cv2.rectangle(img, (440, 120), (600, 250), (35, 90, 210), 14)
    cv2.putText(img, 'SYNTHETIC DEMO SCENE', (16, 462), cv2.FONT_HERSHEY_SIMPLEX, 0.55, (90, 90, 90), 1, cv2.LINE_AA)

    def xy(u, v):
        return [round(0.33 - v / 480 * 0.19, 4), round((320 - u) / 640 * 0.32, 4)]

    corners = [(80, 60), (560, 60), (560, 420), (80, 420)]
    homography, _ = cv2.findHomography(np.array(corners, float), np.array([xy(*c) for c in corners]))
    calibration = {'matrix': homography.tolist(), 'imageSize': [640, 480], 'tableZ': 0.0, 'rmsMm': 0.0, 'synthetic': True,
                   'points': [{'pixel': list(c), 'xy': xy(*c)} for c in corners]}
    return {'id': 'table', 'for': 'hybrid', 'label': 'Vision + IK · cảnh mô phỏng (khối đỏ, khối xanh lá, khay xanh dương)', 'state': None,
            'prompt': 'Move the red block into the tray.', 'images': {'top': save('table-top.jpg', img)}, 'calibration': calibration, 'source': 'drawn by scripts/build-ai-samples.py'}


if __name__ == '__main__':
    OUT.mkdir(exist_ok=True)
    data = {'jointNames': ['shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll', 'gripper'], 'samples': [table_scene(), *act_samples(), *smolvla_samples()]}
    (OUT / 'samples.json').write_text(json.dumps(data, indent=1, ensure_ascii=False) + '\n')
    print(len(data['samples']), 'samples')
