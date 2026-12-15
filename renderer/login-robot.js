// The SO-101 of the Web LMS Homepage hero, ported to the Electron renderer.
// Source of truth: web/robot-edu/src/components/home-lab/robotScene.ts (scene, materials, lights) and home-v2/V2Scene.tsx (hero camera rig, ready pose),
// home-v2/HeroChapter.tsx (joint callouts). Same URDF model (renderer/assets/so101/urdf) and the same unmodified STL meshes (byte-identical to the Web's
// public/assets/so101/meshes). Display only: no telemetry, no serial, no network. Assets are bundled with the app; nothing is fetched from the Internet.
import * as THREE from 'three';
import URDFLoader from 'urdf-loader';
import { STLLoader } from 'three/addons/loaders/STLLoader.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { readUrdf, readMesh, toArrayBuffer } from './twin-viewer.js';

const BACKGROUND = 0x0b1023;
const HERO = { azimuth: 0.78, elevation: 0.12, distance: 3.15, targetY: 0.47, targetZ: 0.12, fov: 26, fit: 1.05, ay: 0.52 };
const POSE = { Rotation: 0.4, Pitch: -0.6, Elbow: 1.0, Wrist_Pitch: 0.6, Wrist_Roll: 0, Jaw: 0.7 };   // the Homepage ready pose
const CALLOUTS = [['Rotation', 'Rotation'], ['Pitch', 'Pitch'], ['Elbow', 'Elbow'], ['Wrist_Pitch', 'Wrist pitch'], ['Jaw', 'Jaw']];

export async function mountLoginRobot(host) {
  host.classList.add('is-loading');
  const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: 'high-performance' });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.3;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(BACKGROUND);
  scene.fog = new THREE.Fog(BACKGROUND, 3.2, 7.5);
  scene.environmentIntensity = 0.32;
  const pmrem = new THREE.PMREMGenerator(renderer);
  scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
  pmrem.dispose();

  const printed = new THREE.MeshStandardMaterial({ color: 0x4a4d50, metalness: 0.18, roughness: 0.5 });
  const servo = new THREE.MeshStandardMaterial({ color: 0x121517, metalness: 0.45, roughness: 0.38 });
  const key = new THREE.SpotLight(0xfff4e8, 52, 10, Math.PI / 5.5, 0.6, 1.5);
  key.position.set(-2.2, 3.2, 2.6); key.castShadow = true; key.shadow.mapSize.set(1024, 1024); key.shadow.bias = -0.0004;
  const rim = new THREE.DirectionalLight(0xc4e7e5, 1.4); rim.position.set(2.4, 1.8, -2.6);
  const fill = new THREE.HemisphereLight(0xa3acc4, 0x050607, 0.35);
  const pivot = new THREE.Group();
  const floor = new THREE.Mesh(new THREE.CircleGeometry(4, 64), new THREE.MeshStandardMaterial({ color: BACKGROUND, roughness: 0.92, metalness: 0 }));
  floor.rotation.x = -Math.PI / 2; floor.receiveShadow = true;
  scene.add(key, key.target, rim, fill, pivot, floor);
  const camera = new THREE.PerspectiveCamera(HERO.fov, 1, 0.01, 50);

  // labels (HTML, projected from the URDF joints every render, like the Homepage hero)
  const layer = document.createElement('div'); layer.className = 'login-robot-labels';
  const labels = CALLOUTS.map(([, text]) => { const el = document.createElement('div'); el.className = 'login-robot-label'; el.innerHTML = `<i></i><span></span>`; el.querySelector('span').textContent = text; layer.appendChild(el); return el; });
  host.replaceChildren(renderer.domElement, layer);

  let robot = null; let disposed = false; let raf = 0;
  const geometries = new Map();
  const manager = new THREE.LoadingManager();
  const loaded = new Promise((resolve, reject) => { manager.onLoad = resolve; manager.onError = (url) => reject(new Error(`SO-101 asset failed to load: ${url}`)); });
  const loader = new URDFLoader(manager);
  loader.parseCollision = false;
  loader.loadMeshCb = (uri, mgr, material, done) => {
    mgr.itemStart(uri);
    const file = String(uri).split('/').pop();
    readMesh(file).then((bytes) => {
      if (disposed) { mgr.itemEnd(uri); return; }
      let geometry = geometries.get(file);
      if (!geometry) { geometry = new STLLoader(mgr).parse(toArrayBuffer(bytes)); geometry.computeVertexNormals(); geometries.set(file, geometry); }
      const mesh = new THREE.Mesh(geometry, material.name === 'sts3215' || file.startsWith('sts3215') ? servo : printed);
      mesh.castShadow = true; mesh.receiveShadow = true;
      done(mesh); mgr.itemEnd(uri);
    }).catch((error) => { done(null, error); mgr.itemError(uri); mgr.itemEnd(uri); });
  };
  robot = loader.parse(await readUrdf());
  await loaded;
  if (disposed) throw new Error('disposed');
  robot.traverse((node) => { if (node.isMesh) node.material = node.material === servo || node.material?.name === 'sts3215' ? servo : printed; });
  robot.rotation.x = -Math.PI / 2;
  pivot.add(robot);
  for (const [joint, value] of Object.entries(POSE)) robot.setJointValue(joint, value);
  // robot height = 1, base on the floor, centred (as robotScene does)
  const size = new THREE.Box3().setFromObject(pivot).getSize(new THREE.Vector3());
  pivot.scale.setScalar(1 / Math.max(size.y, 0.001));
  const box = new THREE.Box3().setFromObject(pivot); const centre = box.getCenter(new THREE.Vector3());
  pivot.position.set(-centre.x, -box.min.y, -centre.z);
  key.target.position.set(0, 0.45, 0);

  const target = new THREE.Vector3(0, HERO.targetY, HERO.targetZ);
  const render = () => {
    raf = 0;
    if (disposed) return;
    const w = Math.max(1, host.clientWidth), h = Math.max(1, host.clientHeight);
    renderer.setSize(w, h, false);
    renderer.domElement.style.width = '100%'; renderer.domElement.style.height = '100%';
    camera.aspect = w / h;
    // the Homepage frames the subject in a window of aspect `fit`: a narrower host widens the lens so the whole arm still fits
    const fh = Math.max(1, Math.min(h, w / HERO.fit));
    camera.fov = Math.min(100, (2 * Math.atan(Math.tan((HERO.fov * Math.PI) / 360) * (h / fh)) * 180) / Math.PI);
    camera.position.set(
      target.x + HERO.distance * Math.cos(HERO.elevation) * Math.sin(HERO.azimuth),
      target.y + HERO.distance * Math.sin(HERO.elevation),
      target.z + HERO.distance * Math.cos(HERO.elevation) * Math.cos(HERO.azimuth));
    camera.setViewOffset(w, h, 0, -(HERO.ay - 0.5) * h, w, h);
    camera.updateProjectionMatrix(); camera.lookAt(target);
    renderer.render(scene, camera);
    pivot.updateMatrixWorld(true);
    CALLOUTS.forEach(([name], i) => {
      const joint = robot.joints[name]; const el = labels[i];
      if (!joint) { el.hidden = true; return; }
      const p = new THREE.Vector3().setFromMatrixPosition(joint.matrixWorld).project(camera);
      el.hidden = p.z >= 1;
      el.style.transform = `translate3d(${(p.x * 0.5 + 0.5) * w}px, ${(-p.y * 0.5 + 0.5) * h}px, 0)`;
    });
  };
  const schedule = () => { if (!raf && !disposed) raf = requestAnimationFrame(render); };
  const observer = new ResizeObserver(schedule); observer.observe(host);
  const onLost = (event) => { event.preventDefault(); };
  renderer.domElement.addEventListener('webglcontextlost', onLost);
  renderer.domElement.addEventListener('webglcontextrestored', schedule);
  host.classList.remove('is-loading'); host.dataset.ready = 'true';
  schedule();
  return {
    dispose() {
      if (disposed) return; disposed = true; cancelAnimationFrame(raf); observer.disconnect();
      renderer.domElement.removeEventListener('webglcontextlost', onLost); renderer.domElement.removeEventListener('webglcontextrestored', schedule);
      geometries.forEach((g) => g.dispose()); printed.dispose(); servo.dispose(); renderer.dispose(); scene.clear(); host.replaceChildren();
    },
  };
}
