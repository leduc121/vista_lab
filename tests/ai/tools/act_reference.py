"""Reference test of a checkpoint on observations taken from ITS OWN training dataset (not run by the unit tests: it needs the dataset's first video bytes, see README in
~/Code/vistadesktop/reference). It compares three things for the same observation: (1) LeRobot's own rollout path (prepare_observation_for_inference -> preprocessor ->
policy.select_action -> postprocessor, as lerobot/rollout/inference/sync.py does it), (2) VISTA's `rollout-server` (the real subprocess, images as PNG and as JPEG 0.92 data URLs,
exactly what the panel sends), (3) the actions the dataset recorded after that frame."""
import base64, io, json, subprocess, sys, time
from pathlib import Path
import numpy as np
import av
import pyarrow.parquet as pq
import torch
from PIL import Image

HERE = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(HERE / 'vla'))
REF = Path.home() / 'Code/vistadesktop/reference/manatoboys-dataset'
REPO = sys.argv[1] if len(sys.argv) > 1 else 'manatoboys/act_so101_pick_place'
FRAMES = [int(v) for v in (sys.argv[2].split(',') if len(sys.argv) > 2 else '0,150,300,380,400'.split(','))]


def decode(path, want):
    out, c = {}, av.open(str(path))
    try:
        for i, f in enumerate(c.decode(c.streams.video[0])):
            if i in want:
                out[i] = f.to_ndarray(format='rgb24')
            if len(out) == len(want):
                break
    except av.error.InvalidDataError:        # the file is only the first bytes of the video
        pass
    return out


def url(image, fmt):
    b = io.BytesIO()
    Image.fromarray(image).save(b, fmt, **({'quality': 92} if fmt == 'JPEG' else {}))
    return f'data:image/{fmt.lower()};base64,' + base64.b64encode(b.getvalue()).decode()


d = pq.read_table(REF / 'data/chunk-000/file-000.parquet').to_pydict()
ep = np.array(d['episode_index']); state = np.array(d['observation.state']); action = np.array(d['action'])
m0 = np.where(ep == 0)[0]
imgs = {cam: decode(REF / f'videos/{cam}_head.mp4', set(FRAMES)) for cam in ('top', 'wrist')}

import ai_worker
from vla_demo import registry
record = registry()[REPO]
policy, pre, post, device, _ = ai_worker.load_policy(record, 'auto')
results = []
proc = subprocess.Popen([sys.executable, str(HERE / 'vla/ai_worker.py'), 'rollout-server'], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, env={**__import__('os').environ, 'HF_HUB_OFFLINE': '1'})
proc.stdin.write(json.dumps({'op': 'open', 'model': REPO, 'device': 'auto'}) + '\n'); proc.stdin.flush()
def read():
    while True:
        line = proc.stdout.readline()
        if line.startswith('{'):
            return json.loads(line)
while read()['type'] != 'ready':
    pass
seq = 0
for t in FRAMES:
    i = m0[t]; s = state[i].astype(np.float32)
    if len(sys.argv) > 3:      # a state of THIS robot in place of the recorded one: how far the actions move when only the proprioception is out of the training range
        s = np.array(json.loads(sys.argv[3]), dtype=np.float32)
    obs = {'observation.images.top': imgs['top'][t].copy(), 'observation.images.wrist': imgs['wrist'][t].copy(), 'observation.state': s.copy()}
    with torch.inference_mode():
        policy.reset(); pre.reset(); post.reset()
        batch = {}
        for k, v in obs.items():
            x = torch.from_numpy(v)
            if 'image' in k:
                x = x.float() / 255; x = x.permute(2, 0, 1).contiguous()
            batch[k] = x.unsqueeze(0).to(device)
        batch['task'] = ''; batch['robot_type'] = ''
        o = pre(batch)
        official = np.stack([post(policy.select_action(o)).squeeze(0).cpu().numpy() for _ in range(policy.config.n_action_steps)])
    truth = action[i:i + 100]
    row = {'frame': t, 'state': s.round(1).tolist(), 'shiftVsRecordedState_meanAbs': np.abs(official - action[i:i + 100][:len(official)]).mean(0).round(1).tolist()}
    for fmt in ('PNG', 'JPEG'):
        seq += 1
        proc.stdin.write(json.dumps({'op': 'step', 'seq': seq, 'state': s.tolist(), 'images': {'top': url(imgs['top'][t], fmt), 'wrist': url(imgs['wrist'][t], fmt)}}) + '\n'); proc.stdin.flush()
        r = read()
        while r.get('seq') != seq:
            r = read()
        if r['type'] == 'error':
            row[fmt] = r['code']; continue
        raw = np.array(r['raw'])
        row[fmt] = {'maxAbsDiffVsOfficial': np.abs(raw - official).max(0).round(3).tolist(), 'maxAbsVsDataset': np.abs(raw[:len(truth)] - truth[:len(raw)]).max(0).round(1).tolist()}
    row['officialVsDataset_meanAbs'] = np.abs(official[:len(truth)] - truth[:len(official)]).mean(0).round(1).tolist()
    row['gripper'] = {'official_min_max': [float(official[:, 5].min().round(1)), float(official[:, 5].max().round(1))], 'dataset_min_max': [float(truth[:, 5].min().round(1)), float(truth[:, 5].max().round(1))]}
    results.append(row)
proc.stdin.write(json.dumps({'op': 'close'}) + '\n'); proc.stdin.flush()
print(json.dumps(results, indent=1))
