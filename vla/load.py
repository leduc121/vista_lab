"""Static gravity load of the SO-101 arm, from the masses and centres of mass in the URDF the planner already uses (same joint chain as its forward kinematics).

torque[j] = d(potential energy)/d(q_j): the torque the servo of joint j must supply to hold the pose (N.m, sign = the direction gravity pulls). Used to choose, among the jaw tilts the
reference allows, the posture that asks least of the shoulder_lift and elbow_flex servos. It is a model of the arm's own weight only (no payload, no friction)."""
from __future__ import annotations

import numpy as np
import xml.etree.ElementTree as ET

import motion

CHAIN = ('shoulder_pan', 'shoulder_lift', 'elbow_flex', 'wrist_flex', 'wrist_roll')
G = 9.81
_cache = {}


def _vec(text):
    return np.array([float(x) for x in text.split()])


def _rpy(r, p, y):
    cr, sr, cp, sp, cy, sy = np.cos(r), np.sin(r), np.cos(p), np.sin(p), np.cos(y), np.sin(y)
    return np.array([[cy * cp, cy * sp * sr - sy * cr, cy * sp * cr + sy * sr], [sy * cp, sy * sp * sr + cy * cr, sy * sp * cr - cy * sr], [-sp, cp * sr, cp * cr]])


def _axis_rotation(axis, angle):
    a = axis / np.linalg.norm(axis)
    k = np.array([[0, -a[2], a[1]], [a[2], 0, -a[0]], [-a[1], a[0], 0]])
    return np.eye(3) + np.sin(angle) * k + (1 - np.cos(angle)) * k @ k


def _model():
    path = motion.model().urdf_path
    if path in _cache:
        return _cache[path]
    root = ET.parse(path).getroot()
    masses = {}
    for link in root.findall('link'):
        mass = link.find('inertial/mass')
        if mass is not None and float(mass.get('value')) > 0:
            masses[link.get('name')] = (float(mass.get('value')), _vec(link.find('inertial/origin').get('xyz')))
    joints = root.findall('joint')
    steps, cursor, seen = [], 'base_link', set()
    while True:
        nxt = [j for j in joints if j.find('parent').get('link') == cursor and j.get('name') not in seen and (j.get('name') in CHAIN or j.get('type') == 'fixed')]
        if not nxt:
            break
        joint = nxt[0]
        seen.add(joint.get('name'))
        origin = joint.find('origin')
        frame = np.eye(4)
        frame[:3, :3], frame[:3, 3] = _rpy(*_vec(origin.get('rpy'))), _vec(origin.get('xyz'))
        axis = _vec(joint.find('axis').get('xyz')) if joint.get('name') in CHAIN else None
        cursor = joint.find('child').get('link')
        steps.append((joint.get('name') if axis is not None else None, frame, axis, cursor))
    _cache[path] = (masses, steps)
    return _cache[path]


def potential(q_deg) -> float:
    masses, steps = _model()
    angles = dict(zip(CHAIN, np.radians(np.asarray(q_deg, float)[:5])))
    transform, energy = np.eye(4), 0.0
    if 'base_link' in masses:
        energy += masses['base_link'][0] * G * masses['base_link'][1][2]
    for name, frame, axis, child in steps:
        transform = transform @ frame
        if name is not None:
            rotation = np.eye(4)
            rotation[:3, :3] = _axis_rotation(axis, angles[name])
            transform = transform @ rotation
        if child in masses:
            energy += masses[child][0] * G * float((transform @ np.r_[masses[child][1], 1.0])[2])
    return energy


def torques(q_deg) -> np.ndarray:
    """Gravity torque on each of the five arm joints (N.m)."""
    q = np.asarray(q_deg, float)[:5]
    out = []
    for i in range(5):
        d = np.zeros(5)
        d[i] = 0.05
        out.append((potential(q + d) - potential(q - d)) / np.radians(0.1))
    return np.array(out)


def peak(q_deg) -> float:
    """The larger of the shoulder_lift and elbow_flex gravity torques: the two servos that carry the extended arm."""
    t = torques(q_deg)
    return float(max(abs(t[1]), abs(t[2])))
