# VLA Model Demo

Operator screen **AI Models / VLA**: import a pretrained vision-language-action checkpoint from Hugging Face, type a prompt, run one real inference, read the predicted actions.
It is inference only. Nothing is sent to a robot, a simulator, the Edge Agent or the Education API. No training, data collection, camera or closed loop.

## Setup (once per computer)
    bash vla/setup-vla.sh                                  # new environment, downloads torch + CUDA (several GB)
    bash vla/setup-vla.sh --from /path/to/lerobot/python   # reuse an existing LeRobot environment (0.6.1 or newer)
From an installed package the script is at `/opt/VISTA Lab Station/resources/app.asar.unpacked/vla/setup-vla.sh`.
The environment is `~/.local/share/vista-vla/venv` (override: `VISTA_VLA_HOME`, or `VISTA_VLA_PYTHON` for the interpreter). Then use **Import model** once (needs network); inference itself runs offline.

## Verified model
| | |
|---|---|
| Repository | `Elbarbary/so101_smolvla` @ `3df582afb90979b9f31294c2a149f8cd4a61eb58` |
| Architecture | SmolVLA (backbone `HuggingFaceTB/SmolVLM2-500M-Video-Instruct`, processor files only; weights are in the checkpoint) |
| Size / license | 1198 MB safetensors, Apache-2.0 |
| Inputs | `observation.state` (6), images `top` + `wrist` (+ one masked `empty_camera_0` the model adds itself), task text |
| Output | 50 steps x 6 joint targets, dataset units (degrees; gripper 0-100) |
| Hardware used | GTX 1650 4 GB: load about 17-20 s, inference about 1 s per run. CPU also works for SmolVLA of this size (about 9 s) |

## Observation used
The demo has no camera. `samples/` holds three recorded frames (two images + six joint values) from `lerobot/svla_so100_pickplace` (Apache-2.0), the dataset the checkpoint was trained on;
`samples/samples.json` records dataset revision, episode and frame. The UI says they are recorded samples, not the state of the user's robot.

## How the model was chosen (2026-12-14, offline comparison, seed 0, the recorded task as prompt)
Mean absolute error of the 50 predicted steps against the recorded actions, on the three samples:

| Model | s1 | s2 | s3 |
|---|---|---|---|
| `Elbarbary/so101_smolvla` | 1.91 | 1.97 | 1.55 |
| `Zekai-Chen/smolvla_so100_pickplace_ft_2cam` | 27.06 | 21.05 | 36.07 |
| "do not move" baseline | 12.69 | 18.26 | 3.81 |

The second one was rejected: it was trained with an older joint convention (its normaliser means differ from the current dataset by about 200 degrees).
These samples are part of the training data, so the numbers show that inputs and outputs are wired correctly; they are **not** a measure of how well the model would perform on a real robot.

## Test
    node --test tests/vla-demo.test.cjs         # wrapper, gates, no robot path
    node scripts/vla-demo-e2e.cjs out/          # real app: sign-in (local stand-in), import, three inferences; needs the environment above

## AI Task
`ai_worker.py` (plan: hybrid / ACT / SmolVLA) and `ai_execute.py` (station follower) are described in `docs/desktop/AI_VLA.md`. YOLO is optional: `pip install ultralytics` in this environment and set `VISTA_YOLO_WEIGHTS`.
