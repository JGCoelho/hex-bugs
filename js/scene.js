// three.js view: table, tiles, highlights, picking.
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { toWorld, fromWorld, parseKey } from './hex.js';
import { THEME, glyphTexture } from './pieces.js';

export const R = 1.0; // hex circumradius (world units)
// Tile thickness. One constant for the whole stack: the pitch a tower is built
// at, every ring and marker that sits on top of a piece, the Queen flash and the
// box the camera frames. Twice what it was, which is what turned the pieces from
// cards into slabs.
export const T = 0.8;
const SHRINK = 0.965; // leaves a hairline between tiles
// The top edge is rounded over an ellipse, not a circle: `RIM_OUT` across the
// piece and `RIM_DOWN` down it. A circular roundover has to take as much width as
// height, and 0.2 of the face is a lot to give away twice over -- the glyph loses
// size, and every piece stacked on one leaves the lower piece's shoulder showing
// as a bright ring. Stretching it downwards softens the same edge while keeping
// the lip thin. `RIM_OUT` is what the flat face on top gives up, so that is the
// face the glyph canvas is fitted to (see FACE in pieces.js).
const RIM_OUT = 0.09;
const RIM_DOWN = 0.22;
// The underside gets a small fillet instead. A piece stacks on the face of the one
// below, so a roundover down there opens a groove as wide as the two rims put
// together, and the upper piece reads as floating over a gap.
const RIM_BOT = 0.05;
// Rounded off the six points of the hexagon, in world units. The corners are cut,
// not the flats, so the piece keeps its width and only loses its tips.
const ROUND = 0.14;
// Segments per roundover. One would be a chamfer -- a cut corner, which is what
// the eye sees in the silhouette -- so two is the floor for anything round.
const RIM_SEG = 2;
const POINT_SEG = 2;
const COS30 = Math.cos(Math.PI / 6);

// The piece body: a hexagonal slab with the six points rounded and the top rim
// rounded off.
//
// CylinderGeometry has square edges and the build ships no bevel helper, so the
// shape is written out by hand: `2·(RIM_SEG+1)` rings of `6·(POINT_SEG+1)`
// vertices for the skin, plus one ring of each for the two caps, which are fans
// from their first vertex. At the defaults that is 6 rings of 18 and two more of
// 18: 144 vertices and 212 triangles, one buffer shared by every piece on the
// board.
//
// The caps keep rings of their own so the top face stays flat: sharing them with
// the skin would smear the rim's normals across the face the glyph sits on.
function tileGeometry(radius, height, rimOut, rimDown, rimBot) {
  const hh = height / 2;
  // Profile, bottom to top: out of the bottom cap, up the wall, into the top.
  const prof = [];
  for (let k = 0; k <= RIM_SEG; k++) {
    const a = (k / RIM_SEG) * (Math.PI / 2);  // 0 to 90 degrees round the rim
    prof.push([radius - rimBot + Math.sin(a) * rimBot, -hh + rimBot - Math.cos(a) * rimBot]);
  }
  for (let k = RIM_SEG; k >= 0; k--) {
    const a = (k / RIM_SEG) * (Math.PI / 2);
    prof.push([radius - rimOut + Math.sin(a) * rimOut, hh - rimDown + Math.cos(a) * rimDown]);
  }
  // Perimeter of one ring. Each point of the hexagon is an arc tangent to the two
  // flats beside it: the centre sits `round / cos 30` *inside* the sharp corner, so
  // the flats keep their distance from the axis and only the tips are cut away.
  const per = 6 * (POINT_SEG + 1);
  const pos = [];
  const ring = (rad, y) => {
    const d = rad - ROUND / COS30;
    for (let i = 0; i < 6; i++) {
      const th = (Math.PI / 3) * i;
      const cx = Math.sin(th) * d;
      const cz = Math.cos(th) * d;
      for (let k = 0; k <= POINT_SEG; k++) {
        const phi = th - Math.PI / 6 + (k / POINT_SEG) * (Math.PI / 3);
        pos.push(cx + Math.sin(phi) * ROUND, y, cz + Math.cos(phi) * ROUND);
      }
    }
  };
  const rings = prof.length;
  for (const [rad, y] of prof) ring(rad, y);
  const upperCap = prof[rings - 1][0];
  const lowerCap = prof[0][0];
  const topCap = rings * per;
  const botCap = topCap + per;
  // The caps in the order the groups below expect them: top first (the light
  // material), then the underside.
  ring(upperCap, hh);
  ring(lowerCap, -hh);
  const idx = [];
  for (let k = 0; k < rings - 1; k++) {
    const b = k * per;
    const t = (k + 1) * per;
    for (let i = 0; i < per; i++) {
      const j = (i + 1) % per;
      idx.push(b + i, b + j, t + i, b + j, t + j, t + i);
    }
  }
  for (let i = 1; i < per - 1; i++) idx.push(topCap, topCap + i, topCap + i + 1);  // up
  for (let i = 1; i < per - 1; i++) idx.push(botCap, botCap + i + 1, botCap + i);  // down
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setIndex(idx);
  // Three materials, in the order `mats` passes them: the wall (dark) up to where
  // the top rim begins, the rounded top and its face (light), the underside (dark).
  const band = per * 6;
  const cap = (per - 2) * 3;
  const skin = (RIM_SEG + 1) * band;              // bands up to and including the wall
  const upper = (rings - 2 - RIM_SEG) * band + cap; // the top rim's bands, then its cap
  geo.addGroup(0, skin, 0);
  geo.addGroup(skin, upper, 1);
  geo.addGroup(skin + upper, cap, 2);
  geo.computeVertexNormals();
  return geo;
}

export function createView(canvas, opts = {}) {
  // preserveDrawingBuffer keeps the last frame alive for screenshots (see
  // ?still=/?shot=); it also makes the driver copy the framebuffer every frame,
  // so the game itself runs without it. Antialiasing is dropped on dense screens:
  // at more than one and a half device pixels per CSS pixel the edges are already
  // smooth, and MSAA there costs a buffer four times the area.
  const dpr = window.devicePixelRatio || 1;
  const MAX_PIXELS = 4.2e6; // about 2560x1640
  const pixelCap = dpr < 1.5 ? 1.5 : 2;
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: dpr < 1.5,
    preserveDrawingBuffer: !!opts.keepBuffer,
    powerPreference: 'high-performance',
  });
  // The board only changes when a tile does, so the shadow pass is driven by hand
  // (`sync` and the tile animation set needsUpdate): dragging or zooming the
  // camera no longer re-renders the whole depth map for nothing.
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.autoUpdate = false;
  renderer.shadowMap.type = THREE.PCFShadowMap;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;

  const scene = new THREE.Scene();
  // A dark orange table: the page, the far fog and the table all sit in the same
  // warm family, so the hive reads as a board on a lit surface rather than a
  // diagram floating in the void.
  const BG = 0x241004;
  scene.background = new THREE.Color(BG);
  // ---------- camera ----------
  // One fixed view for the whole game: looking north, tilted 20° from vertical,
  // perspective. The direction is two constants re-applied on every frame, so
  // nothing -- a drag, a zoom, a resize -- can tilt it. To see more of the board
  // the camera backs off along that same direction, south and up in proportion,
  // which is what keeps the angle while the framing changes.
  const ELEV = (20 * Math.PI) / 180; // inclination: angle between the view and vertical
  const SIN = Math.sin(ELEV);
  const COS = Math.cos(ELEV);
  // Target -> camera, unit length: the camera sits south of what it looks at,
  // which puts north at the top of the screen.
  const VIEW = new THREE.Vector3(0, COS, SIN);
  const FOV = 42;
  // tan of half the design field of view. The camera's fov is vertical, so on a
  // portrait window this is the *horizontal* field that has to be held instead:
  // a 42° vertical fov on a phone is a 20° horizontal one, which squeezes the
  // board into a slot and then pushes the camera so far back that the
  // perspective flattens into an isometric one. Below an aspect of 1 the
  // vertical fov grows to keep the horizontal field, and stops growing at the
  // floor -- past that the lens would be a fisheye.
  const TAN = Math.tan((FOV / 2) * (Math.PI / 180));
  const ASPECT_FLOOR = 0.62;
  function frameTan(w, h) {
    return TAN / Math.min(1, Math.max(ASPECT_FLOOR, w / h));
  }
  // Near/far follow the distance (see applyFrame): every unit of depth range
  // spent is precision lost to z-fighting between the table, the grid and the
  // tiles lying almost on it, and the whole range slides with the camera.
  const camera = new THREE.PerspectiveCamera(FOV, 1, 0.5, 90);
  camera.position.copy(VIEW).multiplyScalar(20);
  camera.lookAt(0, 0, 0);

  // The fog has to move with the camera or backing off would dim the hive: the
  // band is a multiple of the distance, so it always covers the same stretch of
  // table beyond the board and the far end of it dissolves into the page.
  scene.fog = new THREE.Fog(BG, 23, 39);

  const controls = new OrbitControls(camera, canvas);
  controls.target.set(0, 0, 0);
  // No damping. OrbitControls' "damping" on a pan is not inertia, it is a lag
  // towards the accumulated offset: with the 0.08 it used to have, the view kept
  // coasting for 37 frames (620 ms) after the pointer stopped, and trailed the
  // hand by the same amount all the way through a drag. A board you push around
  // should be attached to the pointer; the framing is eased separately, by us
  // (see distNow below), which is where smoothing actually helps.
  controls.enableDamping = false;
  controls.enableRotate = false;   // the angle is fixed: no orbiting, ever
  controls.enablePan = true;       // dragging moves the board, it does not orbit
  controls.panSpeed = 0.9;
  // A drag has to stay on the table. In screen space the camera's up vector has
  // a vertical component, so dragging up or down used to change the camera's
  // height -- far enough and it went under the floor. Panning orthogonal to
  // world up slides the board across the ground and leaves the height alone.
  controls.screenSpacePanning = false;
  // The wheel dollies along the fixed view direction, the same line the framing
  // uses: the height changes and the camera moves north or south with it.
  // `camera.zoom` would change the lens instead of the position.
  controls.enableZoom = false;
  controls.mouseButtons = {
    LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.DOLLY, RIGHT: THREE.MOUSE.PAN,
  };
  controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.PAN };
  // Close enough to see one cell, and never further out than the framing the hive
  // asks for plus a quarter: past that the board is a stamp in the middle of an
  // empty table, and there is nothing on the table worth backing off to see.
  // `distCap` follows the hive's box -- reframe recomputes it on every change.
  const ZOOM_NEAR = 6;
  const ZOOM_SLACK = 1.25;
  let distCap = 20;
  canvas.addEventListener('wheel', (ev) => {
    ev.preventDefault();
    finishFrameMove();
    distNow = Math.min(distCap, Math.max(ZOOM_NEAR, distNow * Math.exp(ev.deltaY * 0.00075)));
    distWant = distNow;
    applyFrame();
    wake();
  }, { passive: false });
  // A drag takes over from a framing animation still in flight.
  canvas.addEventListener('pointerdown', finishFrameMove);
  // Pinch is the wheel's touch equivalent, one for one with the fingers: the
  // span between the two touches drives the distance. OrbitControls still pans
  // with their midpoint, so a pinch can slide the board while it zooms.
  const pinch = new Map();
  let pinchSpan = 0;
  const spanNow = () => {
    const [a, b] = [...pinch.values()];
    return a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0;
  };
  canvas.addEventListener('pointerdown', (ev) => {
    if (ev.pointerType !== 'touch') return;
    pinch.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    pinchSpan = pinch.size === 2 ? spanNow() : 0;
  });
  canvas.addEventListener('pointermove', (ev) => {
    if (!pinch.has(ev.pointerId)) return;
    pinch.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pinch.size !== 2) return;
    const next = spanNow();
    if (pinchSpan > 0 && next > 0) {
      finishFrameMove();
      distNow = Math.min(distCap, Math.max(ZOOM_NEAR, distNow * (pinchSpan / next)));
      distWant = distNow;
      applyFrame();
      wake();
    }
    pinchSpan = next;
  });
  const endPinch = (ev) => { pinch.delete(ev.pointerId); pinchSpan = 0; };
  canvas.addEventListener('pointerup', endPinch);
  canvas.addEventListener('pointercancel', endPinch);
  // The loop parks itself when nothing moves: a touch that only pans still has
  // to keep the frames coming.
  canvas.addEventListener('touchmove', () => wake(), { passive: true });

  // ---------- lights ----------
  scene.add(new THREE.HemisphereLight(0xbcd2ff, 0x14171c, 0.85));
  const key = new THREE.DirectionalLight(0xfff1d6, 2.4);
  // The sun has a fixed direction -- one light on one table -- but where it stands
  // is re-framed on the hive whenever the hive's box changes (see fitShadow). The
  // old box was 32 units wide whatever was on it, which spread the map over ground
  // nobody looks at: 0.031 units a texel, 62 texels across a tile, and a shadow
  // that stair-stepped. Fitted to the board the same map is about three and a half
  // times finer, and it costs nothing per frame -- the depth map is only drawn when
  // the board changes.
  const SUN = new THREE.Vector3(6, 15, 5).normalize();
  key.position.copy(SUN).multiplyScalar(24);
  key.castShadow = true;
  key.shadow.mapSize.set(2048, 2048);
  // Tight on both sides: the map's depth range is spent where the pieces are,
  // which is what keeps the bias small enough to leave the shadow attached.
  key.shadow.camera.near = 14;
  key.shadow.camera.far = 36;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.02;
  scene.add(key);
  scene.add(key.target);
  const rim = new THREE.DirectionalLight(0x6f8dff, 0.7);
  rim.position.set(-8, 5, -9);
  scene.add(rim);

  // ---------- table ----------
  // Big enough that its edge is never in view: the camera backs off as the hive
  // grows, and a disc the size of the playable grid would put its rim on screen
  // the first time a phone framed a wide hive (the dark curve across the top).
  // The light pool under the board is painted into the texture, and the fog
  // takes over from there, so what the plane does past ~45 units is irrelevant.
  const TABLE = 200;
  const tableTex = (() => {
    const size = 1024;
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d');

    // The stops are in half-widths of the table, so the pool is sized in world
    // units: bright to ~20 of them, back to the page colour by ~40.
    const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0, '#6b3111');
    grad.addColorStop(0.2, '#4f2209');
    grad.addColorStop(0.4, '#241004');
    grad.addColorStop(1, '#241004');
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);

    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    return tex;
  })();
  const table = new THREE.Mesh(
    new THREE.PlaneGeometry(TABLE, TABLE),
    new THREE.MeshStandardMaterial({
      map: tableTex, roughness: 0.85, metalness: 0.1,
      // The grid, the glows and the rings are all drawn just above this surface.
      // Pushing the table back in the depth buffer stops them fighting it for the
      // same pixel at grazing angles, which read as flickering yellow borders.
      polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1,
    }),
  );
  table.rotation.x = -Math.PI / 2;
  table.receiveShadow = true;
  scene.add(table);

  // ---------- cell grid ----------
  // Built from the same axial maths as the pieces: every hexagon drawn here is
  // exactly one cell, at piece scale and in the same orientation. The grid is
  // decoration, not the rule book: legal cells are shown by the glow. It is
  // drawn well past the playable area so that a framed-out phone, which sees a
  // lot of table either side of a wide hive, never runs out of hexagons.
  const gridRadius = 26;
  // Width of a cell line, in world units. WebGL ignores `linewidth`, so a
  // LineSegments grid is one pixel wide at every zoom; drawing the lines as
  // ribbons instead buys them a real width -- about two pixels at the default
  // framing -- and they thicken when the camera comes in, like paint on a table.
  const GRID_W = 0.035;
  {
    const positions = [];
    // Three edges of six per cell: the cell across an edge sees it as the opposite
    // one, so drawing 0, 2 and 4 covers every interior edge exactly once -- which
    // also matters because the material blends: a doubled quad would darken.
    for (let q = -gridRadius; q <= gridRadius; q++) {
      const rMin = Math.max(-gridRadius, -q - gridRadius);
      const rMax = Math.min(gridRadius, -q + gridRadius);
      for (let r = rMin; r <= rMax; r++) {
        const { x, z } = toWorld(q, r, R);
        for (const i of [0, 2, 4]) {
          const a1 = (Math.PI / 3) * i;
          const a2 = (Math.PI / 3) * (i + 1);
          const x1 = x + Math.sin(a1) * R;
          const z1 = z + Math.cos(a1) * R;
          const x2 = x + Math.sin(a2) * R;
          const z2 = z + Math.cos(a2) * R;
          // Unit along the edge, half the width across it.
          const dx = (x2 - x1) / R;
          const dz = (z2 - z1) / R;
          const nx = (-dz * GRID_W) / 2;
          const nz = (dx * GRID_W) / 2;
          positions.push(
            x1 + nx, 0, z1 + nz, x2 + nx, 0, z2 + nz, x1 - nx, 0, z1 - nz,
            x2 + nx, 0, z2 + nz, x2 - nx, 0, z2 - nz, x1 - nx, 0, z1 - nz,
          );
        }
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    const grid = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
      // depthWrite off: the lines are decoration on the table, not geometry that
      // anything else should be tested against.
      color: 0xffcf3d, transparent: true, opacity: 0.3, toneMapped: false,
      depthWrite: false,
    }));
    grid.position.y = 0.012;
    grid.renderOrder = 1;
    scene.add(grid);
  }

  // ---------- shared tile geometry and materials ----------
  const tileGeo = tileGeometry(R * SHRINK, T, RIM_OUT, RIM_DOWN, RIM_BOT);
  const sideMats = {};
  for (const [c, theme] of Object.entries(THEME)) {
    sideMats[c] = new THREE.MeshStandardMaterial({
      color: theme.side, roughness: 0.62, metalness: 0.04,
    });
  }
  const bodyMats = {};
  for (const [c, theme] of Object.entries(THEME)) {
    bodyMats[c] = new THREE.MeshStandardMaterial({
      color: theme.body, roughness: 0.55, metalness: 0.02,
    });
  }
  const glyphMats = new Map();
  const glyphMat = (bug, color) => {
    const k = bug + color;
    if (!glyphMats.has(k)) {
      glyphMats.set(k, new THREE.MeshBasicMaterial({
        map: glyphTexture(bug, color),
        transparent: true,
        depthWrite: false,
        toneMapped: false,
      }));
    }
    return glyphMats.get(k);
  };
  // The glyph rides on its own plane just above the rounded cap: predictable
  // orientation and size, unlike a cap triangulated from a fan.
  const glyphGeo = new THREE.PlaneGeometry(R * 1.6, R * 1.6);
  glyphGeo.rotateX(-Math.PI / 2);

  function hexGeo(r) {
    const shape = new THREE.Shape();
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI / 3) * i;
      const x = Math.sin(a) * r;
      const y = Math.cos(a) * r;
      if (i === 0) shape.moveTo(x, y); else shape.lineTo(x, y);
    }
    shape.closePath();
    const g = new THREE.ShapeGeometry(shape);
    g.rotateX(-Math.PI / 2);
    return g;
  }

  // A hexagonal ring: marks a destination without hiding the table.
  function hexRingGeo(outer, inner) {
    const shape = new THREE.Shape();
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI / 3) * i;
      const x = Math.sin(a) * outer;
      const y = Math.cos(a) * outer;
      if (i === 0) shape.moveTo(x, y); else shape.lineTo(x, y);
    }
    shape.closePath();
    const hole = new THREE.Path();
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI / 3) * i;
      const x = Math.sin(a) * inner;
      const y = Math.cos(a) * inner;
      if (i === 0) hole.moveTo(x, y); else hole.lineTo(x, y);
    }
    hole.closePath();
    shape.holes.push(hole);
    const g = new THREE.ShapeGeometry(shape);
    g.rotateX(-Math.PI / 2);
    return g;
  }

  const tiles = new Map(); // pieceId -> mesh

  // A little circular badge a tile can wear: it can be carried (the Pillbug), it
  // was the piece played last turn so it cannot be thrown yet (a shield), or a
  // Pillbug threw it and it is stunned for a turn (a swirl). One sprite slot per
  // tile rather than three, because the states cannot overlap: a thrown piece is
  // the piece that was played last. Cream disc, ink mark, coloured rim -- the
  // same recipe for all three, so they read as one family at phone size.
  const INK = THEME.w.ink;
  function badgeMaterial(rim, drawMark) {
    const s = 128;
    const c = document.createElement('canvas');
    c.width = c.height = s;
    const g2 = c.getContext('2d');
    g2.beginPath();
    g2.arc(s / 2, s / 2, s / 2 - 7, 0, Math.PI * 2);
    g2.fillStyle = `#${THEME.w.body.toString(16).padStart(6, '0')}`;
    g2.fill();
    g2.lineWidth = 8;
    g2.strokeStyle = rim;
    g2.stroke();
    drawMark(g2, s);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    return new THREE.SpriteMaterial({
      map: tex, transparent: true, depthWrite: false, toneMapped: false,
    });
  }

  const badgeMats = {
    carry: badgeMaterial('#45d6ff', (g2, s) => {
      g2.drawImage(glyphTexture('P', 'w').image, s * 0.1, s * 0.1, s * 0.8, s * 0.8);
    }),
    // A shield, not a cross: the tile is not in trouble, the rules are just
    // holding it still -- it was played too recently to be picked up again.
    shield: badgeMaterial('#ffc14d', (g2, s) => {
      const u = s / 128;
      g2.beginPath();
      g2.moveTo(32 * u, 33 * u);
      g2.lineTo(96 * u, 33 * u);
      g2.lineTo(96 * u, 58 * u);
      g2.quadraticCurveTo(96 * u, 90 * u, 64 * u, 113 * u);
      g2.quadraticCurveTo(32 * u, 90 * u, 32 * u, 58 * u);
      g2.closePath();
      g2.fillStyle = INK;
      g2.fill();
    }),
    // The dizzy swirl: the piece a Pillbug threw may not act at all this turn.
    stun: badgeMaterial('#b58cff', (g2, s) => {
      const u = s / 128;
      g2.beginPath();
      for (let i = 0; i <= 64; i++) {
        const a = i * 0.17;
        const r = (46 - i * 0.62) * u;
        const x = 64 * u + Math.cos(a) * r;
        const y = 64 * u + Math.sin(a) * r;
        if (i === 0) g2.moveTo(x, y); else g2.lineTo(x, y);
      }
      g2.lineWidth = 10 * u;
      g2.lineCap = 'round';
      g2.strokeStyle = INK;
      g2.stroke();
    }),
  };

  function makeTile(piece) {
    // Cloned per tile: opening a tower fades the tiles above its bottom one, and
    // the shared materials would fade every tile of that colour with them.
    const side = sideMats[piece.color].clone();
    const body = bodyMats[piece.color].clone();
    side.transparent = true;
    body.transparent = true;
    const mats = [side, body, side];
    const mesh = new THREE.Mesh(tileGeo, mats);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    const gmat = glyphMat(piece.bug, piece.color).clone();
    const glyph = new THREE.Mesh(glyphGeo, gmat);
    glyph.position.y = T / 2 + 0.004;
    glyph.raycast = () => {};
    mesh.add(glyph);
    // Sits on the tile's far corner, which reads as top-right from the camera,
    // and high enough that the disc clears the top face: at the tile's own height
    // the sprite was cut by the neighbour's model, which reads as a broken icon.
    // Measured from the cap, not in tile heights: the piece got taller, and the
    // badge only has to clear the rim.
    const badge = new THREE.Sprite(badgeMats.carry);
    badge.scale.set(0.52, 0.52, 1);
    badge.position.set(R * 0.62, T / 2 + 0.28, -R * 0.62);
    badge.visible = false;
    mesh.add(badge);
    mesh.userData = {
      pieceId: piece.id, bug: piece.bug, color: piece.color,
      cell: null, badge,
      target: new THREE.Vector3(), scale: 1,
    };
    return mesh;
  }

  // ---------- highlights ----------
  const markerGeo = hexRingGeo(R * 0.86, R * 0.6);

  const MARKER_COLORS = { place: 0x5ee6a0, move: 0xffc14d, climb: 0xb58cff, carry: 0x45d6ff };
  const markers = [];
  function markerAt(i) {
    if (!markers[i]) {
      const m = new THREE.Mesh(markerGeo, new THREE.MeshBasicMaterial({
        color: 0xffffff, transparent: true, opacity: 0.3,
        depthWrite: false, toneMapped: false,
      }));
      scene.add(m);
      markers[i] = m;
    }
    return markers[i];
  }

  // ---------- placement glow ----------
  // Where you may open a new tile, before anything is selected: a soft breathing
  // pool of light rather than a hard ring, so it does not compete with the
  // destination markers.
  const glowTex = (() => {
    const s = 256;
    const c = document.createElement('canvas');
    c.width = c.height = s;
    const g2 = c.getContext('2d');
    const rad = g2.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    // A blurred white disc: full in the middle, gone at the rim.
    rad.addColorStop(0, 'rgba(255,255,255,0.9)');
    rad.addColorStop(0.34, 'rgba(255,255,255,0.5)');
    rad.addColorStop(0.68, 'rgba(255,255,255,0.14)');
    rad.addColorStop(1, 'rgba(255,255,255,0)');
    g2.fillStyle = rad;
    g2.fillRect(0, 0, s, s);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  })();

  // A plane, not a hexagon: its UVs are 0..1, so the gradient lands exactly on
  // the cell centre, and the additive blend does the rest.
  const glowGeo = new THREE.PlaneGeometry(R * 2.4, R * 2.4);
  glowGeo.rotateX(-Math.PI / 2);
  const glowMats = new THREE.MeshBasicMaterial({
    color: 0xffffff,
    map: glowTex,
    transparent: true,
    opacity: 0.3,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  });
  const glows = [];
  let glowLive = 0;

  function showGlow(cells) {
    wake();
    glows.forEach((m) => { m.visible = false; });
    cells.forEach((cell, i) => {
      if (!glows[i]) {
        const m = new THREE.Mesh(glowGeo, glowMats);
        m.position.y = 0.004;
        m.raycast = () => {};
        scene.add(m);
        glows[i] = m;
      }
      const [q, r] = parseKey(cell);
      const { x, z } = toWorld(q, r, R);
      glows[i].position.set(x, 0.004, z);
      glows[i].visible = true;
    });
    glowLive = cells.length;
  }

  // ---------- capture flash ----------
  // A second and a half of light over the tile that lost the game. The result card
  // waits two seconds before it appears (see BANNER_DELAY in main.js), and this is
  // what fills most of that wait: the eye goes to the Queen that just got
  // surrounded instead of to a dialog that covers her. The colour is the caller's,
  // because only the caller knows whose Queen it was -- red when it is yours, gold
  // when it is theirs (see flashLosingQueen in main.js).
  //
  // The gradient is a halo, not a disc: nearly nothing over her own glyph, then a
  // wide band of light, then out. Additive red over a cream tile can only wash it
  // white, so the part that has to carry the signal is the ring falling on the
  // table and on her neighbours -- and leaving her centre alone is also what keeps
  // the Bee readable while she is the thing being pointed at.
  const flashTex = (() => {
    const s = 256;
    const c = document.createElement('canvas');
    c.width = c.height = s;
    const g2 = c.getContext('2d');
    const rad = g2.createRadialGradient(s / 2, s / 2, 0, s / 2, s / 2, s / 2);
    rad.addColorStop(0, 'rgba(255,255,255,0.10)');
    rad.addColorStop(0.22, 'rgba(255,255,255,0.34)');
    rad.addColorStop(0.40, 'rgba(255,255,255,0.78)');
    rad.addColorStop(0.56, 'rgba(255,255,255,0.62)');
    rad.addColorStop(0.78, 'rgba(255,255,255,0.16)');
    rad.addColorStop(1, 'rgba(255,255,255,0)');
    g2.fillStyle = rad;
    g2.fillRect(0, 0, s, s);
    const tex = new THREE.CanvasTexture(c);
    tex.colorSpace = THREE.SRGBColorSpace;
    return tex;
  })();

  const flashGeo = new THREE.PlaneGeometry(R * 6, R * 6);
  flashGeo.rotateX(-Math.PI / 2);
  const flashMat = new THREE.MeshBasicMaterial({
    color: 0xff2f2f,
    map: flashTex,
    transparent: true,
    opacity: 0,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    toneMapped: false,
  });
  const flashMesh = new THREE.Mesh(flashGeo, flashMat);
  flashMesh.name = 'flash';
  flashMesh.visible = false;
  flashMesh.raycast = () => {};
  scene.add(flashMesh);
  const FLASH_MS = 1500;
  let flashEnd = 0;

  // `tiles` is the height of the stack, so the light lands on top of whatever is
  // on top -- a Queen with a Beetle sitting on her still glows.
  function flash(cell, tiles = 1, colour = 0xff2f2f, ms = FLASH_MS) {
    wake();
    const [q, r] = parseKey(cell);
    const { x, z } = toWorld(q, r, R);
    flashMesh.position.set(x, tiles * T + 0.03, z);
    flashMat.color.setHex(colour);
    flashMesh.visible = true;
    flashMesh.scale.setScalar(0.6);
    flashMat.opacity = 0;
    flashEnd = performance.now() + ms;
    flashMesh.userData.len = ms;
  }

  const selGeo = new THREE.BufferGeometry();  {
    const pts = [];
    for (let i = 0; i < 6; i++) {
      const a = (Math.PI / 3) * i;
      pts.push(Math.sin(a) * R * 1.08, 0, Math.cos(a) * R * 1.08);
    }
    pts.push(pts[0], pts[1], pts[2]);
    selGeo.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  }
  const selectionRing = new THREE.Line(
    selGeo,
    new THREE.LineBasicMaterial({
      color: 0xffd166, transparent: true, opacity: 0.95, toneMapped: false,
    }),
  );
  selectionRing.visible = false;
  scene.add(selectionRing);

  const hoverRing = new THREE.Mesh(
    hexGeo(R * 1.04),
    new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, opacity: 0.1,
      depthWrite: false, toneMapped: false,
    }),
  );
  hoverRing.visible = false;
  scene.add(hoverRing);

  const raycaster = new THREE.Raycaster();
  const pointer = new THREE.Vector2();

  // Bring the meshes in line with the game state: create, move, remove.
  let lastGame = null;

  function sync(game) {
    wake();
    // Tiles appear, move and go: the depth map has to be redrawn once, on the
    // frame this lands on, rather than on every frame that follows.
    renderer.shadowMap.needsUpdate = true;
    lastGame = game;
    const seen = new Set();
    for (const [cell, stack] of game.cells) {
      const [q, r] = parseKey(cell);
      const { x, z } = toWorld(q, r, R);
      stack.forEach((p, h) => {
        seen.add(p.id);
        let mesh = tiles.get(p.id);
        const fresh = !mesh;
        if (fresh) {
          mesh = makeTile(p);
          mesh.position.set(x, T / 2 + h * T, z);
          mesh.scale.setScalar(0.01);
          scene.add(mesh);
          tiles.set(p.id, mesh);
        }
        const ty = T / 2 + h * T;
        // A tile that changes cell flies: up, across, down.
        if (!fresh && mesh.userData.cell !== cell) {
          mesh.userData.anim = {
            from: mesh.position.clone(),
            to: new THREE.Vector3(x, ty, z),
            t0: performance.now(),
            dur: 460,
          };
        }
        mesh.userData.cell = cell;
        mesh.userData.target.set(x, ty, z);
        mesh.userData.scale = 1;
        applyMark(mesh);
      });
    }
    for (const [id, mesh] of [...tiles]) {
      if (seen.has(id)) continue;
      scene.remove(mesh);
      tiles.delete(id);
    }
    // Frame the hive: the camera keeps every piece, plus half a tile of table
    // round it, in sight. The box is compared, not the number of tiles, because a
    // move -- a beetle climbing, a pillbug carrying -- changes the board without
    // changing how many pieces are on it. The first sync is instant, so the very
    // first frame (and every screenshot) is already framed; after that the
    // distance is eased, which is what reads as the view settling.
    const box = hiveBox();
    if (!sameBox(box, lastBox)) {
      lastBox = box;
      reframe(!framed, false, box);
      // The depth map is redrawn on this same frame (see the top of sync), so the
      // sun's box is re-fitted here, where the board changed and nothing else did.
      fitShadow(box);
      framed = true;
    }
  }

  // Which badge each piece wears this turn, as three sets of piece ids. They are
  // disjoint by construction: a thrown piece is the piece that was played last,
  // so it can be stunned but never also throwable.
  let marks = { carry: new Set(), shield: new Set(), stun: new Set() };

  function markOf(pieceId) {
    if (marks.carry.has(pieceId)) return 'carry';
    if (marks.stun.has(pieceId)) return 'stun';
    return marks.shield.has(pieceId) ? 'shield' : null;
  }

  function applyMark(mesh) {
    const kind = markOf(mesh.userData.pieceId);
    mesh.userData.badge.visible = kind !== null;
    if (kind) mesh.userData.badge.material = badgeMats[kind];
  }

  // carry: a Pillbug of the side to move can throw this tile.
  // shield: it cannot, and the only reason why is that it was the tile played
  //         last turn -- the one refusal the board does not show.
  // stun: a Pillbug threw it last turn, so it may not act at all.
  function showMarks(next) {
    wake();
    marks = next;
    for (const [, mesh] of tiles) applyMark(mesh);
  }

  // list: [{ cell, height, kind }]
  function showTargets(list) {
    wake();
    for (const m of markers) m.visible = false;
    list.forEach((t, i) => {
      const m = markerAt(i);
      const [q, r] = parseKey(t.cell);
      const { x, z } = toWorld(q, r, R);
      m.position.set(x, 0.006 + (t.height || 0) * T, z);
      m.material.color.setHex(MARKER_COLORS[t.kind] || MARKER_COLORS.move);
      m.material.opacity = 0.62;
      m.material.needsUpdate = true;
      m.visible = true;
    });
  }

  function setSelected(cell, height = 0) {
    wake();
    if (!cell) { selectionRing.visible = false; return; }
    const [q, r] = parseKey(cell);
    const { x, z } = toWorld(q, r, R);
    selectionRing.position.set(x, 0.01 + (height + 1) * T, z);
    selectionRing.visible = true;
  }

  function setHover(cell, height = 0) {
    wake();
    if (!cell) { hoverRing.visible = false; return; }
    const [q, r] = parseKey(cell);
    const { x, z } = toWorld(q, r, R);
    hoverRing.position.set(x, 0.004 + height * T, z);
    hoverRing.visible = true;
  }

  // Screen position of a cell's centre, in CSS pixels relative to the canvas,
  // so DOM overlays (the placement wheel) can sit on the board.
  const projV = new THREE.Vector3();
  function project(cell, height = 0) {
    const [q, r] = parseKey(cell);
    const { x, z } = toWorld(q, r, R);
    // `project()` reads `matrixWorldInverse`, which the renderer only refreshes
    // when it draws: before the first frame this would project with the camera
    // still at its construction position, and the answer would be nonsense.
    camera.updateMatrixWorld();
    projV.set(x, height * T, z).project(camera);
    const rect = canvas.getBoundingClientRect();
    return {
      x: (projV.x * 0.5 + 0.5) * rect.width,
      y: (-projV.y * 0.5 + 0.5) * rect.height,
    };
  }

  function pick(ev) {
    const rect = canvas.getBoundingClientRect();
    pointer.x = ((ev.clientX - rect.left) / rect.width) * 2 - 1;
    pointer.y = -((ev.clientY - rect.top) / rect.height) * 2 + 1;
    raycaster.setFromCamera(pointer, camera);
    const hits = raycaster.intersectObjects([...tiles.values()], false);
    if (hits.length) {
      const o = hits[0].object;
      return { cell: o.userData.cell, pieceId: o.userData.pieceId };
    }
    const hit = raycaster.intersectObject(table, false);
    if (hit.length) {
      const [q, r] = fromWorld(hit[0].point.x, hit[0].point.z, R);
      // The table is far bigger than the board, so a click on bare table has to
      // stay a miss: only the cells the grid draws can be aimed at.
      if (Math.max(Math.abs(q), Math.abs(r), Math.abs(q + r)) > gridRadius) return null;
      return { cell: `${q},${r}`, pieceId: null };
    }
    return null;
  }

  // ---------- framing ----------
  // How much of the window the HUD, the reserve bar and the like cover, in CSS
  // pixels. The board is framed inside what they leave free.
  const inset = { left: 0, right: 0, top: 0, bottom: 0 };

  // How far back the camera sits, in world units. `Want` is what the hive asks
  // for; `Now` is where the camera is. A new box moves the distance and the aim
  // together in one short animation (see reframe), never as a jump.
  let distWant = 20;
  let distNow = 20;
  // The framing animation: its two ends, and when it started. Null when the
  // camera is settled. Height and centring share it, so they read as one move.
  const FRAME_MS = 300;
  let tween = null;
  // The middle of the box the hive asks for, which is what a drag is kept near.
  const aimCentre = new THREE.Vector3();
  // Tiles of clear table all round the hive: one tile, enough that a piece on
  // the edge of the box is not touching the edge of the frame. It was two cells
  // of board once, which is nothing like the same thing -- a step of one cell is
  // sqrt(3) across the board but only 1.5 fore and aft, so padding in cells left
  // twice as much room at the sides as at the top and bottom, and the view backed
  // off to fill a box far wider than the hive.
  const PAD_TILES = 0.75;
  const TILE_W = Math.sqrt(3) * R; // a tile across the flats, left to right
  const TILE_Z = 2 * R;            // a tile point to point, fore and aft
  // How far a drag may take the board away from the middle of it.
  const PAN_RADIUS = 10;
  // The box the camera was last framed on, and whether it has been framed at all
  // yet: the first sync places the camera instead of easing it.
  let lastBox = null;
  let framed = false;

  // The box the played pieces sit in, in world units, with one tile radius round
  // each so a piece on the edge is whole. No padding here -- `reframe` adds it.
  // An empty board is the origin, so the opening view is the middle of the table.
  function hiveBox() {
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity, top = 0;
    if (lastGame) {
      for (const [cell, stack] of lastGame.cells) {
        const [q, r] = parseKey(cell);
        const p = toWorld(q, r, R);
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.z < minZ) minZ = p.z;
        if (p.z > maxZ) maxZ = p.z;
        const h = stack.length * T;
        if (h > top) top = h;
      }
    }
    if (minX === Infinity) { minX = maxX = minZ = maxZ = 0; }
    return {
      minX: minX - R, maxX: maxX + R,
      minZ: minZ - R, maxZ: maxZ + R, top,
    };
  }

  // Re-aim the sun's shadow camera at the hive and size its box to it. Both ends
  // move by the same offset, so the direction -- the lighting -- is untouched; what
  // changes is which patch of table the texels cover. `SHADOW_PAD` is a tile of
  // table round the hive plus the run a piece's shadow takes at the sun's angle, so
  // a tile on the edge of the board still has all of its shadow.
  const SHADOW_PAD = 2.4;
  function fitShadow(box) {
    const cx = (box.minX + box.maxX) / 2;
    const cz = (box.minZ + box.maxZ) / 2;
    const half = Math.max(box.maxX - box.minX, box.maxZ - box.minZ) / 2 + SHADOW_PAD;
    key.target.position.set(cx, 0, cz);
    key.target.updateMatrixWorld();
    key.position.set(cx, 0, cz).addScaledVector(SUN, 24);
    const cam = key.shadow.camera;
    // The map is square, so one number for both axes.
    cam.left = -half;
    cam.right = half;
    cam.top = half;
    cam.bottom = -half;
    cam.updateProjectionMatrix();
  }

  // Whether two boxes are the same to within a rounding error: a move that leaves
  // the hive's extent alone (a beetle stepping into a cell that was already on the
  // edge) must not make the camera move.
  function sameBox(a, b) {
    if (!b) return false;
    return Math.abs(a.minX - b.minX) < 1e-6 && Math.abs(a.maxX - b.maxX) < 1e-6
      && Math.abs(a.minZ - b.minZ) < 1e-6 && Math.abs(a.maxZ - b.maxZ) < 1e-6
      && Math.abs(a.top - b.top) < 1e-6;
  }

  // Ask for a framing that holds the hive, and aim it at the middle of the box.
  // `instant` skips the animation: the first frame, a resize, Reset view.
  // `keepAim` leaves the target alone, for a resize that must not undo a drag.
  // `box` lets a caller that has already measured one pass it in.
  //
  // The distance only grows for a bigger hive: a piece that does not push the hive
  // past what the camera already covers leaves it alone, and a drag or a wheel zoom
  // can still take the camera closer. It never goes past `distCap`, a quarter beyond
  // what the box needs, so a hive that shrinks (an undo, a new game) pulls the view
  // back in with it instead of leaving the board a stamp on the table.
  function reframe(instant = false, keepAim = false, box = hiveBox()) {
    const padX = PAD_TILES * TILE_W;
    const padZ = PAD_TILES * TILE_Z;
    const minX = box.minX - padX;
    const maxX = box.maxX + padX;
    const minZ = box.minZ - padZ;
    const maxZ = box.maxZ + padZ;
    const top = box.top + T;
    const aim = new THREE.Vector3((minX + maxX) / 2, top / 2, (minZ + maxZ) / 2);
    // How far back the camera has to be for the whole box to fit the area the
    // HUD leaves free. A point of the box, seen from a camera `d` along VIEW,
    // lands at |across| / (d - along) of the half-frame, and the half-frame the
    // free area allows is (freeW/w, freeH/h) of the canvas one. So each corner
    // asks for d >= along + |across| / allowed, and the largest of those is the
    // exact distance: no search, no frame-by-frame convergence.
    const w = canvas.clientWidth || window.innerWidth;
    const h = canvas.clientHeight || window.innerHeight;
    const freeW = Math.max(120, w - inset.left - inset.right);
    const freeH = Math.max(120, h - inset.top - inset.bottom);
    const tanV = frameTan(w, h);
    const allowX = tanV * (freeW / h);
    const allowY = tanV * (freeH / h);
    let need = 4;
    for (const x of [minX, maxX]) {
      for (const y of [0, top]) {
        for (const z of [minZ, maxZ]) {
          // Screen axes of a camera that looks north, tilted ELEV from vertical:
          // world x across, (0, sin ELEV, -cos ELEV) up, VIEW towards the camera.
          const across = x - aim.x;
          const up = (y - aim.y) * SIN - (z - aim.z) * COS;
          const along = (y - aim.y) * COS + (z - aim.z) * SIN;
          need = Math.max(need,
            along + Math.abs(across) / allowX,
            along + Math.abs(up) / allowY);
        }
      }
    }
    // The player may pull back a quarter further than the hive needs and no more:
    // this is the ceiling the wheel and the pinch clamp to. It follows the box, so
    // it is only ever as far out as the board in front of you justifies.
    distCap = need * ZOOM_SLACK;
    distWant = instant ? need : Math.min(Math.max(distWant, need), distCap);
    aimCentre.copy(aim);
    if (instant) {
      tween = null;
      distNow = distWant;
      if (!keepAim) controls.target.copy(aimCentre);
      applyFrame();
      return;
    }
    // One camera move for the height and the centring, FRAME_MS long.
    tween = {
      t0: performance.now(),
      d0: distNow,
      d1: distWant,
      a0: controls.target.clone(),
      a1: aimCentre.clone(),
    };
    wake();
  }

  // Land a framing animation at once. A drag or a wheel zoom takes over from
  // where the camera was heading, instead of fighting it for the next frames.
  function finishFrameMove() {
    if (!tween) return;
    distNow = tween.d1;
    controls.target.copy(tween.a1);
    tween = null;
  }

  // Put the camera where the framing asks: `distNow` along the fixed direction
  // from the target, the frustum slid so the target lands in the middle of the
  // free area instead of the middle of the window.
  function applyFrame() {
    const w = canvas.clientWidth || window.innerWidth;
    const h = canvas.clientHeight || window.innerHeight;
    camera.aspect = w / h;
    camera.fov = (2 * Math.atan(frameTan(w, h)) * 180) / Math.PI;
    // Slide the frustum so the box sits in the middle of the free area: half the
    // difference between opposite insets.
    const dx = (inset.right - inset.left) / 2;
    const dy = (inset.bottom - inset.top) / 2;
    if (Math.abs(dx) + Math.abs(dy) > 0.5) camera.setViewOffset(w, h, dx, dy, w, h);
    else camera.clearViewOffset();
    // The angle, re-applied from the constants every time: `distNow` along the
    // fixed direction, looking at the target. Nothing else in the file writes
    // `camera.position`, so the view cannot tilt; backing off moves it south and
    // up along that direction, never sideways or around.
    camera.position.copy(controls.target).addScaledVector(VIEW, distNow);
    camera.lookAt(controls.target);
    // Depth range rides on the distance, so the ratio stays small and the
    // coplanar table, grid and tiles keep their precision at every framing.
    camera.near = Math.max(0.5, distNow - 26);
    camera.far = distNow + 60;
    camera.updateProjectionMatrix();
    // The fog band rides on it too, or backing off would dim the hive.
    const near = distNow * 1.15;
    if (Math.abs(scene.fog.near - near) > 0.5) {
      scene.fog.near = near;
      scene.fog.far = distNow * 1.95;
    }
  }

  function resize() {
    const w = canvas.clientWidth || window.innerWidth;
    const h = canvas.clientHeight || window.innerHeight;
    // Past about four megapixels the extra pixels cost real frame time and buy
    // almost nothing on a 3D scene, and a 4K panel at 200% scaling asks for eight.
    // Keep the ratio the window deserves, then take it down if the buffer would be
    // bigger than that.
    const ratio = Math.min(dpr, pixelCap, Math.sqrt(MAX_PIXELS / Math.max(1, w * h)));
    if (Math.abs(renderer.getPixelRatio() - ratio) > 0.01) renderer.setPixelRatio(ratio);
    renderer.setSize(w, h, false);
    // A new window means a new free area, so the same box needs a new distance.
    // The distance is recomputed rather than scaled: it is exact, and cheap. The
    // aim is left where it is, because a resize is often just the browser chrome
    // coming and going and it must not undo a drag.
    if (lastGame) reframe(true, true);
    else applyFrame();
  }

  function setViewInsets(next) {
    const same = ['left', 'right', 'top', 'bottom']
      .every((k) => (next[k] || 0) === inset[k]);
    if (same) return;
    for (const k of ['left', 'right', 'top', 'bottom']) inset[k] = next[k] || 0;
    // The free area just changed, so the same box now needs a different scale.
    resize();
    wake();
  }

  let frames = 0;
  let frameLimit = 0;

  // Smoothstep, so the lift-off and the landing are not abrupt.
  const ease = (x) => x * x * (3 - 2 * x);

  function frame() {
    const now = performance.now();
    let busy = false;
    // Any tile that moves or scales invalidates the depth map; nothing else does
    // (the lights are fixed, and a fade only changes opacity).
    let moved = false;
    for (const mesh of tiles.values()) {
      const a = mesh.userData.anim;
      if (a) {
        busy = true;
        moved = true;
        // Up three tile heights, across at that height, then down onto the cell.
        // Four was the number when a tile was 0.4 thick; the pieces are twice that
        // now, so four heights put the flying tile clean out of frame.
        const u = Math.min(1, (now - a.t0) / a.dur);
        const peak = Math.max(a.from.y, a.to.y) + 3 * T;
        if (u < 0.28) {
          const k = ease(u / 0.28);
          mesh.position.set(a.from.x, a.from.y + (peak - a.from.y) * k, a.from.z);
        } else if (u < 0.72) {
          const k = ease((u - 0.28) / 0.44);
          mesh.position.set(
            a.from.x + (a.to.x - a.from.x) * k,
            peak,
            a.from.z + (a.to.z - a.from.z) * k,
          );
        } else {
          const k = ease((u - 0.72) / 0.28);
          mesh.position.set(a.to.x, peak + (a.to.y - peak) * k, a.to.z);
        }
        if (u >= 1) {
          mesh.position.copy(a.to);
          mesh.userData.anim = null;
        }
      } else {
        // Settled tiles are snapped and skipped: a lerp that never quite arrives
        // would rewrite every tile's matrix on every frame, forever.
        const t = mesh.userData.target;
        const pos = mesh.position;
        if (pos.distanceToSquared(t) > 1e-8) {
          pos.lerp(t, 0.22);
          if (pos.distanceToSquared(t) < 1e-8) pos.copy(t);
          busy = true;
          moved = true;
        }
      }
      const s = mesh.userData.scale;
      const curScale = mesh.scale.x;
      if (Math.abs(s - curScale) > 1e-3) {
        mesh.scale.setScalar(curScale + (s - curScale) * 0.25);
        busy = true;
        moved = true;
      } else if (curScale !== s) {
        mesh.scale.setScalar(s);
      }
    }
    if (selectionRing.visible) {
      busy = true;
      selectionRing.material.opacity = 0.6 + 0.3 * Math.sin(now / 280);
    }
    if (glowLive) {
      busy = true;
      glowMats.opacity = 0.36 + 0.12 * Math.sin(now / 620);
    }
    if (flashEnd) {
      busy = true;
      const left = flashEnd - now;
      if (left <= 0) {
        flashEnd = 0;
        flashMesh.visible = false;
        flashMat.opacity = 0;
      } else {
        // One swell: nothing at the edges, full in the middle, opening out.
        const t = 1 - left / flashMesh.userData.len;
        flashMat.opacity = Math.sin(Math.PI * t);
        flashMesh.scale.setScalar(0.6 + 0.6 * t);
      }
    }

    // The framing animation: distance and aim on one curve, so the height and
    // the centring read as a single camera move and land exactly.
    if (tween) {
      busy = true;
      const k = Math.min(1, (now - tween.t0) / FRAME_MS);
      const e = ease(k);
      distNow = tween.d0 + (tween.d1 - tween.d0) * e;
      controls.target.lerpVectors(tween.a0, tween.a1, e);
      if (k >= 1) {
        distNow = tween.d1;
        controls.target.copy(tween.a1);
        tween = null;
      }
    }

    // Keep a drag near the middle of the board, so the table cannot be pushed
    // out of sight; the clamp is measured from the box the hive asks for, not
    // from the origin, because that is where the board actually is now.
    const t = controls.target;
    const ox = t.x - aimCentre.x;
    const oz = t.z - aimCentre.z;
    const off = Math.hypot(ox, oz);
    if (off > PAN_RADIUS) {
      t.x = aimCentre.x + ox * (PAN_RADIUS / off);
      t.z = aimCentre.z + oz * (PAN_RADIUS / off);
    }
    if (controls.update()) busy = true;
    // The frustum, the position and the tilt, all from the constants above; it
    // has to run after the controls, which may have moved the target or zoomed.
    applyFrame();
    if (moved) renderer.shadowMap.needsUpdate = true;
    renderer.render(scene, camera);
    // A finite limit lets headless screenshots settle (see ?still=1).
    if (frameLimit) {
      if (++frames >= frameLimit) renderer.setAnimationLoop(null);
      return;
    }
    // Nothing is moving: stop drawing until something does. On an idle board that
    // is the difference between a still picture and sixty renders a second.
    if (!busy) {
      renderer.setAnimationLoop(null);
      running = false;
    }
  }

  // Restart the animation loop after it parked itself. Every entry point that
  // changes what is on screen goes through here.
  let running = true;
  function wake() {
    if (running) return;
    running = true;
    renderer.setAnimationLoop(frame);
  }

  // Dev hook (tools/fps.mjs): render flat out for `ms` with the game's own loop
  // parked, and report the rate that is actually achieved. Reading one pixel back
  // after the draw is what makes `cpuMs` mean a frame and not just the time spent
  // issuing commands: it cannot return until the frame is finished.
  async function profile(ms = 2000) {
    renderer.setAnimationLoop(null);
    running = false;
    const gl = renderer.getContext();
    const px = new Uint8Array(4);
    const t0 = performance.now();
    let frames = 0;
    let cost = 0;
    let calls = 0;
    while (performance.now() - t0 < ms) {
      const a = performance.now();
      renderer.render(scene, camera);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      cost += performance.now() - a;
      calls = renderer.info.render.calls;
      frames++;
      await new Promise((r) => requestAnimationFrame(r));
    }
    const wall = performance.now() - t0;
    const dbg = gl.getExtension('WEBGL_debug_renderer_info');
    wake();
    return {
      frames,
      fps: Math.round((frames * 10000) / wall) / 10,
      cpuMs: Math.round((cost / frames) * 100) / 100,
      calls,
      gl: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : 'unknown',
      px: [gl.drawingBufferWidth, gl.drawingBufferHeight],
    };
  }

  window.addEventListener('resize', resize);
  resize();

  return {
    renderer, scene, camera, controls, tiles, wake, profile,
    sync, showTargets, showGlow, showMarks, setSelected, setHover, flash, pick, project, resize, setViewInsets,
    start(maxFrames = 0) {
      frameLimit = maxFrames;
      frames = 0;
      running = true;
      renderer.setAnimationLoop(frame);
    },
    // Draw immediately so the canvas has pixels before the first animation
    // frame (headless screenshots rely on this).
    renderOnce() {
      controls.update();
      applyFrame();
      renderer.render(scene, camera);
    },
    // Back to the view the hive asks for: the whole box, aimed at its middle,
    // at the distance the framing chose. A drag or a wheel zoom is undone.
    resetCamera() {
      wake();
      reframe(true);
    },
  };
}

