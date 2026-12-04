"""Edge-signed attestation of a PHYSICAL SO-101 run. Independent of the MuJoCo attestation: its own domain string, its own key variables, its own event status. The
signature binds command, run, robot, runtime identity (the Thing), result and the attestation body, which names the device (hashed), the calibration digest and the
arming session. The server verifies it with its own key registry; an Edge never labels itself PHYSICAL_ROBOT. A fake follower is never signed for."""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import logging
import os
import stat
from typing import Any

logger = logging.getLogger(__name__)
DOMAIN = "vista-phys-attest-v1"


def attestation_message(command_id: str, run_id: str, robot_id: str, runtime_identity: str, result: str, attestation: str) -> bytes:
    return f"{DOMAIN}\n{command_id}\n{run_id}\n{robot_id}\n{runtime_identity}\n{result}\n{attestation}".encode("utf-8")


def load_signer(env: dict[str, str] | None = None) -> tuple[str, bytes] | None:
    """(kid, key) from VISTA_EDGE_PHYSICAL_ATTESTATION_KID and the 0600 base64 file VISTA_EDGE_PHYSICAL_ATTESTATION_KEY_FILE (>= 32 bytes). Anything missing or unsafe
    disables signing: the run still happens, but the server will label it UNVERIFIED_RUNTIME. The key is never logged or sent."""
    env = os.environ if env is None else env
    kid, path = env.get("VISTA_EDGE_PHYSICAL_ATTESTATION_KID", ""), env.get("VISTA_EDGE_PHYSICAL_ATTESTATION_KEY_FILE", "")
    if not kid or not path: return None
    try:
        if os.name != "nt" and os.stat(path).st_mode & (stat.S_IRWXG | stat.S_IRWXO):
            logger.warning("physical attestation key file is accessible by others; signing disabled"); return None
        with open(path, "r", encoding="utf-8") as handle: key = base64.b64decode(handle.read().strip(), validate=True)
    except (OSError, ValueError):
        logger.warning("physical attestation key unreadable; signing disabled"); return None
    if len(key) < 32:
        logger.warning("physical attestation key too short; signing disabled"); return None
    return kid, key


def build_attestation(*, device_id: str, calibration_digest: str, calibration_file_sha256: str, arm: str, strategy: str, arming_session_id: str,
                      steps: int, actions_sent: int, started_at_ms: int, ended_at_ms: int) -> str:
    body: dict[str, Any] = {"v": 1, "kind": "physical", "adapterMode": "so101_follower", "deviceKind": "so101_follower", "arm": arm,
                            "deviceIdSha256": hashlib.sha256(device_id.encode()).hexdigest(), "calibrationDigest": calibration_digest,
                            "calibrationFileSha256": calibration_file_sha256, "safeStop": strategy,
                            "armingSessionSha256": hashlib.sha256(arming_session_id.encode()).hexdigest(),
                            "steps": steps, "actionsSent": actions_sent, "startedAtMs": started_at_ms, "endedAtMs": ended_at_ms}
    return json.dumps(body, sort_keys=True, separators=(",", ":"))


def sign(signer: tuple[str, bytes], *, command_id: str, run_id: str, robot_id: str, runtime_identity: str, attestation: str, result: str = "completed") -> dict[str, str]:
    kid, key = signer
    signature = hmac.new(key, attestation_message(command_id, run_id, robot_id, runtime_identity, result, attestation), hashlib.sha256).hexdigest()
    return {"runId": run_id, "result": result, "kid": kid, "runtimeIdentity": runtime_identity, "attestation": attestation, "signature": signature}
