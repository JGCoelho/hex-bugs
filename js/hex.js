// Axial hex coordinates (pointy-top) and conversions to three.js world space.
//
// Directions are ordered as the six neighbours of a pointy-top hex:
//   E, NE, NW, W, SW, SE
export const DIRS = [
  [1, 0], [1, -1], [0, -1], [-1, 0], [-1, 1], [0, 1],
];

// Reverse lookup for a step: (dq+1)*3+(dr+1) -> direction index, or -1.
export const DIR_INDEX = new Int8Array(9).fill(-1);
DIRS.forEach(([q, r], i) => { DIR_INDEX[(q + 1) * 3 + (r + 1)] = i; });

// Cell keys are interned: the move generator builds them millions of times
// during a search and every one of them is a map lookup afterwards.
const KEYS = new Map();
export function key(q, r) {
  const id = (q + 64) * 256 + (r + 64);
  let v = KEYS.get(id);
  if (v === undefined) { v = `${q},${r}`; KEYS.set(id, v); }
  return v;
}

// Both helpers sit in the search's inner loop, so they memoise: a game only
// ever touches a few hundred cells and their neighbourhoods never change.
const PARSED = new Map();
export function parseKey(k) {
  let v = PARSED.get(k);
  if (!v) { v = k.split(',').map(Number); PARSED.set(k, v); }
  return v;
}

const NEIGH = new Map();
export function neighborKeys(k) {
  let v = NEIGH.get(k);
  if (!v) {
    const [q, r] = parseKey(k);
    v = DIRS.map(([dq, dr]) => key(q + dq, r + dr));
    NEIGH.set(k, v);
  }
  return v;
}

export function neighbors(q, r) {
  return DIRS.map(([dq, dr]) => [q + dq, r + dr]);
}

// Hex distance on raw numbers: no arrays, so it can be inlined in hot paths.
export function distQR(aq, ar, bq, br) {
  const ax = aq, ay = -aq - ar, az = ar;
  const bx = bq, by = -bq - br, bz = br;
  return Math.max(Math.abs(ax - bx), Math.abs(ay - by), Math.abs(az - bz));
}

// Hex distance in cube coordinates.
export function dist(a, b) {
  return distQR(a[0], a[1], b[0], b[1]);
}

// World position of a cell centre. `size` is the hex circumradius.
export function toWorld(q, r, size) {
  return {
    x: size * Math.sqrt(3) * (q + r / 2),
    z: size * 1.5 * r,
  };
}

// Inverse of toWorld, with cube rounding so the result is always a cell.
export function fromWorld(x, z, size) {
  const rf = z / (1.5 * size);
  const qf = x / (Math.sqrt(3) * size) - rf / 2;
  return roundAxial(qf, rf);
}

export function roundAxial(qf, rf) {
  const xf = qf, zf = rf, yf = -qf - rf;
  let rx = Math.round(xf), ry = Math.round(yf), rz = Math.round(zf);
  const dx = Math.abs(rx - xf), dy = Math.abs(ry - yf), dz = Math.abs(rz - zf);
  if (dx > dy && dx > dz) rx = -ry - rz;
  else if (dy > dz) ry = -rx - rz;
  else rz = -rx - ry;
  return [rx, rz];
}

// The two hexes adjacent to both a and b (they exist only for adjacent cells).
export function sharedNeighbors(a, b) {
  const out = [];
  for (const [dq, dr] of DIRS) {
    const q = a[0] + dq, r = a[1] + dr;
    if (distQR(q, r, b[0], b[1]) === 1) out.push([q, r]);
  }
  return out;
}

// ---------- integer cell ids: the board's native representation ----------
//
// Everything above is the string-key interface the UI and the move log speak.
// The board itself is indexed by an integer instead: a fixed GRID x GRID window
// in (q,r) space with the origin in the middle, so that a cell lookup is an
// array read rather than a `Map` lookup on a hashed string.
//
// Why the window can be fixed: the hive must stay connected (the One Hive Rule
// makes removing a cut vertex illegal), so with 22 tiles on the board a game
// physically cannot wander far from the first tile. GRID = 64 leaves 31 cells
// of slack in every direction from the origin, which no normal game reaches.
// The generators still refuse off-grid neighbours (`-1`) instead of wrapping,
// so a runaway position degrades into "that move does not exist" rather than
// into a board that teleports a piece to the other side.
export const GRID = 64;
export const GOFF = 32;
export const NCELLS = GRID * GRID; // 4096
export const MAXHEIGHT = 7;        // ground tile + four Beetles + two Beetle-copying Mosquitoes

// (q, r) of every id, precomputed once.
export const QOF = new Int16Array(NCELLS);
export const ROF = new Int16Array(NCELLS);
for (let q = 0; q < GRID; q++) {
  for (let r = 0; r < GRID; r++) {
    const id = q * GRID + r;
    QOF[id] = q - GOFF;
    ROF[id] = r - GOFF;
  }
}

// (q, r) -> id, or -1 outside the window.
export function idOf(q, r) {
  const qq = q + GOFF, rr = r + GOFF;
  if (qq < 0 || qq >= GRID || rr < 0 || rr >= GRID) return -1;
  return qq * GRID + rr;
}

// Six neighbour ids per cell, -1 off the grid: the table every legality check
// walks, addressed as NBR[id * 6 + dir].
export const NBR = new Int32Array(NCELLS * 6).fill(-1);
for (let id = 0; id < NCELLS; id++) {
  const q = QOF[id], r = ROF[id];
  for (let d = 0; d < 6; d++) NBR[id * 6 + d] = idOf(q + DIRS[d][0], r + DIRS[d][1]);
}

// Direction index of the step a -> b (0..5), or -1 when they are not adjacent.
export function stepDir(a, b) {
  const i = (QOF[b] - QOF[a] + 1) * 3 + (ROF[b] - ROF[a] + 1);
  return i >= 0 && i < 9 ? DIR_INDEX[i] : -1;
}

export function distIds(a, b) {
  return distQR(QOF[a], ROF[a], QOF[b], ROF[b]);
}

// One interned string per cell, built on first use: a move object carries the
// string the UI reads, but it is the same string every time, not a new one.
const KEYS_BY_ID = new Array(NCELLS);
export function keyOfId(id) {
  let v = KEYS_BY_ID[id];
  if (v === undefined) { v = key(QOF[id], ROF[id]); KEYS_BY_ID[id] = v; }
  return v;
}

const ID_BY_KEY = new Map();
export function idOfKey(k) {
  let v = ID_BY_KEY.get(k);
  if (v === undefined) {
    const p = parseKey(k);
    v = idOf(p[0], p[1]);
    ID_BY_KEY.set(k, v);
  }
  return v;
}
