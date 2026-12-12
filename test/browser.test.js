// Chạy: node test/browser.test.js
// Chạy cả userscript (phần trình duyệt) với một CVAT GIẢ: store Redux, canvas 3D, camera, scene three.js giả.
// Mục đích: bắt lỗi trong code của script (phím, Ctrl+click, Shift+kéo, khoá mặt đất, tạo cuboid mới).
// KHÔNG thay cho thử trên CVAT thật: CVAT giả ở đây được viết theo cách script đoán CVAT hoạt động.
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { scan, car, roughOf, GROUND_Z } = require('./sim.js');

let fails = 0;
function ok(name, cond, detail = '') {
  if (!cond) fails++;
  console.log(`${cond ? 'ok  ' : 'FAIL'} ${name.padEnd(52)} ${detail}`);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const f2 = (v) => v.toFixed(2);

// ------------------------------------------------------------ DOM giả
let winListeners = {};
const posted = []; // tin nhắn window.postMessage (giữa script và bridge.js)
const win = {
  addEventListener(t, fn, cap) { (winListeners[t] = winListeners[t] || []).push({ fn, cap: !!cap }); },
  removeEventListener(t, fn) { winListeners[t] = (winListeners[t] || []).filter((l) => l.fn !== fn); },
  // Như trình duyệt: tin nhắn tới sau (bất đồng bộ), source là chính window
  postMessage(data) { posted.push(data); setTimeout(() => dispatch(win, makeEvent('message', { data, source: win })), 0); },
};
function runListeners(list, ev) {
  for (const l of list) { l.fn(ev); if (ev._immediate) return true; }
  return false;
}
function makeEvent(type, init = {}) {
  return Object.assign({
    type, defaultPrevented: false, _stopped: false, _immediate: false,
    preventDefault() { this.defaultPrevented = true; },
    stopPropagation() { this._stopped = true; },
    stopImmediatePropagation() { this._stopped = true; this._immediate = true; },
  }, init);
}
// Phát sự kiện tới target: pha capture trên window, rồi listener của target, rồi pha bubble trên window
function dispatch(target, ev) {
  const capture = (winListeners[ev.type] || []).filter((l) => l.cap);
  if (runListeners(capture, ev)) return ev;
  if (ev._stopped) return ev;
  if (target && target.listeners) runListeners(target.listeners[ev.type] || [], ev);
  if (!ev._stopped) runListeners((winListeners[ev.type] || []).filter((l) => !l.cap), ev);
  return ev;
}
class Elem {
  constructor(rect, tag = 'CANVAS') { this.rect = rect; this.tagName = tag; this.listeners = {}; this.style = {}; }
  getBoundingClientRect() { const r = this.rect; return { left: r[0], top: r[1], width: r[2], height: r[3], right: r[0] + r[2], bottom: r[1] + r[3] }; }
  addEventListener(t, fn) { (this.listeners[t] = this.listeners[t] || []).push({ fn }); }
  dispatchEvent(ev) { dispatch(this, ev); return !ev.defaultPrevented; }
  closest() { return null; }
}
class CustomEvent {
  constructor(type, init = {}) { Object.assign(this, makeEvent(type)); this.detail = init.detail; }
}

const W = 1280, Hp = 600;
const el = {
  perspective: new Elem([0, 0, W, Hp]),
  top: new Elem([0, Hp, 426, 300]),
  side: new Elem([426, Hp, 426, 300]),
  front: new Elem([852, Hp, 426, 300]),
};
const body = new Elem([0, 0, W, 900], 'BODY');

// ------------------------------------------------------------ three.js giả
class Vec3 { constructor() { this.x = 0; this.y = 0; this.z = 0; } }
class Attr { constructor(array, itemSize) { this.array = array; this.itemSize = itemSize; this.count = array.length / itemSize; } }
class Geo { constructor() { this.attributes = {}; this.userData = {}; } setAttribute(n, a) { this.attributes[n] = a; } dispose() {} }
class Color {
  constructor() { this.r = 1; this.g = 1; this.b = 1; }
  setRGB(r, g, b) { this.r = r; this.g = g; this.b = b; return this; }
  clone() { return new Color().copy(this); }
  copy(c) { this.r = c.r; this.g = c.g; this.b = c.b; return this; }
  multiplyScalar(s) { this.r *= s; this.g *= s; this.b *= s; return this; }
}
class Mat { constructor() { this.size = 0.05; this.color = new Color(); this.userData = {}; } clone() { const m = new Mat(); m.size = this.size; return m; } dispose() {} }
class Obj {
  constructor() { this.children = []; this.userData = {}; this.position = new Vec3(); this.name = ''; }
  add(o) { this.children.push(o); }
  remove(o) { this.children = this.children.filter((c) => c !== o); }
  traverse(fn) { fn(this); for (const c of this.children) c.traverse(fn); }
}
class Points extends Obj {
  constructor(geo, mat) { super(); this.isPoints = true; this.geometry = geo; this.material = mat; this.matrixWorld = { elements: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] }; }
  updateMatrixWorld() {}
}
class Mesh extends Obj { constructor() { super(); this.isMesh = true; } }

function lookAt(eye, target, up) {
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (a) => { const l = Math.hypot(...a); return a.map((v) => v / l); };
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const z = norm(sub(eye, target)), x = norm(cross(up, z)), y = cross(z, x);
  return [x[0], y[0], z[0], 0, x[1], y[1], z[1], 0, x[2], y[2], z[2], 0, -dot(x, eye), -dot(y, eye), -dot(z, eye), 1];
}
function perspective(fovy, aspect, near, far) {
  const t = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
  return [t / aspect, 0, 0, 0, 0, t, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0];
}
function ortho(half, aspect) {
  return [1 / (half * aspect), 0, 0, 0, 0, 1 / half, 0, 0, 0, 0, -2 / 200, 0, 0, 0, -1, 1];
}
const mulCM = (A, B) => {
  const C = new Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) { let s = 0; for (let k = 0; k < 4; k++) s += A[k * 4 + r] * B[c * 4 + k]; C[c * 4 + r] = s; }
  return C;
};
const camera = (P, V) => ({ projectionMatrix: { elements: P }, matrixWorldInverse: { elements: V }, updateMatrixWorld() {} });

// ------------------------------------------------------------ cảnh: xe (đang chọn) + người ở xa
const carBox = car(8, 4, -20);
const ped = car(6, -3, 40, 0.7, 0.6, 1.75);
const pos = scan([carBox, ped]);
let cloud = new Points(new Geo(), new Mat());
cloud.geometry.setAttribute('position', new Attr(pos, 3));
const scenes = { perspective: new Obj(), top: new Obj(), side: new Obj(), front: new Obj() };
scenes.perspective.add(cloud);
const carMesh = new Mesh();
carMesh.name = '1';
scenes.perspective.add(carMesh);

const eye = [-2, -12, 6], look = [7, 1, -1];
const Vp = lookAt(eye, look, [0, 0, 1]), Pp = perspective(Math.PI / 3, W / Hp, 0.1, 300);
const PV = mulCM(Pp, Vp);
const views = {
  perspective: { scene: scenes.perspective, camera: camera(Pp, Vp) },
  // Top: nhìn từ trên xuống, x sang phải, y lên trên. Side: nhìn theo +y. Front: nhìn theo -x.
  top: { scene: scenes.top, camera: camera(ortho(5, 426 / 300), lookAt([8, 4, 50], [8, 4, 0], [0, 1, 0])) },
  side: { scene: scenes.side, camera: camera(ortho(5, 426 / 300), lookAt([8, -46, -1], [8, 4, -1], [0, 0, 1])) },
  front: { scene: scenes.front, camera: camera(ortho(5, 426 / 300), lookAt([58, 4, -1], [8, 4, -1], [0, 0, 1])) },
};
// Toạ độ màn hình (px) của một điểm 3D trên view perspective
function screenOf(p) {
  const q = [0, 1, 2, 3].map((r) => PV[r] * p[0] + PV[4 + r] * p[1] + PV[8 + r] * p[2] + PV[12 + r]);
  return [((q[0] / q[3] + 1) / 2) * W, ((1 - q[1] / q[3]) / 2) * Hp];
}

// ------------------------------------------------------------ store Redux + CVAT giả
const labels = [{ id: 1, name: 'car' }, { id: 2, name: 'pedestrian' }];
const makeState = (id, points, label) => ({ clientID: id, shapeType: 'cuboid', points: points.slice(), label });
const states = [makeState(1, roughOf(carBox, 0.5, -0.3, 25), labels[0])];
let activated = 1;
let curFrame = 0;
const actions = [];
const subs = [];
const canvasInstance = { html: () => el, view: { views } };
// Track giả (id 99, chưa nằm trong states) với keyframe ở frame 0, 5, 10: như cvat-core, annotations.get(frame)
// trả về ObjectState có keyframe, keyframes { prev, next, first, last } và save() lưu lại keyframe đó
const trackShapes = {};
const keyframeList = () => Object.keys(trackShapes).map(Number).sort((a, b) => a - b);
const trackOutside = new Set(); // các keyframe outside
// Như CuboidTrack.interpolatePosition của cvat-core: mọi số nội suy tuyến tính (cả L, W, H), góc theo cung ngắn nhất
function interpolate(a, b, k) {
  const p = a.map((v, j) => v + (b[j] - v) * k);
  let d = b[5] - a[5];
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d <= -Math.PI) d += 2 * Math.PI;
  p[5] = a[5] + d * k;
  return p;
}
function trackStateAt(f) {
  const ks = keyframeList();
  const prev = ks.filter((k) => k < f).pop(), next = ks.find((k) => k > f);
  const base = trackShapes[f] || (prev != null && next != null
    ? interpolate(trackShapes[prev], trackShapes[next], (f - prev) / (next - prev))
    : trackShapes[prev != null ? prev : next]);
  return {
    clientID: 99, objectType: 'track', shapeType: 'cuboid', frame: f, label: labels[0],
    keyframe: f in trackShapes, outside: trackOutside.has(f in trackShapes ? f : prev), lock: false, points: base.slice(),
    keyframes: { prev: prev == null ? null : prev, next: next == null ? null : next, first: ks[0], last: ks[ks.length - 1] },
    save() {
      if (this.keyframe || this.points.some((v, j) => v !== base[j])) trackShapes[f] = this.points.slice();
      return Promise.resolve(trackStateAt(f));
    },
  };
}
let apiDelay = 0; // ms, giả lập CVAT trả lời chậm
const jobInstance = {
  annotations: {
    get: async (f) => {
      if (apiDelay) await sleep(apiDelay);
      return Object.keys(trackShapes).length ? [trackStateAt(f)] : [];
    },
  },
  actions: { get: async () => ({ undo: [], redo: [] }) },
};
const getState = () => ({
  annotation: {
    canvas: { instance: canvasInstance },
    annotations: { activatedStateID: activated, states, zLayer: { min: 0, max: 0, cur: 0 } },
    job: { labels, instance: jobInstance },
    drawing: { activeLabelID: 2 },
    player: { frame: { number: curFrame } },
  },
});
const notify = () => subs.forEach((fn) => fn());
const store = {
  getState,
  dispatch(a) { actions.push(a); if (a.type === 'ACTIVATE_OBJECT') activated = a.payload.activatedStateID;
    // Như reducer của CVAT: thay các state có trong danh sách
    if (a.type === 'UPDATE_ANNOTATIONS_SUCCESS') {
      for (const u of a.payload.states) { const i = states.findIndex((x) => x.clientID === u.clientID); if (i >= 0) states[i] = u; }
    }
    notify(); return a;
  },
  subscribe(fn) { subs.push(fn); },
};
// CVAT: lưu khi canvas báo sửa xong / vẽ xong
el.perspective.addEventListener('canvas.edited', (ev) => {
  const s = states.find((x) => x.clientID === ev.detail.state.clientID);
  s.points = ev.detail.points.slice();
  if (s.clientID === 99) trackShapes[curFrame] = s.points.slice(); // sửa track ở 1 frame = lưu keyframe frame đó
  notify();
});
let nextId = 2;
el.perspective.addEventListener('canvas.drawn', (ev) => {
  states.push(makeState(nextId++, ev.detail.state.points, labels[1]));
  notify();
});
// CVAT tự kéo cuboid (không phải script): canvas phát canvas.edited với points mới
function cvatDrag(id, dx, dy, dz) {
  const s = states.find((x) => x.clientID === id);
  const p = s.points.slice();
  p[0] += dx; p[1] += dy; p[2] += dz;
  el.perspective.dispatchEvent(new CustomEvent('canvas.edited', { detail: { state: { ...s, points: s.points.slice() }, points: p } }));
}

const root = { __reactContainer$test: { memoizedProps: { store }, child: null, sibling: null } };
const attrs = {};
const storage = {};
const toasts = [];
const document = {
  title: 'CVAT',
  documentElement: { getAttribute: (k) => attrs[k] || null, setAttribute: (k, v) => { attrs[k] = v; }, appendChild() {} },
  head: { appendChild() {} },
  body: Object.assign(body, { appendChild(t) { t.isToast = true; } }),
  getElementById: (id) => (id === 'root' ? root : null),
  createElement: (tag) => {
    const e = { tagName: tag.toUpperCase(), style: {}, remove() {} };
    if (tag === 'div') {
      let txt = '';
      Object.defineProperty(e, 'textContent', { get: () => txt, set: (v) => { txt = v; toasts.push(v); } });
    }
    return e;
  },
};
const sandbox = {
  window: win, document, CustomEvent, console: { log() {}, warn() {}, table() {} },
  location: { hostname: 'localhost', href: 'http://localhost:8080/tasks/1/jobs/1', origin: 'http://localhost:8080' },
  localStorage: { getItem: (k) => (k in storage ? storage[k] : null), setItem: (k, v) => { storage[k] = String(v); } },
  performance: { now: () => Date.now() },
  // Bộ hẹn giờ dài (chờ dự phòng 5 s trở lên) không giữ Node chạy sau khi test xong
  setTimeout: (fn, ms, ...a) => { const h = setTimeout(fn, ms, ...a); if (ms >= 5000) h.unref(); return h; }, clearTimeout,
  setInterval: (fn, ms) => { const h = setInterval(fn, ms); h.unref(); return h; },
};
sandbox.window.cuboidHelper = undefined;
vm.createContext(sandbox);
vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'cvat3d-cuboid-helper.user.js'), 'utf8'), sandbox);

const lastToast = () => toasts[toasts.length - 1] || '';
const key = (code, opt = {}) => dispatch(body, makeEvent('keydown', { code, target: body, repeat: false, ...opt }));
const mouseTo = (x, y) => dispatch(el.perspective, makeEvent('mousemove', { clientX: x, clientY: y, target: el.perspective }));
const pointer = (type, x, y, opt = {}) => dispatch(el.perspective, makeEvent(type, { clientX: x, clientY: y, button: 0, target: el.perspective, ...opt }));
const bottomOf = (p) => p[2] - p[8] / 2;
const s1 = () => states.find((x) => x.clientID === 1).points;

(async () => {
  const helper = sandbox.window.cuboidHelper;
  ok('script nạp xong, có window.cuboidHelper', !!helper);
  const c = helper.check();
  ok('check(): thấy store, canvas 3D, cuboid, point cloud', c.store && c.canvas3d && c.activeCuboid === 1 && c.cloudPoints === pos.length / 3,
    JSON.stringify(c));

  // G ở view 3D lớn: fit cuboid xe
  mouseTo(640, 300);
  let ev = key('KeyG');
  ok('G ở view 3D: phím bị chặn (không tới CVAT)', ev.defaultPrevented);
  let p = s1();
  ok('G ở view 3D: xe được fit (L, W, H, đáy)', Math.abs(p[6] - carBox.L - 0.2) < 0.3 && Math.abs(p[7] - carBox.W - 0.2) < 0.3 &&
    Math.abs(bottomOf(p) - GROUND_Z) < 0.05, `L ${f2(p[6])} W ${f2(p[7])} H ${f2(p[8])} đáy ${f2(bottomOf(p))}`);

  // CVAT tự kéo cuboid lên cao 1 m và sang ngang: khoá mặt đất đặt đáy lại xuống đất
  cvatDrag(1, 0.5, 0.2, 1.0);
  p = s1();
  ok('CVAT kéo cuboid bay lên 1 m: đáy về sát đất', Math.abs(bottomOf(p) - GROUND_Z) < 0.05, `đáy ${f2(bottomOf(p))}`);

  // J: tắt khoá -> kéo lên giữ nguyên; bật lại
  key('KeyJ');
  ok('J: tắt khoá mặt đất', helper.check().groundLock === false, lastToast());
  cvatDrag(1, 0, 0, 0.7);
  p = s1();
  ok('khoá tắt: CVAT kéo lên 0.7 m thì giữ nguyên', Math.abs(bottomOf(p) - GROUND_Z - 0.7) < 0.05, `đáy ${f2(bottomOf(p))}`);
  key('KeyJ');
  ok('J lần nữa: bật lại khoá', helper.check().groundLock === true);
  cvatDrag(1, -0.5, -0.2, 0);
  p = s1();
  ok('khoá bật: lần kéo sau lại về sát đất', Math.abs(bottomOf(p) - GROUND_Z) < 0.05, `đáy ${f2(bottomOf(p))}`);

  // WASD ở view Side: W nới mặt trên 2 cm
  await sleep(600);
  let before = s1().slice();
  mouseTo(640, 750);
  key('KeyW');
  p = s1();
  ok('W ở view Side: H tăng 2 cm, đáy giữ nguyên', Math.abs(p[8] - before[8] - 0.02) < 1e-6 && Math.abs(bottomOf(p) - bottomOf(before)) < 1e-6,
    `H ${f2(before[8])} -> ${f2(p[8])}`);

  // G ở view Top: gom lại 2D
  await sleep(600);
  before = s1().slice();
  mouseTo(200, 750);
  key('KeyG');
  p = s1();
  ok('G ở view Top: gom lại, giữ H và góc xoay', /Gom lại \(top\)/.test(lastToast()) && Math.abs(p[5] - before[5]) < 1e-9 && Math.abs(p[8] - before[8]) < 1e-9,
    lastToast().split('\n')[0]);
  await sleep(600);
  key('KeyG', { shiftKey: true });
  ok('Shift+G ở view Top: chạy được', /Gom lại \(top\)/.test(lastToast()), lastToast().replace(/\n/g, ' | '));

  // Shift + kéo cuboid trong view 3D lớn: trượt 2 m theo x trên mặt đất
  await sleep(600);
  before = s1().slice();
  const z0 = bottomOf(before);
  const a = screenOf([before[0], before[1], before[2]]);
  // điểm đích: cùng độ cao đáy, dời 2 m theo x
  const hit0 = helper.rayPlaneZ(helper.unprojectRay(PV, [a[0] / W * 2 - 1, 1 - a[1] / Hp * 2]), z0);
  const b = screenOf([hit0[0] + 2, hit0[1], z0]);
  ev = pointer('pointerdown', a[0], a[1], { shiftKey: true });
  ok('Shift+bấm trúng cuboid: bắt đầu kéo, CVAT không nhận', ev.defaultPrevented && ev._immediate);
  pointer('pointermove', (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, { shiftKey: true });
  pointer('pointermove', b[0], b[1], { shiftKey: true });
  ok('khi kéo: mesh cuboid đi theo chuột', Math.abs(carMesh.position.x - 2) < 0.05, `mesh dx ${f2(carMesh.position.x)}`);
  pointer('pointerup', b[0], b[1], { shiftKey: true });
  ev = pointer('click', b[0], b[1], { shiftKey: true });
  p = s1();
  ok('thả chuột: cuboid dời 2 m theo x, đáy sát đất', Math.abs(p[0] - before[0] - 2) < 0.05 && Math.abs(p[1] - before[1]) < 0.05 &&
    Math.abs(bottomOf(p) - GROUND_Z) < 0.05, `dx ${f2(p[0] - before[0])} dy ${f2(p[1] - before[1])} đáy ${f2(bottomOf(p))}`);
  ok('click theo sau bị nuốt (không đổi chọn trong CVAT)', ev._immediate);
  // Shift+bấm chỗ trống: để CVAT xử lý
  ev = pointer('pointerdown', 20, 20, { shiftKey: true });
  ok('Shift+bấm ngoài cuboid: không chặn', !ev.defaultPrevented);
  pointer('pointerup', 20, 20, { shiftKey: true });

  // Ctrl+click vào người (ngoài cuboid đang chọn): tạo cuboid mới với nhãn đang chọn
  await sleep(600);
  const pp = screenOf([ped.x, ped.y, ped.z]);
  ev = pointer('pointerdown', pp[0], pp[1], { ctrlKey: true });
  ok('Ctrl+click: CVAT không nhận cú bấm', ev.defaultPrevented && ev._immediate);
  pointer('pointerup', pp[0], pp[1], { ctrlKey: true });
  ev = pointer('click', pp[0], pp[1], { ctrlKey: true });
  ok('Ctrl+click: click theo sau bị nuốt', ev._immediate);
  await sleep(50);
  const added = states.find((x) => x.clientID === 2);
  ok('Ctrl+click vào người: tạo cuboid mới', !!added, lastToast().split('\n')[0]);
  if (added) {
    const q = added.points;
    ok('cuboid mới ôm người, đáy sát đất', Math.hypot(q[0] - ped.x, q[1] - ped.y) < 0.3 && Math.abs(bottomOf(q) - GROUND_Z) < 0.05 &&
      q[8] > 1.6 && q[8] < 2.1, `tâm (${f2(q[0])}, ${f2(q[1])}) L ${f2(q[6])} W ${f2(q[7])} H ${f2(q[8])}`);
  }
  await sleep(900);
  ok('sau khi tạo: chọn luôn cuboid mới (ACTIVATE_OBJECT)', activated === 2, JSON.stringify(actions.filter((x) => x.type === 'ACTIVATE_OBJECT')));

  // Ctrl+click vào xe trong khi đang chọn người: tạo thêm cuboid (bấm ngoài cuboid đang chọn)
  // Chọn lại xe rồi Ctrl+click vào xe: fit lại cuboid xe, không tạo mới
  activated = 1;
  const nStates = states.length;
  const carNow = s1();
  const cp = screenOf([carNow[0], carNow[1], carNow[2] + 0.3]);
  pointer('pointerdown', cp[0], cp[1], { ctrlKey: true });
  pointer('pointerup', cp[0], cp[1], { ctrlKey: true });
  pointer('click', cp[0], cp[1], { ctrlKey: true });
  await sleep(50);
  ok('Ctrl+click trong cuboid đang chọn: fit lại, không tạo mới', states.length === nStates && /Fit lại/.test(lastToast()),
    lastToast().split('\n')[0]);

  // Cuboid dạng track: G chỉ dời chỗ, không đổi kích thước
  await sleep(600);
  const st1 = states.find((x) => x.clientID === 1);
  st1.objectType = 'track';
  st1.points = [carBox.x + 0.6, carBox.y - 0.4, carBox.z + 0.55, 0, 0, carBox.yaw, carBox.L + 0.2, carBox.W + 0.2, carBox.H + 0.1, 0, 0, 0, 0, 0, 0, 0];
  before = st1.points.slice();
  activated = 1;
  mouseTo(640, 300);
  key('KeyG');
  p = s1();
  ok('track + G: giữ nguyên L, W, H và góc', [5, 6, 7, 8].every((k) => Math.abs(p[k] - before[k]) < 1e-9), lastToast().split('\n')[0]);
  ok('track + G: dời về đúng xe, đáy sát đất', Math.hypot(p[0] - carBox.x, p[1] - carBox.y) < 0.1 && Math.abs(bottomOf(p) - GROUND_Z) < 0.05,
    `tâm lệch ${f2(Math.hypot(p[0] - carBox.x, p[1] - carBox.y))} m, đáy ${f2(bottomOf(p))}`);
  await sleep(600);
  before = s1().slice();
  mouseTo(200, 750);
  key('KeyG');
  p = s1();
  ok('track + G ở view Top: giữ nguyên kích thước', [6, 7, 8].every((k) => Math.abs(p[k] - before[k]) < 1e-9), lastToast().split('\n')[0]);
  st1.objectType = 'shape';

  // Track có 3 keyframe (frame 0, 5, 10), đang ở frame 5: đổi kích thước ở frame 5 thì frame 0 và 10 đổi theo
  await sleep(600);
  const tk = (x) => [x, 4, GROUND_Z + 0.8, 0, 0, 0, 4.5, 1.9, 1.6, 0, 0, 0, 0, 0, 0, 0];
  trackShapes[0] = tk(6); trackShapes[5] = tk(8); trackShapes[10] = tk(10);
  curFrame = 5;
  const tState = { ...trackStateAt(5) };
  states.push(tState);
  activated = 99;
  mouseTo(640, 750); // view Side
  key('KeyW');
  key('KeyW');
  ok('track: W ở frame 5 tăng H 4 cm', Math.abs(trackShapes[5][8] - 1.64) < 1e-6, `H frame 5 = ${trackShapes[5][8].toFixed(2)}`);
  ok('track: chưa áp ngay (chờ thôi bấm)', Math.abs(trackShapes[0][8] - 1.6) < 1e-9);
  await sleep(1100);
  ok('track: keyframe 0 và 10 nhận H mới, đáy giữ nguyên',
    [0, 10].every((f) => Math.abs(trackShapes[f][8] - 1.64) < 1e-6 && Math.abs(bottomOf(trackShapes[f]) - GROUND_Z) < 1e-6),
    `H: ${[0, 5, 10].map((f) => trackShapes[f][8].toFixed(2)).join(' / ')} · ${lastToast()}`);
  // CVAT tự đổi kích thước (kéo cạnh ở view Side): L dài thêm 0.3 m
  const L0 = trackShapes[0][6], x0 = trackShapes[0][0];
  const cur = states.find((x) => x.clientID === 99);
  const resized = cur.points.slice();
  resized[6] += 0.3;
  el.perspective.dispatchEvent(new CustomEvent('canvas.edited', { detail: { state: { ...cur, points: cur.points.slice() }, points: resized } }));
  await sleep(1100);
  ok('track: CVAT kéo cạnh L +0.3 m, keyframe khác cũng dài ra', [0, 10].every((f) => Math.abs(trackShapes[f][6] - L0 - 0.3) < 1e-6),
    `L: ${[0, 5, 10].map((f) => trackShapes[f][6].toFixed(2)).join(' / ')}`);
  ok('track: keyframe khác giữ mặt sau (phía LiDAR), dài về phía trước', Math.abs(trackShapes[0][0] - trackShapes[0][6] / 2 - (x0 - L0 / 2)) < 1e-6,
    `mặt sau frame 0: ${(x0 - L0 / 2).toFixed(2)} -> ${(trackShapes[0][0] - trackShapes[0][6] / 2).toFixed(2)}`);
  // Phím E (xoay 90°, đổi chỗ L/W): kích thước thật không đổi nên không áp cho keyframe khác
  const before0 = trackShapes[0].slice();
  mouseTo(200, 750); // view Top
  helper.set({ batchTurn: false });
  key('KeyE');
  await sleep(1100);
  helper.set({ batchTurn: true });
  ok('track: xoay 90° (E) không đổi kích thước keyframe khác', trackShapes[0].every((v, k) => Math.abs(v - before0[k]) < 1e-9),
    `frame 5: L ${trackShapes[5][6].toFixed(2)} W ${trackShapes[5][7].toFixed(2)} · frame 0: L ${trackShapes[0][6].toFixed(2)} W ${trackShapes[0][7].toFixed(2)}`);
  ok('E ở view Top: xoay +90°, đổi chỗ L/W', Math.abs(trackShapes[5][6] - 1.9) < 1e-6 && Math.abs(trackShapes[5][7] - 4.8) < 1e-6);
  states.pop();
  activated = 1;
  curFrame = 0;

  // ---------------- Quay đầu (E)
  // Track có keyframe 0, 5, 10 và keyframe outside 12. Kích thước thật = khung đáy theo trục x, y.
  const near = (u, v, eps = 1e-6) => Math.abs(u - v) < eps;
  const HALF = Math.PI / 2;
  const setup = async (frame, opts = {}) => {
    await sleep(700);
    for (const k of Object.keys(trackShapes)) delete trackShapes[k];
    trackOutside.clear();
    for (const [k, x] of [[0, 6], [5, 8], [10, 10], [12, 11]]) if (!opts.only || opts.only.includes(k)) trackShapes[k] = tk(x);
    if (12 in trackShapes) trackOutside.add(12);
    const i = states.findIndex((x) => x.clientID === 99);
    if (i >= 0) states.splice(i, 1);
    curFrame = frame;
    states.push({ ...trackStateAt(frame) });
    activated = 99;
    helper.unfollow();
    helper.set({ batchTurn: true, trackSyncSize: true, ...(opts.set || {}) });
    mouseTo(200, 750); // view Top
    notify();
    await sleep(20);
  };
  // Cuboid ở frame f có khung đáy dx x dy (theo trục world)? Chấp nhận mọi yaw bội của 90°.
  const footprint = (f, dx, dy) => {
    const s = trackStateAt(f).points, q = Math.round(s[5] / HALF);
    if (!near(s[5], q * HALF)) return false;
    return q % 2 ? near(s[6], dy) && near(s[7], dx) : near(s[6], dx) && near(s[7], dy);
  };
  const show = (f) => { const s = trackStateAt(f).points; return `f${f}: yaw ${(s[5] * 180 / Math.PI).toFixed(0)} L ${f2(s[6])} W ${f2(s[7])}`; };
  const upTo = (n, skip = []) => [...Array(n + 1).keys()].filter((f) => !skip.includes(f));
  const KF = [0, 5, 10, 12];
  const shows = (fs_) => fs_.map(show).join(' · ');

  // Quay hàng loạt bật: mọi keyframe (cả outside) quay theo, không frame nào bị méo
  await setup(5);
  key('KeyE');
  await sleep(300);
  ok('E hàng loạt: mọi keyframe quay +90° cùng nhau', KF.every((f) => near(trackShapes[f][5], HALF)), shows(KF));
  ok('E hàng loạt: không frame nào đổi kích thước', upTo(12).every((f) => footprint(f, 4.5, 1.9)), shows([2, 7, 11]));
  ok('E hàng loạt: không thêm keyframe, vẫn giữ outside', keyframeList().join() === '0,5,10,12' && trackOutside.has(12), keyframeList().join());
  key('KeyE', { shiftKey: true });
  await sleep(300);
  ok('Shift+E hàng loạt: quay ngược, về đúng như cũ', KF.every((f) => near(trackShapes[f][5], 0) && near(trackShapes[f][6], 4.5)), lastToast());
  key('KeyE');
  await sleep(300);
  key('KeyE');
  await sleep(300);
  ok('E 2 lần: quay đầu 180°, kích thước như cũ', KF.every((f) => near(Math.abs(trackShapes[f][5]), Math.PI) &&
    near(trackShapes[f][6], 4.5) && near(trackShapes[f][7], 1.9)), shows(KF));

  await setup(3); // frame đang xem chưa là keyframe
  key('KeyE');
  await sleep(300);
  ok('E hàng loạt ở frame chưa là keyframe: không méo', upTo(12).every((f) => footprint(f, 4.5, 1.9)), shows([0, 2, 3, 4, 7]));

  // Quay hàng loạt rồi đổi kích thước (D ở view Top: nới mặt phải, theo trục x)
  await setup(5);
  key('KeyE');
  await sleep(700);
  key('KeyD');
  await sleep(1100);
  ok('E hàng loạt rồi D: mọi frame nhận đúng kích thước mới', upTo(12).every((f) => footprint(f, 4.52, 1.9)), shows([0, 2, 5, 10, 12]));
  await setup(5);
  key('KeyD');
  await sleep(30);
  key('KeyE');
  await sleep(1300);
  ok('D rồi E ngay (chưa kịp áp): đúng trục', upTo(12).every((f) => footprint(f, 4.52, 1.9)), shows(KF));

  // Quay hàng loạt tắt: chỉ frame đang xem quay
  await setup(5, { set: { batchTurn: false } });
  key('KeyE');
  await sleep(300);
  ok('tắt hàng loạt, E: frame đang xem quay', near(trackShapes[5][5], HALF) && near(trackShapes[5][6], 1.9), show(5));
  ok('tắt hàng loạt, E: frame khác giữ góc và kích thước', upTo(12, [5]).every((f) => {
    const s = trackStateAt(f).points;
    return near(s[5], 0) && near(s[6], 4.5) && near(s[7], 1.9);
  }), shows([3, 4, 6, 8]));
  await sleep(600);
  key('KeyD');
  await sleep(1100);
  ok('tắt hàng loạt, E rồi D: L/W frame khác không bị đổi chỗ', upTo(12).every((f) => footprint(f, 4.52, 1.9)), shows([0, 4, 5, 6, 10, 12]));
  key('KeyU');
  await sleep(400);
  ok('tắt hàng loạt, E rồi U: L/W frame khác không bị đổi chỗ', upTo(12).every((f) => footprint(f, 4.52, 1.9)), lastToast());
  key('KeyE', { shiftKey: true });
  await sleep(300);
  ok('tắt hàng loạt: Shift+E quay frame đó về như cũ', near(trackShapes[5][5], 0) && near(trackShapes[5][6], 4.52), show(5));
  await setup(0, { only: [0], set: { batchTurn: false } });
  key('KeyE');
  await sleep(300);
  ok('tắt hàng loạt, không có keyframe sau: không thêm keyframe', keyframeList().join() === '0' && footprint(3, 4.5, 1.9), keyframeList().join());

  // Xe rẽ thật (yaw 0 -> 90, L/W không đổi chỗ): đổi kích thước không được coi là quay đầu
  await setup(5);
  trackShapes[10][5] = HALF; trackShapes[12][5] = HALF;
  key('KeyD');
  await sleep(1100);
  ok('xe rẽ thật 90°: đổi L không làm đổi chỗ L/W frame khác', near(trackShapes[10][6], 4.52) && near(trackShapes[10][7], 1.9), shows([5, 10]));

  // E ở mọi view, kể cả view 3D, miễn đã chọn cuboid
  for (const [nm, x, y] of [['Side', 640, 750], ['Front', 1000, 750], ['3D', 640, 300]]) {
    await setup(5);
    mouseTo(x, y);
    ev = key('KeyE');
    await sleep(300);
    ok(`E khi chuột ở view ${nm}: quay đầu được`, ev.defaultPrevented && KF.every((f) => near(trackShapes[f][5], HALF)), show(5));
  }
  activated = null;
  ev = key('KeyE');
  ok('E ở view 3D khi chưa chọn cuboid: không chặn phím', !ev.defaultPrevented);

  // CVAT trả lời chậm: bấm E liên tục không làm các keyframe lệch nhau
  await setup(5);
  apiDelay = 40;
  key('KeyE');
  key('KeyE');
  await sleep(50);
  key('KeyE');
  await sleep(900);
  ok('E liên tục khi CVAT chậm: keyframe vẫn cùng hướng', !near(trackShapes[5][5], 0) && KF.every((f) => near(trackShapes[f][5], trackShapes[5][5])), shows(KF));
  // Đổi kích thước rồi sang frame sau ngay: frame mới trên màn hình có kích thước mới
  await setup(5);
  key('KeyD');
  await sleep(30);
  curFrame = 6;
  states.splice(states.findIndex((x) => x.clientID === 99), 1, { ...trackStateAt(6) });
  notify();
  await sleep(700);
  ok('D rồi sang frame sau ngay: frame sau có kích thước mới', near(states.find((x) => x.clientID === 99).points[6], 4.52), show(6));
  apiDelay = 0;

  // Shape: E chỉ quay cuboid đó
  activated = 1;
  await sleep(700);
  before = s1().slice();
  mouseTo(640, 300);
  key('KeyE');
  p = s1();
  ok('E với shape ở view 3D: quay 90°, đổi chỗ L/W', near(p[6], before[7]) && near(p[7], before[6]));
  await sleep(600);
  key('KeyE', { shiftKey: true });
  const upd = actions.filter((x) => x.type === 'UPDATE_ANNOTATIONS_SUCCESS');
  ok('cập nhật giao diện: minZ/maxZ hợp lệ', upd.length > 0 && upd.every((x) => Number.isFinite(x.payload.minZ) && Number.isFinite(x.payload.maxZ)));
  states.splice(states.findIndex((x) => x.clientID === 99), 1);
  for (const k of Object.keys(trackShapes)) delete trackShapes[k];
  trackOutside.clear();
  helper.unfollow();
  curFrame = 0;
  activated = 1;
  notify();

  // Phím mũi tên: dời cuboid theo hướng phím trên màn hình (view Top: → = +x, ↑ = +y), không đổi kích thước
  await sleep(600);
  before = s1().slice();
  mouseTo(200, 750);
  ev = key('ArrowRight');
  await sleep(600);
  key('ArrowUp', { shiftKey: true });
  p = s1();
  ok('→ rồi Shift+↑ ở view Top: dời +5 cm x, +1 cm y', ev.defaultPrevented && Math.abs(p[0] - before[0] - 0.05) < 1e-6 &&
    Math.abs(p[1] - before[1] - 0.01) < 1e-6 && [5, 6, 7, 8].every((k) => Math.abs(p[k] - before[k]) < 1e-9), lastToast());
  await sleep(600);
  before = s1().slice();
  mouseTo(640, 750); // view Side
  key('ArrowUp');
  p = s1();
  ok('↑ ở view Side khi khoá đất bật: không bay lên', Math.abs(p[2] - before[2]) < 1e-9, lastToast());
  mouseTo(640, 300);
  ev = key('ArrowRight');
  ok('mũi tên khi chuột ngoài 3 view: không chặn (CVAT xử lý)', !ev.defaultPrevented);

  // ---------------- Tự gom track ở frame sau
  // Xe chạy dọc trục x, 0.6 m mỗi frame. Chỉnh track ở frame 0 (G), rồi sang frame 1, 2, 3: tool tự dời track
  // theo cụm điểm và lưu keyframe. Như CVAT: Redux đổi frame trước, point cloud của frame mới tải sau.
  await sleep(600);
  helper.unfollow();
  const carAt = (k) => car(6 + 0.6 * k, -6, 0);
  const clouds = [0, 1, 2, 3, 4].map((k) => scan([carAt(k)]));
  const showCloud = (k) => {
    scenes.perspective.remove(cloud);
    cloud = new Points(new Geo(), new Mat());
    cloud.geometry.setAttribute('position', new Attr(clouds[k], 3));
    scenes.perspective.add(cloud);
  };
  for (const k of Object.keys(trackShapes)) delete trackShapes[k];
  const c0 = carAt(0);
  trackShapes[0] = [c0.x + 0.3, c0.y + 0.2, c0.z + 0.6, 0, 0, 0, c0.L + 0.2, c0.W + 0.2, c0.H + 0.1, 0, 0, 0, 0, 0, 0, 0];
  const putTrack = () => {
    const i = states.findIndex((x) => x.clientID === 99);
    if (i >= 0) states.splice(i, 1);
    states.push({ ...trackStateAt(curFrame) });
  };
  showCloud(0);
  putTrack();
  activated = 99;
  notify();
  mouseTo(640, 300);
  key('KeyG');
  ok('track: G ở frame 0 dời về đúng xe', Math.abs(trackShapes[0][0] - c0.x) < 0.1, `x ${trackShapes[0][0].toFixed(2)} (xe ${c0.x})`);
  const goFrame = async (k) => {
    curFrame = k;
    putTrack();
    notify();
    await sleep(200);
    showCloud(k);
    await sleep(700);
  };
  for (const k of [1, 2, 3]) {
    await goFrame(k);
    const sh = trackShapes[k], ck = carAt(k);
    ok(`tự gom track: frame ${k} có keyframe ở đúng xe`, !!sh && Math.abs(sh[0] - ck.x) < 0.1 && Math.abs(sh[1] - ck.y) < 0.1 &&
      [6, 7, 8].every((j) => Math.abs(sh[j] - trackShapes[0][j]) < 1e-9),
    sh ? `x ${sh[0].toFixed(2)} (xe ${ck.x.toFixed(2)}) · ${lastToast().split('\n')[0]}` : 'không có keyframe');
  }
  helper.set({ autoTrack: false });
  await goFrame(4);
  ok('tắt tự gom track: frame 4 không tự tạo keyframe', !trackShapes[4], helper.check().autoTrack === false ? 'autoTrack: false' : '');
  helper.set({ autoTrack: true });
  // Keyframe bạn đã làm ở frame sau không bị đè
  await goFrame(3);
  const mine = trackShapes[3].slice();
  mine[0] += 0.5;
  trackShapes[3] = mine;
  curFrame = 2; putTrack(); notify(); await sleep(100);
  {
    // chỉnh lại track ở frame 2 để theo lại từ đây
    const st2 = states.find((x) => x.clientID === 99);
    el.perspective.dispatchEvent(new CustomEvent('canvas.edited', { detail: { state: { ...st2, points: st2.points.slice() }, points: st2.points.map((v, j) => (j === 1 ? v + 0.01 : v)) } }));
  }
  await goFrame(3);
  ok('tự gom track: không đè keyframe có sẵn', Math.abs(trackShapes[3][0] - mine[0]) < 1e-9);
  states.splice(states.findIndex((x) => x.clientID === 99), 1);
  helper.unfollow();
  curFrame = 0;
  showCloud(0);
  activated = 1;
  notify();
  await sleep(300);

  // ---------------- Đồng nhất kích thước keyframe track (phím U)
  // Track có 3 keyframe kích thước khác nhau; đang ở frame 5: U thì mọi keyframe lấy kích thước ở frame 5
  const kbox = (x, L, W, H) => [x, -6, GROUND_Z + H / 2, 0, 0, 0, L, W, H, 0, 0, 0, 0, 0, 0, 0];
  for (const k of Object.keys(trackShapes)) delete trackShapes[k];
  trackShapes[0] = kbox(6, 4.2, 1.8, 1.5);
  trackShapes[5] = kbox(8, 4.7, 2.1, 1.7);
  trackShapes[10] = kbox(10, 5.0, 2.2, 1.9);
  const rear0 = trackShapes[0][0] - trackShapes[0][6] / 2;
  curFrame = 5; putTrack(); activated = 99; notify();
  const nAct = actions.length;
  ev = key('KeyU');
  await sleep(300);
  ok('U: mọi keyframe lấy kích thước ở frame 5', ev.defaultPrevented &&
    [0, 10].every((f) => [6, 7, 8].every((j) => Math.abs(trackShapes[f][j] - trackShapes[5][j]) < 1e-9)),
  `${[0, 5, 10].map((f) => trackShapes[f].slice(6, 9).map((v) => v.toFixed(1)).join('×')).join(' / ')} · ${lastToast()}`);
  ok('U: keyframe khác giữ mặt sau (phía LiDAR), đáy giữ nguyên',
    Math.abs(trackShapes[0][0] - trackShapes[0][6] / 2 - rear0) < 1e-9 && Math.abs(bottomOf(trackShapes[0]) - GROUND_Z) < 1e-9);
  ok('U: cập nhật cuboid trên màn hình (UPDATE_ANNOTATIONS_SUCCESS)',
    actions.slice(nAct).some((a) => a.type === 'UPDATE_ANNOTATIONS_SUCCESS' && a.payload.states.some((x) => x.clientID === 99)));
  states.splice(states.findIndex((x) => x.clientID === 99), 1);
  activated = 1; curFrame = 0; notify();
  ev = key('KeyU');
  ok('U khi đang chọn shape: không chặn phím', !ev.defaultPrevented);
  await sleep(200);

  // ---------------- Extension: bridge.js nối popup (chrome.storage) với script trong trang
  const chromeStore = {};
  const storageListeners = [], runtimeListeners = [];
  const clone = (v) => (v === undefined ? v : JSON.parse(JSON.stringify(v)));
  sandbox.chrome = {
    storage: {
      local: {
        get(defaults, cb) {
          const out = {};
          for (const k of Object.keys(defaults)) out[k] = k in chromeStore ? clone(chromeStore[k]) : defaults[k];
          setTimeout(() => cb(out), 0);
        },
        set(obj, cb) {
          const changes = {};
          for (const k of Object.keys(obj)) { changes[k] = { oldValue: clone(chromeStore[k]), newValue: clone(obj[k]) }; chromeStore[k] = clone(obj[k]); }
          setTimeout(() => { storageListeners.forEach((fn) => fn(changes, 'local')); if (cb) cb(); }, 0);
        },
      },
      onChanged: { addListener: (fn) => storageListeners.push(fn) },
    },
    runtime: { onMessage: { addListener: (fn) => runtimeListeners.push(fn) } },
  };
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'extension', 'bridge.js'), 'utf8'), sandbox);
  await sleep(100);
  // Popup tắt "tự gom track" và "tự dính mặt đất"
  sandbox.chrome.storage.local.set({ settings: { groundLock: false, autoTrack: false, trackSyncSize: true, batchTurn: false } });
  await sleep(100);
  let cs = helper.check();
  ok('popup tắt công tắc: trang nhận ngay', cs.groundLock === false && cs.autoTrack === false && cs.trackSyncSize === true && cs.batchTurn === false,
    `groundLock ${cs.groundLock}, autoTrack ${cs.autoTrack}, trackSyncSize ${cs.trackSyncSize}`);
  // Bấm J trong trang: popup (chrome.storage) cũng đổi theo
  key('KeyJ');
  await sleep(100);
  ok('phím J trong trang: lưu về extension', chromeStore.settings && chromeStore.settings.groundLock === true && chromeStore.settings.batchTurn === false && helper.check().groundLock === true,
    JSON.stringify(chromeStore.settings));
  // Như Chrome: gửi tin cho mọi bộ nghe, chờ bộ nào trả lời
  const sendRuntime = (msg) => new Promise((resolve) => {
    let waiting = false;
    for (const fn of runtimeListeners) if (fn(msg, {}, resolve) === true) waiting = true;
    if (!waiting) setTimeout(() => resolve(null), 50);
  });
  // Popup hỏi trạng thái trang
  const statusRes = await sendRuntime({ type: 'status' });
  ok('popup hỏi trạng thái: thấy job 3D', !!statusRes && statusRes.loaded && statusRes.status && statusRes.status.canvas3d &&
    statusRes.status.cloudPoints > 0, statusRes ? `${statusRes.status && statusRes.status.version} · ${statusRes.status && statusRes.status.cloudPoints} điểm` : 'không trả lời');
  // Nút "Tất cả track trong job": mỗi track lấy trung vị L, W, H các keyframe
  trackShapes[0] = kbox(6, 4.2, 1.8, 1.5);
  trackShapes[5] = kbox(8, 4.7, 2.1, 1.7);
  trackShapes[10] = kbox(10, 5.0, 2.2, 1.9);
  const allRes = await sendRuntime({ type: 'command', name: 'unifyAll' });
  ok('popup "tất cả track": trung vị L/W/H cho mọi keyframe', !!allRes && allRes.ok &&
    [0, 5, 10].every((f) => Math.abs(trackShapes[f][6] - 4.7) < 1e-9 && Math.abs(trackShapes[f][7] - 2.1) < 1e-9 && Math.abs(trackShapes[f][8] - 1.7) < 1e-9),
  allRes ? allRes.message : 'không trả lời');
  const selRes = await sendRuntime({ type: 'command', name: 'unifySelected' });
  ok('popup "track đang chọn" khi đang chọn shape: báo rõ', !!selRes && !selRes.ok && /shape/.test(selRes.message), selRes && selRes.message);
  for (const k of Object.keys(trackShapes)) delete trackShapes[k];
  sandbox.chrome.storage.local.set({ settings: { groundLock: true, autoTrack: true, trackSyncSize: true } });
  await sleep(100);

  // ---------------- , . xoay; Ctrl+A / C / V / Delete cả frame
  {
    activated = 1;
    await sleep(700);
    for (const [x, y] of [[640, 300], [640, 750]]) {
      mouseTo(x, y);
      before = s1().slice();
      key('Comma');
      ok(', xoay +1° (view 3D và Side)', near(s1()[5] - before[5], Math.PI / 180) && near(s1()[6], before[6]));
      await sleep(550);
      key('Period', { shiftKey: true });
      ok('Shift+. xoay −0.2°', near(s1()[5] - before[5], (0.8 * Math.PI) / 180));
      await sleep(550);
    }

    // CVAT giả có shape theo frame và 1 track (id 99), như cvat-core: put, delete, outside, keyframe
    const shapes = [];
    let seq = 500;
    const view_ = (o) => ({ ...o, points: o.points.slice(), delete: async () => { if (!o.lock) shapes.splice(shapes.indexOf(o), 1); return !o.lock; } });
    class FakeState { constructor(d) { if (!Number.isInteger(d.frame)) throw new Error('frame'); Object.assign(this, d, { clientID: null }); } }
    const trackAt = (f) => {
      const s = trackStateAt(f), was = s.outside;
      s.save = async () => {
        trackShapes[f] = s.points.slice();
        if (s.outside) trackOutside.add(f); else trackOutside.delete(f);
        return s;
      };
      return Object.assign(s, { outside: !!was });
    };
    const old = { ...jobInstance.annotations };
    jobInstance.stopFrame = 12;
    jobInstance.annotations.get = async (f) => {
      const out = shapes.filter((o) => o.frame === f).map((o) => Object.assign(Object.create(FakeState.prototype), view_(o)));
      if (keyframeList().length) out.push(Object.assign(Object.create(FakeState.prototype), trackAt(f), {}));
      // save() của track đọc từ chính đối tượng trả về
      const t = out.find((x) => x.clientID === 99);
      if (t) t.save = async () => { trackShapes[f] = t.points.slice(); if (t.outside) trackOutside.add(f); else trackOutside.delete(f); return t; };
      return out;
    };
    jobInstance.annotations.put = async (list) => {
      for (const s of list) { if (!(s instanceof FakeState) || s.clientID !== null) throw new Error('put sai kiểu'); shapes.push({ ...s, clientID: seq++ }); }
    };
    const realDispatch = store.dispatch;
    store.dispatch = (a) => { if (a.type === 'FETCH_ANNOTATIONS_SUCCESS') states.splice(0, states.length, ...a.payload.states); return realDispatch(a); };
    const keep = states.slice();
    const load = async (f) => { states.splice(0, states.length, ...(await jobInstance.annotations.get(f))); curFrame = f; notify(); await sleep(250); };
    const ctrl = { ctrlKey: true };
    const at = (f) => shapes.filter((o) => o.frame === f);

    helper.set({ autoTrack: false });
    for (const k of Object.keys(trackShapes)) delete trackShapes[k];
    trackOutside.clear();
    trackShapes[0] = tk(6); trackShapes[10] = tk(16);
    shapes.push({ clientID: 101, objectType: 'shape', shapeType: 'cuboid', frame: 3, label: labels[0], points: tk(20), attributes: { 7: 'a' } });
    shapes.push({ clientID: 102, objectType: 'shape', shapeType: 'cuboid', frame: 3, label: labels[1], points: tk(30), attributes: {}, lock: true });
    activated = null;
    await load(3);
    ok('Delete / Ctrl+C / Ctrl+V khi chưa Ctrl+A: để CVAT xử lý', !key('Delete').defaultPrevented && !key('KeyC', ctrl).defaultPrevented && !key('KeyV', ctrl).defaultPrevented);
    ok('Ctrl+A: chọn 3 object, chặn phím trình duyệt', key('KeyA', ctrl).defaultPrevented && /Đã chọn 3/.test(lastToast()), lastToast());
    key('KeyC', ctrl);
    const src = trackStateAt(3).points.slice();
    await load(6);
    const past = trackStateAt(2).points.slice();
    key('KeyV', ctrl);
    await sleep(100);
    ok('Ctrl+V ở frame khác: shape giữ nguyên vị trí, nhãn, thuộc tính', at(6).length === 2 && near(at(6)[0].points[0], 20) && near(at(6)[1].points[0], 30) &&
      at(6)[0].attributes[7] === 'a' && at(6)[1].label.id === 2 && at(3).length === 2, lastToast());
    ok('Ctrl+V: track về đúng vị trí đã chép, không tạo track trùng', trackShapes[6] && src.every((v, k) => near(v, trackShapes[6][k])) && !shapes.some((o) => o.objectType === 'track'));
    ok('Ctrl+V: giao diện hiện đủ object', states.length === 3);
    key('KeyV', ctrl);
    await sleep(100);
    ok('Ctrl+V lần 2 cùng frame: không trùng', at(6).length === 2, lastToast());
    ok('frame trước chỗ dán vẫn còn keyframe gốc', near(trackShapes[0][0], 6) && past.length === 16);

    // Xoá frame 3: frame 2, 4 giữ track; object khoá còn lại
    await load(3);
    const t4 = trackStateAt(4).points.slice();
    key('KeyA', ctrl);
    ev = key('Delete');
    await sleep(100);
    ok('Delete cả frame: xoá shape, bỏ qua object khoá', ev.defaultPrevented && at(3).length === 1 && at(3)[0].lock && at(6).length === 2, lastToast());
    ok('Delete cả frame: track chỉ ẩn ở frame này', trackStateAt(3).outside && !trackStateAt(2).outside && !trackStateAt(4).outside && !trackStateAt(6).outside &&
      t4.every((v, k) => near(v, trackStateAt(4).points[k])), keyframeList().join());
    ok('sau khi xoá: Delete lại là của CVAT', !key('Delete').defaultPrevented);
    key('KeyA', ctrl);
    pointer('pointerdown', 20, 20);
    ok('bấm chuột: bỏ chọn cả frame, Delete để CVAT xử lý', !key('Delete').defaultPrevented && at(3).length === 1);
    // Track đã bị xoá hẳn: dán thì tạo track mới
    for (const k of Object.keys(trackShapes)) delete trackShapes[k];
    trackOutside.clear();
    await load(8);
    key('KeyV', ctrl);
    await sleep(100);
    ok('dán track đã bị xoá: tạo track mới', at(8).filter((o) => o.objectType === 'track').length === 1 && at(8).length === 3, lastToast());

    Object.assign(jobInstance.annotations, old);
    store.dispatch = realDispatch;
    states.splice(0, states.length, ...keep);
    curFrame = 0;
    notify();
    await sleep(100);
  }

  // Phím G khi không chọn gì: không chặn (để CVAT dùng G như thường)
  activated = null;
  mouseTo(640, 300);
  ev = key('KeyG');
  ok('G khi chưa chọn cuboid: không chặn phím', !ev.defaultPrevented);

  console.log(fails ? `\n${fails} test FAIL` : '\nTất cả test đạt');
  process.exitCode = fails ? 1 : 0;
})().catch((e) => { console.error(e); process.exitCode = 1; });
