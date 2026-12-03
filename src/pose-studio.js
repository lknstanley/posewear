'use strict';
(() => {
  const MODULE_URL = '__THREE_MODULE_URL__';
  const MODEL_URL = '__POSE_STUDIO_MODEL_URL__';
  const STORAGE_KEY = 'wbPoseLibrary';
  const MAX_SAVED_POSES = 60;
  const MODEL_ID = 'makehuman-v2';
  const $ = id => document.getElementById(id);
  const modal = $('poseStudio');
  const canvas = $('psCanvas');
  const viewport = $('psViewport');
  const statusEl = $('psStatus');
  const loadingEl = $('psLoading');
  const errorEl = $('psError');
  const libraryPanel = $('psLibraryPanel');
  const libraryList = $('psLibraryList');
  const libraryEmpty = $('psLibraryEmpty');
  const shapeDefaults = {height: 100, torso: 100, arms: 100, legs: 100, shoulders: 100, hips: 100, muscle: 100, head: 100, hands: 100, feet: 100};
  const lightsDefaults = {preset: 'studio', key: 100, fill: 55, rim: 45};
  const rootDefaults = {x: 0, z: 0, rotation: 0};
  const state = {
    joints: {},
    shape: {...shapeDefaults},
    lights: {...lightsDefaults},
    root: {...rootDefaults},
    camera: {yaw: 0, pitch: 0.06, distance: 5.5},
    promptHint: ''
  };
  const jointNodes = new Map();
  const bonesByName = new Map();
  const boneRest = new Map();
  const limbs = new Map();
  const disposables = [];
  let THREE = null;
  let scene = null;
  let camera = null;
  let renderer = null;
  let bodyRoot = null;
  let pelvis = null;
  let spine = null;
  let lightNodes = null;
  let modelGeometry = null;
  let modelData = null;
  let modelUnitScale = 1;
  let resizeObserver = null;
  let animationFrame = 0;
  let previousFocus = null;
  let previousBodyOverflow = '';
  let dragging = null;
  let orbiting = null;
  let callbacks = {};
  let threePromise = null;
  let modelPromise = null;
  let openVersion = 0;
  let aspectRatio = 'auto';
  let selectedPoseId = null;

  const translate = text => window.PWLocale?.t?.(text) || text;

  function setStatus(message) {
    statusEl.textContent = translate(message);
  }

  function showError(error, message = '无法导出姿势图像') {
    console.error('[PoseWear 3D Pose Studio]', error);
    errorEl.textContent = `${translate(message)}${error?.message ? ` (${error.message})` : ''}`;
    errorEl.hidden = false;
    loadingEl.hidden = true;
    setStatus(message);
  }

  function hideError() {
    errorEl.hidden = true;
    errorEl.textContent = '';
  }

  function snapshot() {
    const joints = {};
    for (const [name, node] of bonesByName) {
      joints[name] = {x: node.rotation.x, y: node.rotation.y, z: node.rotation.z};
    }
    return {
      version: 2,
      model: MODEL_ID,
      joints,
      shape: {...state.shape},
      lights: {...state.lights},
      root: {...state.root},
      camera: {...state.camera},
      promptHint: $('psPromptHint').value.trim()
    };
  }

  function normalizeSnapshot(saved) {
    if (saved?.version === 1) {
      const oldNames = {
        root: 'pelvis',
        spine: 'spine_02',
        neck: 'neck_01',
        leftShoulder: 'upperarm_l',
        leftElbow: 'lowerarm_l',
        rightShoulder: 'upperarm_r',
        rightElbow: 'lowerarm_r',
        leftHip: 'thigh_l',
        leftKnee: 'calf_l',
        rightHip: 'thigh_r',
        rightKnee: 'calf_r'
      };
      const joints = {};
      for (const [name, rotation] of Object.entries(saved.joints || {})) {
        joints[oldNames[name] || name] = rotation;
      }
      saved = {...saved, version: 2, model: MODEL_ID, joints};
    }
    if (!saved || saved.version !== 2 || saved.model !== MODEL_ID ||
        !saved.joints || typeof saved.joints !== 'object' || !saved.shape) {
      throw new Error('Saved pose data is incompatible.');
    }
    for (const value of Object.values(saved.joints)) {
      if (!value || !['x', 'y', 'z'].every(axis => Number.isFinite(value[axis]))) {
        throw new Error('Saved joint rotation is invalid.');
      }
    }
    for (const key of Object.keys(shapeDefaults)) {
      if (!Number.isFinite(saved.shape[key])) throw new Error(`Saved character shape is invalid: ${key}.`);
    }
    for (const key of ['x', 'z', 'rotation']) {
      if (saved.root && !Number.isFinite(saved.root[key])) throw new Error(`Saved character position is invalid: ${key}.`);
    }
    return saved;
  }

  function validateSnapshot(saved) {
    return normalizeSnapshot(saved);
  }

  function readLibrary() {
    let value;
    try {
      value = JSON.parse(localStorage.getItem(STORAGE_KEY) || '[]');
    } catch (error) {
      throw new Error('Saved pose library data is invalid.', {cause: error});
    }
    if (!Array.isArray(value)) throw new Error('Saved pose library data must be a list.');
    return value.filter(item => item && typeof item.id === 'string' && typeof item.name === 'string' && item.snapshot);
  }

  function writeLibrary(items) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(items));
  }

  function makeId() {
    return typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `pose-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  }

  function savePose(name = $('psName').value.trim(), setup = null) {
    if (!setup && !jointNodes.size) throw new Error('The 3D character is not ready.');
    const poseName = String(name || '').trim().slice(0, 48) || translate('我的姿势');
    const savedSnapshot = validateSnapshot(setup || snapshot());
    const poses = readLibrary();
    const entry = {id: makeId(), name: poseName, updatedAt: Date.now(), snapshot: savedSnapshot};
    if (poses.length >= MAX_SAVED_POSES) throw new Error(`Saved pose limit reached (${MAX_SAVED_POSES}).`);
    poses.unshift(entry);
    writeLibrary(poses);
    selectedPoseId = entry.id;
    $('psName').value = poseName;
    renderLibrary();
    setStatus('姿势已保存');
    return entry.id;
  }

  function applySnapshot(saved) {
    saved = normalizeSnapshot(saved);
    state.shape = {...shapeDefaults, ...saved.shape};
    state.lights = {...lightsDefaults, ...saved.lights};
    state.root = {...rootDefaults, ...saved.root};
    state.camera = {...state.camera, ...saved.camera};
    state.promptHint = typeof saved.promptHint === 'string' ? saved.promptHint : '';
    for (const [name, node] of bonesByName) {
      const rotation = saved.joints[name];
      node.rotation.set(rotation?.x || 0, rotation?.y || 0, rotation?.z || 0);
    }
    syncControls();
    updateShape();
    updateRoot();
    updateCamera();
    updateLights();
    updateHandles();
    renderOnce();
    setStatus('姿势已载入');
  }

  function loadPose(id) {
    const entry = readLibrary().find(item => item.id === id);
    if (!entry) throw new Error('Saved pose not found.');
    entry.snapshot = normalizeSnapshot(entry.snapshot);
    applySnapshot(entry.snapshot);
    selectedPoseId = entry.id;
    $('psName').value = entry.name;
    renderLibrary();
    return entry;
  }

  function renamePose(name = $('psName').value.trim()) {
    if (!selectedPoseId) throw new Error('Load a saved pose before renaming it.');
    const poseName = String(name || '').trim().slice(0, 48);
    if (!poseName) throw new Error('Enter a pose name.');
    const poses = readLibrary();
    const entry = poses.find(item => item.id === selectedPoseId);
    if (!entry) throw new Error('Saved pose not found.');
    entry.name = poseName;
    entry.updatedAt = Date.now();
    writeLibrary(poses);
    renderLibrary();
    setStatus('姿势名称已更新');
    return entry.id;
  }

  function deletePose(id) {
    const poses = readLibrary();
    const next = poses.filter(item => item.id !== id);
    if (poses.length === next.length) return false;
    writeLibrary(next);
    if (selectedPoseId === id) selectedPoseId = null;
    renderLibrary();
    setStatus('姿势已删除');
    return true;
  }

  function makeLibraryButton(label, action, id, destructive = false) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = `sm ghost${destructive ? ' ps-library-delete' : ''}`;
    button.textContent = translate(label);
    button.dataset.psLibraryAction = action;
    button.dataset.poseId = id;
    return button;
  }

  function renderLibrary() {
    let poses;
    try {
      poses = readLibrary();
    } catch (error) {
      libraryList.replaceChildren();
      libraryEmpty.hidden = false;
      libraryEmpty.textContent = `${translate('姿势库读取失败')}: ${error.message}`;
      console.error('[PoseWear 3D Pose Studio] Failed to read saved poses', error);
      setStatus('姿势库读取失败');
      return;
    }
    const fragment = document.createDocumentFragment();
    for (const pose of poses) {
      const row = document.createElement('div');
      row.className = 'ps-library-item';
      row.toggleAttribute('data-selected', pose.id === selectedPoseId);
      const name = document.createElement('span');
      name.textContent = pose.name;
      const loadButton = makeLibraryButton('载入', 'load', pose.id);
      loadButton.setAttribute('aria-pressed', String(pose.id === selectedPoseId));
      row.append(name, loadButton, makeLibraryButton('删除', 'delete', pose.id, true));
      fragment.append(row);
    }
    libraryList.replaceChildren(fragment);
    libraryEmpty.hidden = poses.length > 0;
    libraryEmpty.textContent = translate('还没有保存的姿势。');
  }

  function readModelArray(Type, descriptor, buffer, dataOffset, expectedLength, label) {
    if (!descriptor || !Number.isInteger(descriptor.offset) || !Number.isInteger(descriptor.length) ||
        descriptor.offset < 0 || descriptor.length !== expectedLength ||
        descriptor.offset % Type.BYTES_PER_ELEMENT !== 0 ||
        dataOffset + descriptor.offset + descriptor.length * Type.BYTES_PER_ELEMENT > buffer.byteLength) {
      throw new Error(`The MakeHuman model has invalid ${label} data.`);
    }
    return new Type(buffer, dataOffset + descriptor.offset, descriptor.length);
  }

  async function loadModelData() {
    if (!modelPromise) {
      modelPromise = (async () => {
        const response = await fetch(MODEL_URL);
        if (!response.ok) throw new Error(`The MakeHuman model could not be loaded (HTTP ${response.status}).`);
        const compressed = await response.arrayBuffer();
        const compressedBytes = new Uint8Array(compressed);
        if (compressedBytes[0] !== 0x1f || compressedBytes[1] !== 0x8b ||
            typeof DecompressionStream !== 'function') {
          throw new Error('This browser does not support the compressed 3D model format.');
        }
        const stream = new Blob([compressed]).stream().pipeThrough(new DecompressionStream('gzip'));
        const buffer = await new Response(stream).arrayBuffer();
        const bytes = new Uint8Array(buffer);
        const view = new DataView(buffer);
        if (bytes.length < 12 || new TextDecoder().decode(bytes.subarray(0, 8)) !== 'PW3DMH01') {
          throw new Error('The MakeHuman model header is invalid.');
        }
        const headerLength = view.getUint32(8, true);
        if (!headerLength || 12 + headerLength > buffer.byteLength) {
          throw new Error('The MakeHuman model metadata is invalid.');
        }
        const header = JSON.parse(new TextDecoder().decode(bytes.subarray(12, 12 + headerLength)));
        if (header.version !== 1 || header.vertex_count !== 19158 ||
            !Array.isArray(header.bones) || header.bones.length !== 53) {
          throw new Error('This MakeHuman model version is not supported.');
        }
        const dataOffset = 12 + headerLength + ((4 - ((12 + headerLength) % 4)) % 4);
        const vertexScalars = header.vertex_count * 3;
        const arrays = {
          vertices: readModelArray(Float32Array, header.arrays?.vertices, buffer, dataOffset, vertexScalars, 'vertex'),
          muscleLowDelta: readModelArray(Float32Array, header.arrays?.muscle_low_delta, buffer, dataOffset, vertexScalars, 'muscle'),
          muscleHighDelta: readModelArray(Float32Array, header.arrays?.muscle_high_delta, buffer, dataOffset, vertexScalars, 'muscle'),
          uvs: readModelArray(Float32Array, header.arrays?.uvs, buffer, dataOffset, header.vertex_count * 2, 'UV'),
          indices: readModelArray(Uint32Array, header.arrays?.indices, buffer, dataOffset, header.arrays?.indices?.length, 'index'),
          skinIndices: readModelArray(Uint16Array, header.arrays?.skin_indices, buffer, dataOffset, header.vertex_count * 4, 'skin index'),
          skinWeights: readModelArray(Float32Array, header.arrays?.skin_weights, buffer, dataOffset, header.vertex_count * 4, 'skin weight')
        };
        if (arrays.indices.length % 3 || !Number.isFinite(header.bounds?.min_y) ||
            !Number.isFinite(header.bounds?.max_y) || header.bounds.max_y <= header.bounds.min_y ||
            arrays.indices.some(index => index >= header.vertex_count) ||
            arrays.skinIndices.some(index => index >= header.bones.length)) {
          throw new Error('The MakeHuman model geometry is invalid.');
        }
        for (const bone of header.bones) {
          if (!bone || typeof bone.name !== 'string' ||
              (bone.parent !== null && typeof bone.parent !== 'string') ||
              ![...(bone.head || []), ...(bone.tail || [])].every(Number.isFinite) ||
              bone.head.length !== 3 || bone.tail.length !== 3) {
            throw new Error('The MakeHuman model skeleton is invalid.');
          }
        }
        return {...header, arrays};
      })();
    }
    return modelPromise;
  }

  function makeMaterial(color, roughness = 0.72) {
    return new THREE.MeshStandardMaterial({color, roughness, metalness: 0.02});
  }

  function addMesh(geometry, material, parent, position = [0, 0, 0], scale = [1, 1, 1]) {
    const mesh = new THREE.Mesh(geometry, material);
    mesh.position.set(...position);
    mesh.scale.set(...scale);
    parent.add(mesh);
    disposables.push(geometry, material);
    return mesh;
  }

  function createLimb({name, side, kind, upperName, lowerName, endName}) {
    const upper = bonesByName.get(upperName);
    const lower = bonesByName.get(lowerName);
    const end = bonesByName.get(endName);
    if (!upper || !lower || !end) throw new Error(`The MakeHuman model is missing the ${name} limb.`);
    const handle = addMesh(
      new THREE.SphereGeometry(0.055, 14, 10),
      new THREE.MeshBasicMaterial({color: 0xff2442, depthTest: false}),
      scene
    );
    handle.renderOrder = 20;
    handle.userData.limb = name;
    const limb = {name, side, kind, upper, lower, end, upperVector: lower.position.clone(), lowerVector: end.position.clone(), handle};
    limbs.set(name, limb);
    return limb;
  }

  function buildCharacter(model) {
    modelData = model;
    modelUnitScale = 2.2 / (model.bounds.max_y - model.bounds.min_y);
    bodyRoot = new THREE.Group();
    scene.add(bodyRoot);

    const heads = new Map(model.bones.map(bone => [bone.name, new THREE.Vector3(...bone.head)]));
    for (const info of model.bones) {
      const bone = new THREE.Bone();
      bone.name = info.name;
      bonesByName.set(info.name, bone);
    }
    for (const info of model.bones) {
      const bone = bonesByName.get(info.name);
      const parent = info.parent ? bonesByName.get(info.parent) : null;
      const parentHead = info.parent ? heads.get(info.parent) : new THREE.Vector3();
      if (info.parent && (!parent || !parentHead)) throw new Error(`The MakeHuman model is missing parent bone ${info.parent}.`);
      bone.position.copy(heads.get(info.name)).sub(parentHead);
      if (parent) parent.add(bone);
      else bodyRoot.add(bone);
      boneRest.set(info.name, {
        position: bone.position.clone(),
        direction: new THREE.Vector3(...info.tail).sub(heads.get(info.name))
      });
    }

    modelGeometry = new THREE.BufferGeometry();
    modelGeometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(model.arrays.vertices), 3));
    modelGeometry.setAttribute('uv', new THREE.BufferAttribute(model.arrays.uvs, 2));
    modelGeometry.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(model.arrays.skinIndices, 4));
    modelGeometry.setAttribute('skinWeight', new THREE.Float32BufferAttribute(model.arrays.skinWeights, 4));
    modelGeometry.setIndex(new THREE.BufferAttribute(model.arrays.indices, 1));
    modelGeometry.computeVertexNormals();
    modelGeometry.computeBoundingSphere();
    const character = new THREE.SkinnedMesh(modelGeometry, makeMaterial(0x9ca3af, 0.78));
    character.frustumCulled = false;
    bodyRoot.add(character);
    bodyRoot.updateMatrixWorld(true);
    character.bind(new THREE.Skeleton([...bonesByName.values()]));
    disposables.push(modelGeometry, character.material);

    const aliases = {
      root: 'pelvis',
      spine: 'spine_02',
      neck: 'neck_01',
      head: 'head',
      leftShoulder: 'upperarm_l',
      leftElbow: 'lowerarm_l',
      rightShoulder: 'upperarm_r',
      rightElbow: 'lowerarm_r',
      leftHip: 'thigh_l',
      leftKnee: 'calf_l',
      rightHip: 'thigh_r',
      rightKnee: 'calf_r'
    };
    for (const [alias, name] of Object.entries(aliases)) {
      const bone = bonesByName.get(name);
      if (!bone) throw new Error(`The MakeHuman model is missing the ${name} control bone.`);
      jointNodes.set(alias, bone);
    }
    pelvis = bonesByName.get('pelvis');
    spine = bonesByName.get('spine_02');
    createLimb({name: 'leftShoulder', side: -1, kind: 'arm', upperName: 'upperarm_l', lowerName: 'lowerarm_l', endName: 'hand_l'});
    createLimb({name: 'rightShoulder', side: 1, kind: 'arm', upperName: 'upperarm_r', lowerName: 'lowerarm_r', endName: 'hand_r'});
    createLimb({name: 'leftHip', side: -1, kind: 'leg', upperName: 'thigh_l', lowerName: 'calf_l', endName: 'foot_l'});
    createLimb({name: 'rightHip', side: 1, kind: 'leg', upperName: 'thigh_r', lowerName: 'calf_r', endName: 'foot_r'});

    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(0.55, 40),
      new THREE.MeshBasicMaterial({color: 0x7f8794, transparent: true, opacity: 0.11})
    );
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = 0.012;
    scene.add(ground);
    disposables.push(ground.geometry, ground.material);

    state.joints = {};
    for (const [name, node] of bonesByName) {
      state.joints[name] = {x: node.rotation.x, y: node.rotation.y, z: node.rotation.z};
    }
  }

  function updateShape() {
    if (!bodyRoot || !modelGeometry || !spine) return;
    const shape = state.shape;
    const height = shape.height / 100;
    bodyRoot.scale.set(modelUnitScale, modelUnitScale * height, modelUnitScale);
    bodyRoot.position.y = -modelData.bounds.min_y * modelUnitScale * height;
    const muscleDelta = shape.muscle < 100
      ? modelData.arrays.muscleLowDelta
      : modelData.arrays.muscleHighDelta;
    const muscleAmount = Math.abs(shape.muscle - 100) / 30;
    const positions = modelGeometry.attributes.position.array;
    for (let index = 0; index < positions.length; index++) {
      positions[index] = modelData.arrays.vertices[index] + muscleDelta[index] * muscleAmount;
    }
    modelGeometry.attributes.position.needsUpdate = true;
    modelGeometry.computeVertexNormals();
    modelGeometry.computeBoundingSphere();

    for (const [name, node] of bonesByName) {
      const rest = boneRest.get(name);
      node.position.copy(rest.position);
      node.scale.set(1, 1, 1);
      if (name.startsWith('spine_') || name === 'neck_01') {
        node.scale.y = shape.torso / 100;
      } else if (name.startsWith('upperarm_') || name.startsWith('lowerarm_')) {
        setBoneLengthScale(node, rest.direction, shape.arms / 100, shape.muscle / 100);
      } else if (name.startsWith('thigh_') || name.startsWith('calf_')) {
        setBoneLengthScale(node, rest.direction, shape.legs / 100, shape.muscle / 100);
      } else if (name.startsWith('hand_')) {
        node.scale.setScalar(shape.hands / 100);
      } else if (name.startsWith('foot_') || name.startsWith('ball_')) {
        node.scale.setScalar(shape.feet / 100);
      } else if (name === 'head') {
        node.scale.setScalar(shape.head / 100);
      }
      if (name.startsWith('clavicle_')) {
        node.position.x = rest.position.x * shape.shoulders / 100;
      } else if (name.startsWith('thigh_')) {
        node.position.x = rest.position.x * shape.hips / 100;
      }
    }
    bodyRoot.updateMatrixWorld(true);
  }

  function setBoneLengthScale(node, direction, lengthFactor, widthFactor) {
    const magnitudes = [Math.abs(direction.x), Math.abs(direction.y), Math.abs(direction.z)];
    const axis = magnitudes.indexOf(Math.max(...magnitudes));
    const scales = [widthFactor, widthFactor, widthFactor];
    scales[axis] = lengthFactor;
    node.scale.set(...scales);
  }

  function updateRoot() {
    if (!bodyRoot) return;
    bodyRoot.position.x = Number(state.root.x) / 100;
    bodyRoot.position.z = Number(state.root.z) / 100;
    bodyRoot.rotation.y = Number(state.root.rotation) * Math.PI / 180;
  }

  function updateCamera() {
    if (!camera) return;
    const {yaw, pitch, distance} = state.camera;
    const targetY = bodyRoot
      ? bodyRoot.position.y + (pelvis?.position.y || 0) * bodyRoot.scale.y * 0.95
      : 1.1;
    const target = new THREE.Vector3(state.root.x / 100, targetY, state.root.z / 100);
    const horizontal = Math.cos(pitch) * distance;
    camera.position.set(
      target.x + Math.sin(yaw) * horizontal,
      target.y + Math.sin(pitch) * distance,
      target.z + Math.cos(yaw) * horizontal
    );
    camera.lookAt(target);
  }

  function updateLights() {
    if (!lightNodes) return;
    const {key, fill, rim} = state.lights;
    const multiplier = state.lights.preset === 'dramatic' ? [1.28, 0.28, 0.18]
      : state.lights.preset === 'rim' ? [0.72, 0.42, 1.2]
        : [1, 1, 1];
    lightNodes.key.intensity = Number(key) / 100 * multiplier[0];
    lightNodes.fill.intensity = Number(fill) / 100 * multiplier[1];
    lightNodes.rim.intensity = Number(rim) / 100 * multiplier[2];
  }

  function updateHandles() {
    for (const limb of limbs.values()) {
      limb.end.getWorldPosition(limb.handle.position);
      limb.handle.position.y -= limb.kind === 'leg' ? 0.04 : 0.015;
    }
  }

  function resize() {
    if (!renderer || !camera) return;
    const bounds = viewport.getBoundingClientRect();
    const width = Math.max(1, Math.floor(bounds.width));
    const height = Math.max(1, Math.floor(bounds.height));
    renderer.setSize(width, height, false);
    camera.aspect = width / height;
    camera.updateProjectionMatrix();
    renderOnce();
  }

  function renderOnce() {
    if (!renderer || !scene || !camera) return;
    updateHandles();
    renderer.render(scene, camera);
  }

  function renderFrame() {
    if (!renderer) return;
    renderOnce();
    animationFrame = requestAnimationFrame(renderFrame);
  }

  function createScene(THREEImpl, model) {
    THREE = THREEImpl;
    scene = new THREE.Scene();
    scene.background = new THREE.Color(0xf1f2f5);
    camera = new THREE.PerspectiveCamera(33, 1, 0.1, 50);
    const ambient = new THREE.HemisphereLight(0xffffff, 0x777e8c, 1.25);
    scene.add(ambient);
    const key = new THREE.DirectionalLight(0xffffff, 1);
    key.position.set(-3, 5, 4);
    scene.add(key);
    const fill = new THREE.DirectionalLight(0xdfe9ff, 0.55);
    fill.position.set(4, 2, 3);
    scene.add(fill);
    const rim = new THREE.DirectionalLight(0xffd9df, 0.45);
    rim.position.set(1, 4, -4);
    scene.add(rim);
    lightNodes = {key, fill, rim};
    buildCharacter(model);
    updateShape();
    updateRoot();
    updateLights();
    updateCamera();
    renderer = new THREE.WebGLRenderer({canvas, antialias: true, alpha: false, preserveDrawingBuffer: true, powerPreference: 'low-power'});
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    renderer.toneMapping = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.05;
    resize();
    resizeObserver = new ResizeObserver(resize);
    resizeObserver.observe(viewport);
  }

  function rayFromEvent(event) {
    const bounds = canvas.getBoundingClientRect();
    const pointer = new THREE.Vector2(
      ((event.clientX - bounds.left) / bounds.width) * 2 - 1,
      -((event.clientY - bounds.top) / bounds.height) * 2 + 1
    );
    const raycaster = new THREE.Raycaster();
    raycaster.setFromCamera(pointer, camera);
    return {pointer, raycaster};
  }

  function solveLimb(limb, targetWorld) {
    const parent = limb.upper.parent;
    parent.updateWorldMatrix(true, false);
    const target = parent.worldToLocal(targetWorld.clone());
    const origin = limb.upper.position;
    const dx = target.x - origin.x;
    const dy = target.y - origin.y;
    const upperVector = limb.upperVector.clone().multiply(limb.upper.scale);
    const lowerVector = limb.lowerVector.clone().multiply(limb.lower.scale);
    const upperLength = Math.hypot(upperVector.x, upperVector.y);
    const lowerLength = Math.hypot(lowerVector.x, lowerVector.y);
    const rawDistance = Math.hypot(dx, dy);
    const minDistance = Math.abs(upperLength - lowerLength) + 0.01;
    const maxDistance = upperLength + lowerLength - 0.01;
    const distance = Math.min(maxDistance, Math.max(minDistance, rawDistance));
    const targetAngle = Math.atan2(dy, dx);
    const baseAngle = Math.atan2(upperVector.y, upperVector.x);
    const lowerBaseAngle = Math.atan2(lowerVector.y, lowerVector.x);
    const offset = Math.acos(THREE.MathUtils.clamp(
      (distance * distance + upperLength * upperLength - lowerLength * lowerLength) /
        (2 * distance * upperLength),
      -1,
      1
    ));
    const elbowWorld = limb.lower.getWorldPosition(new THREE.Vector3());
    const elbow = parent.worldToLocal(elbowWorld);
    const bendSide = Math.sign(dx * (elbow.y - origin.y) - dy * (elbow.x - origin.x)) ||
      (limb.kind === 'arm' ? limb.side : -limb.side);
    const firstAngle = targetAngle + bendSide * offset;
    const firstX = origin.x + Math.cos(firstAngle) * upperLength;
    const firstY = origin.y + Math.sin(firstAngle) * upperLength;
    const secondAngle = Math.atan2(target.y - firstY, target.x - firstX);
    limb.upper.rotation.set(0, 0, firstAngle - baseAngle);
    limb.lower.rotation.set(0, 0, secondAngle - firstAngle - lowerBaseAngle + baseAngle);
    syncJointSliders();
    renderOnce();
  }

  function onPointerDown(event) {
    if (!renderer) return;
    const {raycaster} = rayFromEvent(event);
    const handles = [...limbs.values()].map(limb => limb.handle);
    const hit = raycaster.intersectObjects(handles, false)[0];
    canvas.setPointerCapture(event.pointerId);
    if (hit) {
      const limb = limbs.get(hit.object.userData.limb);
      const normal = limb.upper.parent.getWorldDirection(new THREE.Vector3());
      const plane = new THREE.Plane().setFromNormalAndCoplanarPoint(normal, hit.object.position);
      dragging = {pointerId: event.pointerId, limb, plane};
      canvas.style.cursor = 'grabbing';
      event.preventDefault();
      return;
    }
    orbiting = {pointerId: event.pointerId, x: event.clientX, y: event.clientY};
    canvas.style.cursor = 'grabbing';
  }

  function onPointerMove(event) {
    if (!renderer) return;
    if (dragging?.pointerId === event.pointerId) {
      const {raycaster} = rayFromEvent(event);
      const point = raycaster.ray.intersectPlane(dragging.plane, new THREE.Vector3());
      if (point) solveLimb(dragging.limb, point);
      event.preventDefault();
    } else if (orbiting?.pointerId === event.pointerId) {
      const dx = event.clientX - orbiting.x;
      const dy = event.clientY - orbiting.y;
      orbiting.x = event.clientX;
      orbiting.y = event.clientY;
      state.camera.yaw -= dx * 0.008;
      state.camera.pitch = THREE.MathUtils.clamp(state.camera.pitch + dy * 0.006, -0.55, 0.75);
      updateCamera();
      renderOnce();
      event.preventDefault();
    }
  }

  function onPointerEnd(event) {
    if (dragging?.pointerId === event.pointerId) dragging = null;
    if (orbiting?.pointerId === event.pointerId) orbiting = null;
    canvas.style.cursor = '';
  }

  function onWheel(event) {
    if (!renderer) return;
    state.camera.distance = THREE.MathUtils.clamp(state.camera.distance + event.deltaY * 0.003, 2.5, 10);
    $('psDistance').value = String(Math.round(state.camera.distance * 100));
    updateCamera();
    renderOnce();
    event.preventDefault();
  }

  function bindCanvas() {
    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerEnd);
    canvas.addEventListener('pointercancel', onPointerEnd);
    canvas.addEventListener('wheel', onWheel, {passive: false});
  }

  function clearCanvasEvents() {
    canvas.removeEventListener('pointerdown', onPointerDown);
    canvas.removeEventListener('pointermove', onPointerMove);
    canvas.removeEventListener('pointerup', onPointerEnd);
    canvas.removeEventListener('pointercancel', onPointerEnd);
    canvas.removeEventListener('wheel', onWheel);
  }

  function syncJointSliders() {
    const name = $('psJoint').value;
    const node = jointNodes.get(name);
    if (!node) return;
    $('psRotX').value = String(Math.round(node.rotation.x * 180 / Math.PI));
    $('psRotY').value = String(Math.round(node.rotation.y * 180 / Math.PI));
    $('psRotZ').value = String(Math.round(node.rotation.z * 180 / Math.PI));
  }

  function syncControls() {
    for (const [key, value] of Object.entries(state.shape)) {
      const input = document.querySelector(`[data-ps-shape="${key}"]`);
      if (input) input.value = String(value);
    }
    for (const [key, value] of Object.entries(state.root)) {
      const input = document.querySelector(`[data-ps-root="${key}"]`);
      if (input) input.value = String(value);
    }
    $('psDistance').value = String(Math.round(state.camera.distance * 100));
    $('psLightPreset').value = state.lights.preset;
    $('psKeyLight').value = String(state.lights.key);
    $('psFillLight').value = String(state.lights.fill);
    $('psRimLight').value = String(state.lights.rim);
    $('psPromptHint').value = state.promptHint;
    syncJointSliders();
  }

  function bindControls() {
    $('psJoint').addEventListener('change', syncJointSliders);
    for (const axis of ['X', 'Y', 'Z']) {
      $(`psRot${axis}`).addEventListener('input', event => {
        const node = jointNodes.get($('psJoint').value);
        if (!node) return;
        node.rotation[axis.toLowerCase()] = Number(event.target.value) * Math.PI / 180;
        renderOnce();
      });
    }
    document.querySelectorAll('[data-ps-shape]').forEach(input => {
      input.addEventListener('input', () => {
        state.shape[input.dataset.psShape] = Number(input.value);
        updateShape();
        updateCamera();
        renderOnce();
      });
    });
    document.querySelectorAll('[data-ps-root]').forEach(input => {
      input.addEventListener('input', () => {
        state.root[input.dataset.psRoot] = Number(input.value);
        updateRoot();
        updateCamera();
        renderOnce();
      });
    });
    $('psDistance').addEventListener('input', event => {
      state.camera.distance = Number(event.target.value) / 100;
      updateCamera();
      renderOnce();
    });
    $('psLightPreset').addEventListener('change', event => {
      state.lights.preset = event.target.value;
      updateLights();
      renderOnce();
    });
    for (const [inputId, key] of [['psKeyLight', 'key'], ['psFillLight', 'fill'], ['psRimLight', 'rim']]) {
      $(inputId).addEventListener('input', event => {
        state.lights[key] = Number(event.target.value);
        updateLights();
        renderOnce();
      });
    }
    document.querySelectorAll('[data-ps-preset]').forEach(button => {
      button.addEventListener('click', () => setPreset(button.dataset.psPreset));
    });
    $('psFrame').addEventListener('click', () => {
      state.camera.yaw = 0;
      state.camera.pitch = 0.06;
      state.camera.distance = 5.5;
      syncControls();
      updateCamera();
      renderOnce();
    });
    $('psSave').addEventListener('click', () => runAction(() => savePose(), '姿势保存失败'));
    $('psRename').addEventListener('click', () => runAction(() => renamePose(), '姿势重命名失败'));
    $('psExport').addEventListener('click', () => runAction(exportToWorkbench));
    $('psDownload').addEventListener('click', () => runAction(downloadImage));
    $('psLibraryToggle').addEventListener('click', () => {
      libraryPanel.hidden = !libraryPanel.hidden;
      renderLibrary();
      if (!libraryPanel.hidden) libraryPanel.scrollIntoView({block: 'nearest'});
    });
    libraryList.addEventListener('click', event => {
      const button = event.target.closest('[data-ps-library-action]');
      if (!button) return;
      const action = button.dataset.psLibraryAction;
      runAction(() => action === 'load' ? loadPose(button.dataset.poseId) : deletePose(button.dataset.poseId),
        action === 'load' ? '姿势载入失败' : '姿势删除失败');
    });
    $('psClose').addEventListener('click', close);
    modal.addEventListener('click', event => {
      if (event.target === modal) close();
    });
    modal.addEventListener('keydown', onModalKeydown);
  }

  function setPreset(name) {
    if (!limbs.size) return;
    for (const limb of limbs.values()) {
      limb.upper.rotation.set(0, 0, 0);
      limb.lower.rotation.set(0, 0, 0);
    }
    if (name === 'a-pose') {
      for (const limb of limbs.values()) {
        if (limb.kind === 'arm') limb.upper.rotation.z = limb.side * 0.92;
      }
    } else if (name === 'reach') {
      limbs.get('rightShoulder').upper.rotation.z = 2.15;
      limbs.get('rightShoulder').lower.rotation.z = -0.18;
      limbs.get('leftShoulder').upper.rotation.z = -0.12;
    } else {
      for (const limb of limbs.values()) {
        if (limb.kind === 'arm') limb.upper.rotation.z = limb.side * 0.14;
      }
    }
    syncJointSliders();
    renderOnce();
  }

  async function runAction(action, failureMessage = '无法导出姿势图像') {
    hideError();
    try {
      await action();
    } catch (error) {
      showError(error, failureMessage);
    }
  }

  function getMetadata() {
    const hint = $('psPromptHint').value.trim();
    const lightDescription = state.lights.preset === 'dramatic' ? 'dramatic side lighting'
      : state.lights.preset === 'rim' ? 'rim lighting'
        : 'soft studio lighting';
    const promptHint = [hint, lightDescription].filter(Boolean).join('; ');
    return {
      name: $('psName').value.trim() || translate('我的姿势'),
      promptHint,
      source: 'posewear-3d',
      poseStudio: snapshot()
    };
  }

  function exportBlob() {
    if (!renderer || !camera) return Promise.reject(new Error('The 3D renderer is not ready.'));
    const activeRenderer = renderer;
    const bounds = viewport.getBoundingClientRect();
    const previousPixelRatio = activeRenderer.getPixelRatio();
    const outputRatio = aspectRatio === 'auto' ? 3 / 4 : (() => {
      const [width, height] = aspectRatio.split(':').map(Number);
      return width > 0 && height > 0 ? width / height : 3 / 4;
    })();
    const targetWidth = Math.round(1280 * Math.min(1, outputRatio));
    const targetHeight = Math.round(targetWidth / outputRatio);
    activeRenderer.setPixelRatio(1);
    activeRenderer.setSize(targetWidth, targetHeight, false);
    camera.aspect = outputRatio;
    camera.updateProjectionMatrix();
    renderOnce();
    return new Promise((resolve, reject) => {
      activeRenderer.domElement.toBlob(blob => {
        if (renderer === activeRenderer) {
          activeRenderer.setPixelRatio(previousPixelRatio);
          const width = Math.max(1, Math.floor(bounds.width));
          const height = Math.max(1, Math.floor(bounds.height));
          activeRenderer.setSize(width, height, false);
          camera.aspect = width / height;
          camera.updateProjectionMatrix();
          renderOnce();
        }
        if (!blob) reject(new Error('The browser could not export the canvas image.'));
        else resolve(blob);
      }, 'image/png');
    });
  }

  async function exportToWorkbench() {
    if (typeof callbacks.onAdd !== 'function') throw new Error('The workbench image action is unavailable.');
    const blob = await exportBlob();
    const added = await callbacks.onAdd(blob, getMetadata());
    if (added === false) return;
    setStatus('已将 3D 姿势添加到组合');
    close();
  }

  async function downloadImage() {
    const blob = await exportBlob();
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    const name = ($('psName').value.trim() || 'posewear-3d-pose').replace(/[\\/:*?"<>|]+/g, '-');
    anchor.href = url;
    anchor.download = `${name}.png`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function ensureThree() {
    if (!threePromise) threePromise = import(MODULE_URL);
    return threePromise;
  }

  async function open(options = {}) {
    if (!modal.hidden) {
      callbacks = options || {};
      return;
    }
    const version = ++openVersion;
    callbacks = options || {};
    aspectRatio = options.aspectRatio || 'auto';
    previousFocus = document.activeElement;
    previousBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    modal.hidden = false;
    loadingEl.hidden = false;
    hideError();
    setStatus('正在准备 3D 工作室…');
    $('psCanvas').focus();
    bindCanvas();
    try {
      const [module, model] = await Promise.all([ensureThree(), loadModelData()]);
      if (modal.hidden || version !== openVersion) return;
      createScene(module, model);
      syncControls();
      renderLibrary();
      animationFrame = requestAnimationFrame(renderFrame);
      loadingEl.hidden = true;
      setStatus('拖动手脚上的圆点调整姿势；滚轮缩放，拖动画面旋转视角。');
    } catch (error) {
      disposeScene();
      showError(error, '此浏览器无法创建 WebGL 画布，请升级浏览器或启用硬件加速。');
      clearCanvasEvents();
    }
  }

  function onModalKeydown(event) {
    if (event.key === 'Escape') {
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const focusable = [...modal.querySelectorAll('button:not(:disabled), input:not(:disabled), select:not(:disabled), canvas[tabindex]')]
      .filter(el => !el.closest('[hidden]'));
    if (!focusable.length) return;
    const first = focusable[0];
    const last = focusable.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  }

  function disposeScene() {
    if (animationFrame) cancelAnimationFrame(animationFrame);
    animationFrame = 0;
    resizeObserver?.disconnect();
    resizeObserver = null;
    if (renderer) {
      renderer.dispose();
      renderer = null;
    }
    for (const item of disposables) item.dispose();
    disposables.length = 0;
    scene = null;
    camera = null;
    bodyRoot = null;
    modelGeometry = null;
    pelvis = null;
    spine = null;
    lightNodes = null;
    jointNodes.clear();
    bonesByName.clear();
    boneRest.clear();
    limbs.clear();
    dragging = null;
    orbiting = null;
  }

  function close() {
    openVersion++;
    clearCanvasEvents();
    disposeScene();
    modal.hidden = true;
    document.body.style.overflow = previousBodyOverflow;
    previousFocus?.focus?.();
  }

  bindControls();
  window.PoseWearPoseStudio = {
    open,
    close,
    savePose,
    loadPose,
    renamePose,
    deletePose,
    listPoses: readLibrary,
    exportImage: exportBlob
  };
})();
