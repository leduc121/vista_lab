"""VLA model demo worker: import a pretrained Hugging Face vision-language-action checkpoint, then run ONE real inference for a prompt.

It only predicts numbers. It has no serial, Edge, API or motor code: nothing it returns is ever sent to a robot.
The observation (two camera images and the six joint values) is a recorded sample shipped next to this file (samples/samples.json says where it came from).

    python vla_demo.py status
    python vla_demo.py import --repo OWNER/NAME [--revision REV]      # downloads from Hugging Face
    python vla_demo.py run --model OWNER/NAME --sample ID --prompt "..." [--seed N] [--device auto|cuda|cpu]   # offline

Every line on stdout is one JSON object: {"type": "progress" | "result" | "error", ...}. Repository code is never executed; only safetensors weights are read.
"""
from __future__ import annotations

import argparse
import fnmatch
import hashlib
import json
import os
import re
import sys
import threading
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
HOME = Path(os.environ.get('VISTA_VLA_HOME') or Path.home() / '.local/share/vista-vla')
REGISTRY = HOME / 'models.json'
REPO_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}/[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$')
REVISION_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_./-]{0,99}$')
SUPPORTED = ('smolvla', 'act')
MODEL_FILES = ['config.json', 'model.safetensors', 'policy_preprocessor*', 'policy_postprocessor*', 'train_config.json', 'README.md']
PROCESSOR_FILES = ['*.json', '*.txt', '*.model']           # tokenizer + image processor of the backbone; its weights are inside the policy checkpoint
MAX_MODEL_BYTES = 4 * 1024 ** 3


class Refused(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def emit(kind, **data):
    print(json.dumps({'type': kind, **data}, ensure_ascii=False), flush=True)


def samples():
    return json.loads((HERE / 'samples/samples.json').read_text())


def registry():
    try:
        return json.loads(REGISTRY.read_text())
    except (OSError, ValueError):
        return {}


def runtime():
    try:
        import torch, transformers, lerobot   # noqa: F401
    except ImportError as error:
        return {'ready': False, 'missing': error.name}
    gpu = torch.cuda.is_available()
    return {'ready': True, 'torch': torch.__version__, 'transformers': transformers.__version__, 'lerobot': getattr(lerobot, '__version__', 'unknown'),
            'device': 'cuda' if gpu else 'cpu', 'gpu': torch.cuda.get_device_name(0) if gpu else None}


def sha256(path):
    digest = hashlib.sha256()
    with open(path, 'rb') as handle:
        for block in iter(lambda: handle.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def expected_digests(info):
    """What the pinned commit says each file must contain: the LFS SHA-256 for large files, the git blob id for the others."""
    out = {}
    for f in info.siblings:
        lfs = getattr(f, 'lfs', None)
        sha = getattr(lfs, 'sha256', None) or (lfs.get('sha256') if isinstance(lfs, dict) else None)
        blob = getattr(f, 'blob_id', None)
        if sha:
            out[f.rfilename] = ('sha256', sha, f.size or 0)
        elif blob:
            out[f.rfilename] = ('git', blob, f.size or 0)
    return out


def git_blob_id(path):
    digest = hashlib.sha1(f'blob {Path(path).stat().st_size}\0'.encode())
    with open(path, 'rb') as handle:
        for block in iter(lambda: handle.read(1 << 20), b''):
            digest.update(block)
    return digest.hexdigest()


def manifest(folder, expected, patterns, prefix=''):
    """SHA-256 of every file this import is responsible for, each first compared with the pinned commit. The station re-checks them before every use."""
    out = {}
    for name, (kind, wanted, _) in sorted(expected.items()):
        if not any(fnmatch.fnmatch(name, pattern) for pattern in patterns):
            continue
        path = Path(folder) / name
        if not path.is_file():
            raise Refused('INTEGRITY_MISMATCH', f'Thiếu file sau khi tải: {name}.')
        actual = sha256(path)
        if (actual if kind == 'sha256' else git_blob_id(path)) != wanted:
            raise Refused('INTEGRITY_MISMATCH', f'File {name} không khớp với commit đã ghim.')
        out[prefix + name] = actual
    return out


def download_files(snapshot_download, repo, revision, patterns, expected, label):
    """Download with byte progress read from the Hugging Face cache itself. A size that is not known is not reported, so no percentage is invented."""
    from huggingface_hub import constants
    blobs = Path(constants.HF_HUB_CACHE) / f"models--{repo.replace('/', '--')}" / 'blobs'
    wanted = {name: e for name, e in expected.items() if any(fnmatch.fnmatch(name, pattern) for pattern in patterns)}
    total = sum(size for _, _, size in wanted.values())
    done = threading.Event()

    def size_of(path):
        try:
            return path.stat().st_size
        except OSError:
            return 0

    def present():
        count = 0
        for _, digest, size in wanted.values():
            whole = blobs / digest
            count += min(size, size_of(whole) if whole.exists() else max([size_of(p) for p in blobs.glob(f'{digest}*.incomplete')], default=0))
        return count

    def watch():
        while not done.wait(0.5):
            emit('progress', phase='download', stage=label, downloaded=present(), total=total or None)

    watcher = threading.Thread(target=watch, daemon=True)
    emit('progress', phase='download', stage=label, downloaded=present(), total=total or None)
    watcher.start()
    try:
        folder = Path(snapshot_download(repo, revision=revision, allow_patterns=patterns))
    finally:
        done.set()
        watcher.join(timeout=2)
    emit('progress', phase='download', stage=label, downloaded=present(), total=total or None)
    return folder


def visual_features(config):
    return sorted(key for key in (config.get('input_features') or {}) if key.startswith('observation.images.'))


def check_contract(config, preprocessor):
    """The checkpoint must take exactly what the recorded sample can provide. Nothing is padded, invented or dropped."""
    if config.get('type') not in SUPPORTED:
        raise Refused('UNSUPPORTED_ARCHITECTURE', f"Chỉ hỗ trợ kiến trúc {', '.join(SUPPORTED)}; checkpoint này là {config.get('type')!r}.")
    state = (config.get('input_features') or {}).get('observation.state', {}).get('shape')
    action = (config.get('output_features') or {}).get('action', {}).get('shape')
    if state != [6] or action != [6]:
        raise Refused('INCOMPATIBLE_SCHEMA', f'Cần state 6 giá trị và action 6 giá trị (SO-100/SO-101); checkpoint: state {state}, action {action}.')
    if config.get('type') == 'act':
        # ACT names its own cameras; ai_worker.py asks the operator for exactly those views
        if not 1 <= len(visual_features(config)) <= 2:
            raise Refused('INCOMPATIBLE_CAMERAS', 'Checkpoint ACT phải dùng 1 hoặc 2 camera.')
        return
    rename = next((step.get('config', {}).get('rename_map') or {} for step in preprocessor.get('steps', []) if step.get('registry_name') == 'rename_observations_processor'), {})
    provided = {rename.get(f'observation.images.{camera}', f'observation.images.{camera}') for camera in samples()['cameras']}
    # LeRobot fills `empty_camera_N` itself (masked padding the checkpoint was trained with); every real camera must come from the sample
    missing = [key for key in visual_features(config) if key not in provided and not key.startswith('observation.images.empty_camera_')]
    if missing:
        raise Refused('INCOMPATIBLE_CAMERAS', f"Checkpoint cần thêm ảnh mà mẫu không có: {', '.join(missing)}.")


def import_model(repo, revision, backbone_revision=None):
    if not REPO_RE.match(repo) or not REVISION_RE.match(revision) or '..' in revision:
        raise Refused('BAD_REPOSITORY', 'Nhập repository dạng owner/name và revision hợp lệ.')
    from huggingface_hub import HfApi, hf_hub_download, snapshot_download
    emit('progress', phase='prepare', stage='Đọc thông tin repository…')
    try:
        info = HfApi().model_info(repo, revision=revision, files_metadata=True)
    except Exception as error:
        raise Refused('REPOSITORY_UNAVAILABLE', f'Không đọc được repository trên Hugging Face ({type(error).__name__}).') from None
    sizes = {f.rfilename: f.size or 0 for f in info.siblings}
    if 'config.json' not in sizes or 'model.safetensors' not in sizes:
        raise Refused('NOT_A_POLICY', 'Repository không có config.json và model.safetensors ở thư mục gốc.')
    if sizes['model.safetensors'] > MAX_MODEL_BYTES:
        raise Refused('TOO_LARGE', 'Checkpoint lớn hơn 4 GB.')
    config = json.loads(Path(hf_hub_download(repo, 'config.json', revision=info.sha)).read_text())
    preprocessor = json.loads(Path(hf_hub_download(repo, 'policy_preprocessor.json', revision=info.sha)).read_text())
    check_contract(config, preprocessor)
    expected = expected_digests(info)
    folder = download_files(snapshot_download, repo, info.sha, MODEL_FILES, expected, f"Tải checkpoint ({sizes['model.safetensors'] / 1e6:.0f} MB)…")
    try:
        from lerobot.configs.policies import PreTrainedConfig
        from lerobot.policies.smolvla.configuration_smolvla import SmolVLAConfig   # noqa: F401  registers the "smolvla" config type
        from lerobot.policies.act.configuration_act import ACTConfig   # noqa: F401
        PreTrainedConfig.from_pretrained(folder)          # a config written by another LeRobot version is refused now, not at the first run
    except ImportError:
        raise
    except Exception as error:
        raise Refused('INCOMPATIBLE_VERSION', f'Checkpoint được lưu bằng phiên bản LeRobot không tương thích ({type(error).__name__}).') from None
    backbone = backbone_revision = backbone_folder = None
    if config['type'] == 'smolvla':
        emit('progress', phase='prepare-local', stage='Tải tokenizer và image processor của backbone…')
        backbone = config.get('vlm_model_name')
        if not backbone or not REPO_RE.match(backbone):
            raise Refused('NOT_A_POLICY', 'config.json không khai báo backbone hợp lệ.')
        if backbone_revision is not None and not re.fullmatch(r'[0-9a-f]{40}', backbone_revision):
            raise Refused('BAD_REPOSITORY', 'Revision của backbone phải là commit 40 ký tự.')
        backbone_info = HfApi().model_info(backbone, revision=backbone_revision, files_metadata=True)     # the school's pin when given, else the current commit
        backbone_revision = backbone_revision or backbone_info.sha
        backbone_expected = expected_digests(backbone_info)
        backbone_folder = str(download_files(snapshot_download, backbone, backbone_revision, PROCESSOR_FILES, backbone_expected, 'Tải tokenizer và image processor của backbone…'))
    emit('progress', phase='verify', stage='Kiểm tra SHA-256 các file…')
    files = manifest(folder, expected, MODEL_FILES)
    if backbone_folder:
        files.update(manifest(backbone_folder, backbone_expected, PROCESSOR_FILES, prefix='backbone:'))
    card = info.card_data
    record = {
        'repo': repo, 'revision': info.sha, 'path': str(folder), 'architecture': config['type'], 'license': (card.license if card else None) or 'unknown',
        'datasets': [d for d in ([card.datasets] if card and isinstance(card.datasets, str) else (card.datasets if card else None) or [])], 'sizeBytes': sizes['model.safetensors'], 'sha256': files['model.safetensors'], 'files': files,
        'backbone': backbone, 'backboneRevision': backbone_revision, 'backbonePath': backbone_folder, 'cameras': visual_features(config), 'chunkSize': config.get('chunk_size'),
        'importedAt': time.strftime('%Y-%m-%dT%H:%M:%S%z'),
    }
    HOME.mkdir(parents=True, exist_ok=True)
    models = registry()
    models[repo] = record
    REGISTRY.write_text(json.dumps(models, indent=1))
    emit('result', model=record)


def infer(repo, sample_id, prompt, seed, device):
    record = registry().get(repo)
    if not record:
        raise Refused('MODEL_NOT_IMPORTED', 'Model này chưa được import.')
    prompt = ' '.join(prompt.split())
    if not prompt or len(prompt) > 300:
        raise Refused('BAD_PROMPT', 'Nhập prompt từ 1 đến 300 ký tự.')
    source = samples()
    sample = next((s for s in source['samples'] if s['id'] == sample_id), None)
    if not sample:
        raise Refused('UNKNOWN_SAMPLE', 'Không có observation mẫu này.')
    import numpy as np
    import torch
    from PIL import Image
    from lerobot.configs.policies import PreTrainedConfig
    from lerobot.policies.factory import make_pre_post_processors
    from lerobot.policies.smolvla.modeling_smolvla import SmolVLAPolicy

    if device == 'auto':
        device = 'cuda' if torch.cuda.is_available() else 'cpu'
    if device == 'cuda' and not torch.cuda.is_available():
        raise Refused('NO_GPU', 'Không có GPU CUDA.')
    if record['architecture'] != 'smolvla':
        raise Refused('UNSUPPORTED_ARCHITECTURE', 'Demo này chỉ chạy SmolVLA; chạy ACT ở mục AI Task.')
    folder = Path(record['path'])
    if not (folder / 'model.safetensors').is_file():
        raise Refused('MODEL_FILES_MISSING', 'File checkpoint không còn trên máy; hãy import lại.')

    emit('progress', stage=f'Nạp mô hình lên {device.upper()}…')
    started = time.monotonic()
    config = PreTrainedConfig.from_pretrained(folder)
    config.device = device
    config.vlm_model_name = record['backbonePath']   # the pinned local copy: offline, and never a newer revision
    config.load_vlm_weights = False        # the whole network, backbone included, comes from the checkpoint below; strict=True fails on any missing weight
    policy = SmolVLAPolicy.from_pretrained(folder, config=config, strict=True)
    policy.eval()
    preprocessor, postprocessor = make_pre_post_processors(policy.config, pretrained_path=str(folder), preprocessor_overrides={'device_processor': {'device': device},
                                                                                                          'tokenizer_processor': {'tokenizer_name': record['backbonePath']}})
    load_seconds = time.monotonic() - started

    emit('progress', stage='Đang suy luận…')
    image = lambda camera: torch.from_numpy(np.asarray(Image.open(HERE / 'samples' / sample['images'][camera]).convert('RGB')).copy()).permute(2, 0, 1).float() / 255
    observation = {f'observation.images.{camera}': image(camera) for camera in source['cameras']}
    observation['observation.state'] = torch.tensor(sample['state'], dtype=torch.float32)
    observation['task'] = prompt
    torch.manual_seed(seed)
    started = time.monotonic()
    with torch.inference_mode():
        chunk = policy.predict_action_chunk(preprocessor(observation))
        actions = postprocessor(chunk).squeeze(0).cpu().float().numpy()
    if device == 'cuda':
        torch.cuda.synchronize()
    inference_seconds = time.monotonic() - started
    if actions.ndim != 2 or actions.shape[1] != 6 or not np.isfinite(actions).all():
        raise Refused('BAD_OUTPUT', f'Model trả về output không hợp lệ: shape {list(actions.shape)}.')
    emit('result', model={k: record[k] for k in ('repo', 'revision', 'architecture', 'license', 'datasets', 'sha256', 'backbone', 'backboneRevision')},
         prompt=prompt, seed=seed, device=device, gpu=torch.cuda.get_device_name(0) if device == 'cuda' else None,
         loadSeconds=round(load_seconds, 2), inferenceSeconds=round(inference_seconds, 3), jointNames=source['jointNames'],
         sample={'id': sample['id'], 'state': sample['state'], 'recordedTask': sample['recordedTask'], 'episode': sample['episode'], 'frame': sample['frame'],
                 'dataset': source['dataset'], 'datasetRevision': source['datasetRevision']},
         actions=[[round(float(v), 4) for v in row] for row in actions],
         execution='NOT_EXECUTED')


def main(argv=None):
    parser = argparse.ArgumentParser(prog='vista-vla-demo')
    sub = parser.add_subparsers(dest='command', required=True)
    sub.add_parser('status')
    imp = sub.add_parser('import')
    imp.add_argument('--repo', required=True)
    imp.add_argument('--revision', default='main')
    imp.add_argument('--backbone-revision', default=None)
    run = sub.add_parser('run')
    run.add_argument('--model', required=True)
    run.add_argument('--sample', required=True)
    run.add_argument('--prompt', required=True)
    run.add_argument('--seed', type=int, default=0)
    run.add_argument('--device', choices=['auto', 'cuda', 'cpu'], default='auto')
    args = parser.parse_args(argv)
    os.environ.setdefault('HF_HUB_DISABLE_TELEMETRY', '1')
    if args.command == 'run':
        os.environ['HF_HUB_OFFLINE'] = '1'       # inference never goes to the network
        os.environ['TRANSFORMERS_OFFLINE'] = '1'
    try:
        if args.command == 'status':
            return emit('result', runtime=runtime(), models=list(registry().values()), samples=samples())
        if args.command == 'import':
            return import_model(args.repo, args.revision, args.backbone_revision)
        return infer(args.model, args.sample, args.prompt, args.seed, args.device)
    except Refused as error:
        emit('error', code=error.code, message=str(error))
    except ImportError as error:
        emit('error', code='RUNTIME_MISSING', message=f'Môi trường VLA thiếu gói {error.name}. Chạy vla/setup-vla.sh.')
    except MemoryError:
        emit('error', code='OUT_OF_MEMORY', message='Không đủ bộ nhớ để chạy mô hình.')
    except Exception as error:
        text = str(error)
        if 'out of memory' in text.lower():
            emit('error', code='OUT_OF_MEMORY', message='GPU không đủ bộ nhớ. Đóng ứng dụng đang dùng GPU rồi chạy lại.')
        else:
            emit('error', code='INFERENCE_FAILED', message=f'{type(error).__name__}: {text[:300]}')
    return 1


if __name__ == '__main__':
    sys.exit(main() or 0)
