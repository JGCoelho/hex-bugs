// Rules engine for Hive (base game + Tournament Opening Rule).
//
// Pure logic: no DOM, no three.js, so it can be unit-tested under Node.
// The model and the legality checks follow Mzinga (the reference UHP engine):
// a tile may move only if it is not an articulation point of the hive graph,
// and ground slides are blocked only by "gates" (two occupied shared
// neighbours), which also covers the Freedom-to-Move rule.
//
// The board is a fixed typed-array grid indexed by an integer cell id (see
// `hex.js` for the lattice): heights in `h`, stack contents in `tile`, and the
// occupied cells in `occ` with an O(1) removal index in `occPos`. Asking about
// a cell is an array read, not a `Map` lookup on a hashed string. The string
// keys the interface speaks ("q,r") exist only at the boundary, where they are
// interned by `keyOfId`, and in the move objects the UI reads.
//
// Nothing is copied per position: `apply` records the few integers an undo
// needs and mutates in place; `snapshot`/`restore` (the worker protocol) are
// the only paths that rebuild a board from plain data.
import {
  NCELLS, MAXHEIGHT, NBR, idOf, idOfKey, keyOfId, stepDir, distIds,
} from './hex.js';

export const COUNTS = { Q: 1, S: 2, B: 2, G: 3, A: 3, M: 1, L: 1, P: 1 };
export const BUG_NAMES = {
  Q: 'Queen Bee', S: 'Spider', B: 'Beetle', G: 'Grasshopper', A: 'Soldier Ant',
  M: 'Mosquito', L: 'Ladybug', P: 'Pillbug',
};
export const EXPANSION_BUGS = ['M', 'L', 'P'];
export const COLORS = ['w', 'b'];

// Bug index, 3 bits wide. Order is the reserve order the evaluator and the
// history table in `ai.js` also use; keep the three in step.
export const BUGS = ['Q', 'S', 'B', 'G', 'A', 'M', 'L', 'P'];
export const BIX = { Q: 0, S: 1, B: 2, G: 3, A: 4, M: 5, L: 6, P: 7 };
const BQ = 0;   // bug indices used by the switch in `genMovements`
const BM = 5;
export const MAXPIECES = 32; // 14 per colour with expansions, 11 without

// Move kinds, as the strings the UI and the log read.
// Move kinds. Integers inside the move arena (see `genMoves`), names at the
// edges: the log and the interface read `kind` as a string.
const K_PLACE = 0;
const K_MOVE = 1;
const K_CLIMB = 2;
const K_JUMP = 3;
const K_CARRY = 4;
export const KIND_NAME = ['place', 'move', 'climb', 'jump', 'carry'];
export const KIND_CODE = { place: 0, move: 1, climb: 2, jump: 3, carry: 4 };

// Move arena capacity. One node writes its whole legal move list here and the
// search keeps one range per ply alive, so this is moves-per-node times plies.
// The busiest demo position offers 103 moves; 16384 is an order of magnitude of
// margin and costs about 200 KB per board.
const MV_CAP = 16384;

// Dedupe table for `genMoves`: open addressing with a generation stamp, so
// clearing it is one integer bump instead of a fill.
const DH_SIZE = 4096;
const DH_KEY = new Int32Array(DH_SIZE);
const DH_STAMP = new Int32Array(DH_SIZE);
let dhGen = 0;

// ---------- module-level scratch ----------
//
// Every pass below runs to completion without calling back into user code, so
// one buffer per isolate is safe and keeps the hot paths allocation-free. Each
// scratch array is paired with a generation stamp or an explicit reset so that
// "clear" costs nothing.

// Tarjan: local index of a cell inside the current pass, -1 when absent.
const LOC = new Int16Array(NCELLS).fill(-1);
const CUT_IX = new Int32Array(64);
const CUT_DISC = new Int32Array(64);
const CUT_LOW = new Int32Array(64);
const CUT_PAR = new Int8Array(64);
const CUT_NEXT = new Uint8Array(64);
const CUT_STACK = new Uint8Array(64);

// BFS / DFS visited marks, cleared by bumping `stampGen`.
const STAMP = new Int32Array(NCELLS);
let stampGen = 0;
function nextStamp() {
  if (++stampGen === 0x7fffffff) { STAMP.fill(0); stampGen = 1; }
  return stampGen;
}
const QUEUE = new Int32Array(NCELLS);
const SPATH = new Int32Array(8);

// Placement candidates: which colours touch an empty cell, then the two lists.
const PT_BITS = new Uint8Array(NCELLS);
const PT_TOUCHED = new Uint16Array(256);
// A candidate cell touches the hive orthogonally, so there are at most
// 6 * 22 of them and they all fit.
const POOL = new Int32Array(MAXPIECES);

// ---------- Zobrist hash ----------
//
// The position hash is 64 bits, kept as two Int32 halves and compared both.
// One 32-bit half is not enough: a search visits on the order of 100k
// positions, and the birthday bound puts the chance of at least one collision at
// ~1 by then -- which would be a real bug, not a curiosity, because the
// transposition table would then return a score for a position that was never
// searched.
//
// What is hashed is everything the rules can see:
//   - every tile on the board, as (cell, bug, colour, level in its stack),
//   - the side to move,
//   - and the piece that moved on the previous ply.
// The last term is not decoration. A Pillbug may not carry the piece that just
// moved, so two boards that differ only in which piece arrived last are
// different positions, and a hash that ignored it would let the table claim
// otherwise.
//
// Identical bugs are deliberately *not* distinguished (wS1 and wS2 on one cell
// hash the same): they are interchangeable to the rules, which is exactly why
// the search already merges their moves.
//
// The tables come from a fixed seed, so a position hashes the same in every
// run and in every worker. That is load-bearing: `snapshot()` ships the game's
// hash history to the search worker and the two sides have to agree on it.
const ZT_TILES = NCELLS * MAXHEIGHT * 8 * 2; // (cell, level, bug, colour)
const ZT_LO = new Int32Array(ZT_TILES);
const ZT_HI = new Int32Array(ZT_TILES);
const ZS_LO = new Int32Array(2); // side to move
const ZS_HI = new Int32Array(2);
const ZL_LO = new Int32Array(MAXPIECES + 1); // last-moved piece, +1 (0 = none)
const ZL_HI = new Int32Array(MAXPIECES + 1);
(function seedZobrist() {
  // mulberry32: 32 bits of state, one multiply and two shifts per draw.
  let s = 0x1a2b3c4d;
  const next = () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return (t ^ (t >>> 14)) | 0;
  };
  const fill = (arr) => {
    for (let i = 0; i < arr.length; i++) {
      let v = next();
      if (v === 0) v = next() | 1; // a zero term would hash a tile to nothing
      arr[i] = v;
    }
  };
  fill(ZT_LO);
  fill(ZT_HI);
  fill(ZS_LO);
  fill(ZS_HI);
  fill(ZL_LO);
  fill(ZL_HI);
}());

// Table index of one tile: its cell, its level in the stack, its bug and its
// colour. `BUGS` has eight entries and there are two colours, so the low four
// bits are the piece and the rest is (cell, level).
const ztIx = (cid, level, bug, color) => (((cid * MAXHEIGHT) + level) << 4) | (bug << 1) | color;

export class Hive {
  constructor(opts = {}) {
    this.tournamentRule = !!opts.tournamentRule;
    this.expansions = !!opts.expansions;

    // ---- board ----
    this.h = new Uint8Array(NCELLS);                 // height of the stack, 0 = empty
    this.tile = new Uint8Array(NCELLS * MAXHEIGHT);  // piece index + 1, bottom first
    this.occ = new Uint16Array(NCELLS);              // occupied cells, unordered
    this.occPos = new Int16Array(NCELLS).fill(-1);   // cell -> index in `occ`
    this.occCount = 0;
    this.pcell = new Int32Array(MAXPIECES).fill(-1); // piece -> cell, -1 in reserve
    this.plevel = new Uint8Array(MAXPIECES);         // piece -> level in its stack
    this.pcount = new Int32Array(2);                 // tiles on the board per colour
    this.qcell = new Int32Array(2).fill(-1);         // Queen's cell per colour
    this.qix = new Int32Array(2).fill(-1);           // Queen's piece index, fixed

    // ---- position hash (see the Zobrist tables above) ----
    // `zLo`/`zHi` hold the tiles only; the side to move and the last-moved
    // piece are folded in by `hashLo`/`hashHi` on demand, so that a caller that
    // flips `turn` behind the rules' back (the search's null move) cannot leave
    // the hash disagreeing with the position.
    this.zLo = 0;
    this.zHi = 0;
    // The hash of every position on the current line, the current one last.
    // Three occurrences of the same hash is a draw, so the rule needs the whole
    // line, not just the board in front of it.
    this.hsLo = new Int32Array(512);
    this.hsHi = new Int32Array(512);
    this.hsN = 0;

    // ---- move arena (struct of arrays; see `emit`/`genMoves`) ----
    this.mvIx = new Uint8Array(MV_CAP);    // piece index
    this.mvFrom = new Int16Array(MV_CAP);  // origin cell, -1 for a placement
    this.mvTo = new Uint16Array(MV_CAP);   // destination cell
    this.mvKind = new Uint8Array(MV_CAP);  // K_PLACE .. K_CARRY
    this.mvBy = new Int8Array(MV_CAP);     // the Pillbug/Mosquito carrying, -1
    this.mvS = new Int32Array(MV_CAP);     // ordering score, filled by the search
    this.mvLoud = new Uint8Array(MV_CAP);  // "touches a Queen", never cut
    this.mvThreat = new Uint8Array(MV_CAP);// "answers a mate threat"
    this.mvN = 0;                          // write cursor
    this.pId = new Array(MAXPIECES);
    this.pColor = new Uint8Array(MAXPIECES);
    this.pBug = new Uint8Array(MAXPIECES);
    this.pIndex = new Uint8Array(MAXPIECES);
    this.nPieces = 0;

    // ---- derived caches, invalidated on any board change ----
    // cut vertices: flags plus the list of cells currently flagged, so the
    // clear touches only what the last pass set.
    this.cutFlag = new Uint8Array(NCELLS);
    this.cutTouched = new Uint16Array(64);
    this.cutN = 0;
    this.cutState = 0;   // 0 = stale, 1 = computed, 2 = hive already in pieces
    // placement targets per colour
    this.ptW = new Int32Array(256);
    this.ptB = new Int32Array(256);
    this.ptNW = 0;
    this.ptNB = 0;
    this.ptState = 0;    // 0 = stale, 1 = computed

    this.reset();
  }

  reset() {
    // The turn and the last-moved piece are set before `clearBoard`, because the
    // empty opening position is pushed onto the line history there and its hash
    // is the one a game's first move is compared against.
    this.turn = 'w';
    this.ply = 1;
    this.over = null;      // { winner: 'w' | 'b' | 'draw', reason }
    this._lastMove = null; // { actor, moved }; saved and restored by `nullTurn` in ai.js
    this._lastMovedIx = -1; // the piece that moved, for the Pillbug rule
    this._lastActorIx = -1;

    this.clearBoard();
    this.history = [];     // one undo record per applied move
    this.log = [];

    this.pieces = new Map(); // id -> { id, color, bug, index }
    this.ixOf = new Map();
    let ix = 0;
    for (const color of COLORS) {
      for (const [bug, n] of Object.entries(COUNTS)) {
        if (!this.expansions && EXPANSION_BUGS.includes(bug)) continue;
        for (let i = 1; i <= n; i++) {
          const id = n === 1 ? color + bug : color + bug + i;
          this.pieces.set(id, { id, color, bug, index: i });
          this.ixOf.set(id, ix);
          this.pId[ix] = id;
          this.pColor[ix] = color === 'w' ? 0 : 1;
          this.pBug[ix] = BIX[bug];
          this.pIndex[ix] = i;
          if (bug === 'Q') this.qix[color === 'w' ? 0 : 1] = ix;
          ix++;
        }
      }
    }
    this.nPieces = ix;
  }

  // Drop every tile from the board, leaving the pieces in reserve.
  clearBoard() {
    for (let i = 0; i < this.cutN; i++) this.cutFlag[this.cutTouched[i]] = 0;
    this.cutN = 0;
    this.zLo = 0;
    this.zHi = 0;
    for (let i = 0; i < this.occCount; i++) {
      const cid = this.occ[i];
      this.h[cid] = 0;
      this.occPos[cid] = -1;
    }
    this.occCount = 0;
    if (this.nPieces) this.pcell.fill(-1, 0, this.nPieces);
    this.pcount[0] = 0;
    this.pcount[1] = 0;
    this.qcell[0] = -1;
    this.qcell[1] = -1;
    this.cutState = 0;
    this.ptState = 0;
    // A cleared board is a position in its own right (the opening), so the line
    // history restarts from it rather than from nothing.
    this.hsN = 0;
    if (this.hsLo) this.pushPos();
  }

  // ---------- position hash ----------

  // The two halves of the 64-bit hash of the position in front of us. Three
  // XORs over an incrementally maintained board hash: no board walk.
  hashLo() {
    return this.zLo ^ ZS_LO[this.turn === 'w' ? 0 : 1] ^ ZL_LO[this._lastMovedIx + 1];
  }

  hashHi() {
    return this.zHi ^ ZS_HI[this.turn === 'w' ? 0 : 1] ^ ZL_HI[this._lastMovedIx + 1];
  }

  // Append the current position to the line history. Called by `clearBoard`,
  // `restore` and `applyCore` (the search applies millions of moves, so this
  // must stay two stores and no allocation).
  pushPos() {
    let n = this.hsN;
    if (n === this.hsLo.length) {
      const lo = new Int32Array(n * 2);
      lo.set(this.hsLo);
      this.hsLo = lo;
      const hi = new Int32Array(n * 2);
      hi.set(this.hsHi);
      this.hsHi = hi;
    }
    this.hsLo[n] = this.hashLo();
    this.hsHi[n] = this.hashHi();
    this.hsN = n + 1;
  }

  // How many times the current position has occurred on the current line, this
  // occurrence included. Three is a draw (Tournament rules: threefold
  // repetition). The scan usually ends on the first comparison: the low halves
  // of two unrelated positions collide with probability 2^-32.
  repCount() {
    const lo = this.hashLo();
    const hi = this.hashHi();
    const a = this.hsLo;
    const b = this.hsHi;
    let c = 0;
    for (let i = this.hsN - 1; i >= 0; i--) {
      if (a[i] !== lo) continue;
      if (b[i] !== hi) continue;
      if (++c >= 3) return c;
    }
    return c;
  }

  // ---------- board primitives (integer cell ids) ----------

  invalidate() {
    this.cutState = 0;
    this.ptState = 0;
  }

  topIx(cid) {
    const n = this.h[cid];
    return n ? this.tile[cid * MAXHEIGHT + n - 1] - 1 : -1;
  }

  addOcc(cid) {
    this.occPos[cid] = this.occCount;
    this.occ[this.occCount++] = cid;
  }

  // Insertion at a given index, used by `undo` to put a cell back where it was
  // in the walk order. Without it an undone move would append the cell to the
  // end, and the move order (which the search's tie-breaking depends on) would
  // drift a little further from the root's at every node.
  addOccAt(cid, at) {
    for (let i = this.occCount; i > at; i--) {
      const m = this.occ[i - 1];
      this.occ[i] = m;
      this.occPos[m] = i;
    }
    this.occ[at] = cid;
    this.occPos[cid] = at;
    this.occCount++;
  }

  // Removal shifts the tail down instead of swapping the last cell into the
  // hole: `occ` then stays in *insertion order*, which is the order the move
  // generator walks and therefore the order moves are offered in. A swap would
  // be O(1) but reorder the board from one node to the next, and the search
  // compares two positions by the order it sees their moves in. At 22 tiles the
  // shift costs nothing.
  removeOcc(cid) {
    const at = this.occPos[cid];
    const last = --this.occCount;
    for (let i = at; i < last; i++) {
      const m = this.occ[i + 1];
      this.occ[i] = m;
      this.occPos[m] = i;
    }
    this.occPos[cid] = -1;
  }

  pushAt(cid, ix, at = -1) {
    const h = this.h[cid];
    this.tile[cid * MAXHEIGHT + h] = ix + 1;
    this.h[cid] = h + 1;
    // Zobrist: the tile is now on the board at this level (XOR in, never a
    // recomputation).
    this.zLo ^= ZT_LO[ztIx(cid, h, this.pBug[ix], this.pColor[ix])];
    this.zHi ^= ZT_HI[ztIx(cid, h, this.pBug[ix], this.pColor[ix])];
    this.pcell[ix] = cid;
    this.plevel[ix] = h;
    const c = this.pColor[ix];
    this.pcount[c]++;
    if (this.pBug[ix] === BQ) this.qcell[c] = cid;
    if (h === 0) {
      if (at < 0 || at > this.occCount) this.addOcc(cid);
      else this.addOccAt(cid, at);
    }
    this.invalidate();
  }

  popAt(cid) {
    const h = this.h[cid];
    const ix = this.tile[cid * MAXHEIGHT + h - 1] - 1;
    // Zobrist: XOR the tile out of the level it was on.
    this.zLo ^= ZT_LO[ztIx(cid, h - 1, this.pBug[ix], this.pColor[ix])];
    this.zHi ^= ZT_HI[ztIx(cid, h - 1, this.pBug[ix], this.pColor[ix])];
    this.h[cid] = h - 1;
    this.pcell[ix] = -1;
    const c = this.pColor[ix];
    this.pcount[c]--;
    if (this.pBug[ix] === BQ) this.qcell[c] = -1;
    if (h === 1) this.removeOcc(cid);
    this.invalidate();
    return ix;
  }

  // ---------- board queries: string keys (the interface) ----------

  // How many cells the board has. The opening-symmetry check asks this on
  // every node; going through `cells` would build a Map of piece arrays to
  // answer a question that is one integer.
  get cellCount() { return this.occCount; }

  get cells() {
    // Cold paths only (the renderer and the opening-symmetry code). Built on
    // demand so that the search never pays for a Map it does not read.
    const m = new Map();
    for (let i = 0; i < this.occCount; i++) {
      const cid = this.occ[i];
      m.set(keyOfId(cid), this.stackAt(cid));
    }
    return m;
  }

  stackAt(cid) {
    const n = this.h[cid];
    const base = cid * MAXHEIGHT;
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = this.pieces.get(this.pId[this.tile[base + i] - 1]);
    return out;
  }

  stack(k) {
    const cid = idOfKey(k);
    return cid < 0 || this.h[cid] === 0 ? [] : this.stackAt(cid);
  }

  height(k) {
    const cid = idOfKey(k);
    return cid < 0 ? 0 : this.h[cid];
  }

  topPiece(k) {
    const cid = idOfKey(k);
    if (cid < 0) return null;
    const ix = this.topIx(cid);
    return ix < 0 ? null : this.pieces.get(this.pId[ix]);
  }

  queenCell(color) {
    const cid = this.qcell[color === 'w' ? 0 : 1];
    return cid < 0 ? null : keyOfId(cid);
  }

  queenPlaced(color) { return this.qcell[color === 'w' ? 0 : 1] >= 0; }

  cellOf(id) {
    const ix = this.ixOf.get(id);
    if (ix === undefined) return null;
    const cid = this.pcell[ix];
    return cid < 0 ? null : { key: keyOfId(cid), h: this.plevel[ix] };
  }

  inReserve(id) {
    const ix = this.ixOf.get(id);
    return ix === undefined || this.pcell[ix] < 0;
  }

  piecesOnBoard(color) { return this.pcount[color === 'w' ? 0 : 1]; }

  reserveOf(color) {
    const out = {};
    for (const p of this.pieces.values()) {
      if (p.color === color && this.pcell[this.ixOf.get(p.id)] < 0) {
        out[p.bug] = (out[p.bug] || 0) + 1;
      }
    }
    return out;
  }

  // ---------- connectivity ----------

  // Reference implementation: BFS over the ground cells, optionally ignoring
  // one (the tile about to move). The search goes through `isPinned`, which
  // answers the same question for every cell at once.
  isConnectedAt(ignore = -1) {
    const n = this.occCount;
    if (n <= 1) return true;
    const gen = nextStamp();
    let start = -1;
    for (let i = 0; i < n; i++) {
      if (this.occ[i] !== ignore) { start = this.occ[i]; break; }
    }
    if (start < 0) return true;
    const want = ignore >= 0 && this.h[ignore] > 0 ? n - 1 : n;
    let sp = 0;
    QUEUE[sp++] = start;
    STAMP[start] = gen;
    let seen = 1;
    while (sp > 0) {
      const cur = QUEUE[--sp];
      const base = cur * 6;
      for (let d = 0; d < 6; d++) {
        const nb = NBR[base + d];
        if (nb < 0 || nb === ignore || this.h[nb] === 0 || STAMP[nb] === gen) continue;
        STAMP[nb] = gen;
        QUEUE[sp++] = nb;
        seen++;
      }
    }
    return seen === want;
  }

  isConnected(ignore = null) {
    return this.isConnectedAt(ignore === null ? -1 : idOfKey(ignore));
  }

  flagCut(cid) {
    if (this.cutFlag[cid]) return;
    this.cutFlag[cid] = 1;
    this.cutTouched[this.cutN++] = cid;
  }

  // Every ground cell whose removal splits the hive, marked in `cutFlag`.
  // One Tarjan pass per *position* instead of one BFS per *query*: every move
  // generator asks "is this piece pinned?" once per own piece and the evaluator
  // asks again for both colours, so a node used to run this dozens of times.
  computeCuts() {
    if (this.cutState !== 0) return;
    for (let i = 0; i < this.cutN; i++) this.cutFlag[this.cutTouched[i]] = 0;
    this.cutN = 0;
    const n = this.occCount;
    if (n > 64) { this.cutState = 2; return; } // absurdly large: fall back to BFS
    let time = 0;
    let parts = 0;
    for (let i = 0; i < n; i++) {
      CUT_IX[i] = this.occ[i];
      LOC[CUT_IX[i]] = i;
      CUT_DISC[i] = 0;
    }
    for (let s = 0; s < n; s++) {
      if (CUT_DISC[s] !== 0) continue;
      parts++;
      CUT_DISC[s] = CUT_LOW[s] = ++time;
      CUT_PAR[s] = -1;
      CUT_NEXT[s] = 0;
      CUT_STACK[0] = s;
      let sp = 1;
      let rootKids = 0;
      while (sp > 0) {
        const v = CUT_STACK[sp - 1];
        const base = CUT_IX[v] * 6;
        let pushed = false;
        while (CUT_NEXT[v] < 6) {
          const nbCell = NBR[base + CUT_NEXT[v]++];
          if (nbCell < 0) continue;
          const w = LOC[nbCell];
          if (w < 0) continue;
          if (CUT_DISC[w] === 0) {
            CUT_PAR[w] = v;
            CUT_DISC[w] = CUT_LOW[w] = ++time;
            CUT_NEXT[w] = 0;
            if (CUT_PAR[v] < 0) rootKids++;
            CUT_STACK[sp++] = w;
            pushed = true;
            break;
          }
          if (w !== CUT_PAR[v] && CUT_DISC[w] < CUT_LOW[v]) CUT_LOW[v] = CUT_DISC[w];
        }
        if (pushed) continue;
        sp--;
        const p = CUT_PAR[v];
        if (p >= 0) {
          if (CUT_LOW[v] < CUT_LOW[p]) CUT_LOW[p] = CUT_LOW[v];
          // v cannot climb above its parent, and the parent is not the root
          // (a root is a cut vertex only with two DFS children).
          if (CUT_LOW[v] >= CUT_DISC[p] && CUT_PAR[p] >= 0) this.flagCut(CUT_IX[p]);
        }
      }
      if (rootKids >= 2) this.flagCut(CUT_IX[s]);
    }
    for (let i = 0; i < n; i++) LOC[CUT_IX[i]] = -1;
    this.cutState = parts > 1 ? 2 : 1;
  }

  isPinnedAt(cid) {
    if (this.occCount <= 2) return false; // removing one leaves at most one
    this.computeCuts();
    if (this.cutState === 2) return !this.isConnectedAt(cid);
    return this.cutFlag[cid] === 1;
  }

  isPinned(k) {
    const cid = idOfKey(k);
    return cid < 0 ? false : this.isPinnedAt(cid);
  }

  // Can a ground piece slide from a to b? b must be empty, and exactly one of
  // the two cells shared by a and b must be occupied: both is a gate, neither
  // means the tile would arrive touching nothing. `ignore` is the mover's own
  // cell, which counts as empty while it walks. Integer ids: this is the
  // search's hottest function.
  canSlideAt(a, b, ignore = -1) {
    if (b < 0 || a < 0 || this.h[b] > 0) return false;
    const di = stepDir(a, b);
    if (di < 0) return false;
    // The two cells shared with the step lie one turn either side of it.
    const base = a * 6;
    const k1 = NBR[base + ((di + 1) % 6)];
    const k2 = NBR[base + ((di + 5) % 6)];
    const one = k1 >= 0 && k1 !== ignore && this.h[k1] > 0;
    const two = k2 >= 0 && k2 !== ignore && this.h[k2] > 0;
    return one !== two;
  }

  // ---------- placement ----------

  // Cells where each colour may place a new tile. The first tile of the game
  // goes anywhere; each player's first tile may (indeed must) touch the
  // opponent; after that, placement must touch only your own tiles.
  //
  // One pass over the occupied cells builds the candidate list for both
  // colours, cached until the board changes: the evaluator asks for it on every
  // leaf and the move generator again.
  computePlacements() {
    if (this.ptState !== 0) return;
    this.ptNW = 0;
    this.ptNB = 0;
    this.ptState = 1;
    if (this.occCount === 0) {
      const only = idOf(0, 0);
      this.ptW[0] = only;
      this.ptB[0] = only;
      this.ptNW = 1;
      this.ptNB = 1;
      return;
    }
    let touched = 0;
    for (let i = 0; i < this.occCount; i++) {
      const cid = this.occ[i];
      // Placement follows the TOP tile's colour: a stack belongs to whoever
      // is standing on it, and only that colour may place beside it.
      const bit = (this.pColor[this.topIx(cid)] === 0 ? 1 : 2);
      const base = cid * 6;
      for (let d = 0; d < 6; d++) {
        const nb = NBR[base + d];
        if (nb < 0 || this.h[nb] > 0) continue;
        if (PT_BITS[nb] === 0) PT_TOUCHED[touched++] = nb;
        PT_BITS[nb] |= bit;
      }
    }
    const wFirst = this.pcount[0] === 0;
    const bFirst = this.pcount[1] === 0;
    for (let i = 0; i < touched; i++) {
      const nb = PT_TOUCHED[i];
      const bits = PT_BITS[nb];
      PT_BITS[nb] = 0;
      if (wFirst ? (bits & 2) : bits === 1) this.ptW[this.ptNW++] = nb;
      if (bFirst ? (bits & 1) : bits === 2) this.ptB[this.ptNB++] = nb;
    }
  }

  placementTargetCount(color) {
    this.computePlacements();
    return color === 'w' ? this.ptNW : this.ptNB;
  }

  placementTargets(color) {
    this.computePlacements();
    const n = color === 'w' ? this.ptNW : this.ptNB;
    const src = color === 'w' ? this.ptW : this.ptB;
    const out = new Array(n);
    for (let i = 0; i < n; i++) out[i] = keyOfId(src[i]);
    return out;
  }

  computeTargets() {
    return { w: this.placementTargets('w'), b: this.placementTargets('b') };
  }

  // ---------- move generation ----------
  // ---------- the move arena ----------
  //
  // A move is not an object here: it is an index into these arrays. A node
  // writes its whole move list into the arena and reads it back by index, so
  // generating a node allocates nothing. The object shape the interface and the
  // log speak is rebuilt on demand by `moveObject`.

  emit(ix, fromId, toId, kind, byIx) {
    const n = this.mvN;
    if (n >= MV_CAP) throw new Error('move arena overflow');
    this.mvIx[n] = ix;
    this.mvFrom[n] = fromId;
    this.mvTo[n] = toId;
    this.mvKind[n] = kind;
    this.mvBy[n] = byIx;
    this.mvN = n + 1;
  }

  moveObject(i) {
    const fromId = this.mvFrom[i];
    const byIx = this.mvBy[i];
    return {
      id: this.pId[this.mvIx[i]],
      from: fromId < 0 ? null : keyOfId(fromId),
      to: keyOfId(this.mvTo[i]),
      fromId,
      toId: this.mvTo[i],
      ix: this.mvIx[i],
      kind: KIND_NAME[this.mvKind[i]],
      by: byIx < 0 ? undefined : this.pId[byIx],
    };
  }

  // The whole legal move list for the side to move, written at `at`; returns the
  // end cursor (exclusive). Placements first, then movements, deduplicated --
  // the order `legalMoves()` hands to the interface.
  genMoves(at) {
    this.mvN = at;
    if (this.over) return at;
    this.genPlacements();
    this.genMovements();
    return this.dedupeMoves(at, this.mvN);
  }

  // Different paths can produce the same move (the spider especially), and
  // identical bugs in reserve are interchangeable: one entry per (bug, cell) for
  // placements, one per (piece, origin, destination) for movements. The key is
  // an integer and the table is open-addressed with a stamp, so this costs no
  // allocation and no string.
  dedupeMoves(at, end) {
    if (++dhGen === 0x7fffffff) { DH_STAMP.fill(0); dhGen = 1; }
    const gen = dhGen;
    let w = at;
    for (let i = at; i < end; i++) {
      const kind = this.mvKind[i];
      const key = kind === K_PLACE
        ? -(this.pBug[this.mvIx[i]] * 4096 + this.mvTo[i] + 1)
        : (this.mvIx[i] * 4096 + this.mvFrom[i]) * 4096 + this.mvTo[i];
      let h = Math.imul(key, 0x9e3779b1) & (DH_SIZE - 1);
      let dup = false;
      for (;;) {
        if (DH_STAMP[h] !== gen) { DH_STAMP[h] = gen; DH_KEY[h] = key; break; }
        if (DH_KEY[h] === key) { dup = true; break; }
        h = (h + 1) & (DH_SIZE - 1);
      }
      if (dup) continue;
      if (w !== i) {
        this.mvIx[w] = this.mvIx[i];
        this.mvFrom[w] = this.mvFrom[i];
        this.mvTo[w] = this.mvTo[i];
        this.mvKind[w] = kind;
        this.mvBy[w] = this.mvBy[i];
      }
      w++;
    }
    return w;
  }

  // The object list the interface, the move log and the opening-symmetry code
  // use. It writes the arena from 0; the search runs on its own board, so
  // nothing reads this list while a search is running on the same instance.
  legalMoves() {
    const end = this.genMoves(0);
    const out = new Array(end);
    for (let i = 0; i < end; i++) out[i] = this.moveObject(i);
    return out;
  }

  genPlacements() {
    if (this.over) return;
    const me = this.turn === 'w' ? 0 : 1;
    // Pieces still in hand, in reserve order (the Queen sits where the piece
    // list puts it, so move order stays stable across searches).
    let poolN = 0;
    let hasQueen = false;
    for (let ix = 0; ix < this.nPieces && poolN < MAXPIECES; ix++) {
      if (this.pColor[ix] !== me || this.pcell[ix] >= 0) continue;
      POOL[poolN++] = ix;
      if (this.pBug[ix] === BQ) hasQueen = true;
    }
    if (poolN === 0) return;
    const placed = this.pcount[me];
    let end = poolN;
    // The Queen must be placed on your fourth turn: with three tiles on the
    // board and the Queen still in hand, only the Queen is playable.
    if (placed === 3 && hasQueen) {
      for (let i = 0; i < poolN; i++) {
        if (this.pBug[POOL[i]] === BQ) { POOL[0] = POOL[i]; break; }
      }
      end = 1;
    } else if (this.tournamentRule && placed === 0 && hasQueen) {
      let k = 0;
      for (let i = 0; i < poolN; i++) if (this.pBug[POOL[i]] !== BQ) POOL[k++] = POOL[i];
      end = k;
    }
    if (end === 0) return;
    this.computePlacements();
    const tgt = me === 0 ? this.ptW : this.ptB;
    const tN = me === 0 ? this.ptNW : this.ptNB;
    for (let i = 0; i < end; i++) {
      const ix = POOL[i];
      for (let t = 0; t < tN; t++) this.emit(ix, -1, tgt[t], K_PLACE, -1);
    }
  }

  // The piece a Pillbug threw on the previous turn. The rulebook's "any piece
  // moved by the Pillbug may not be moved at all on the next player's turn" is
  // one turn of paralysis, and it is the only state in the game that is invisible
  // on the board -- hence the badge the interface draws from this.
  stunnedIx() {
    const ix = this._lastMovedIx;
    return ix >= 0 && this._lastActorIx !== ix ? ix : -1;
  }

  stunnedId() {
    const ix = this.stunnedIx();
    return ix < 0 ? null : this.pId[ix];
  }

  genMovements() {
    if (this.over) return;
    const me = this.turn === 'w' ? 0 : 1;
    if (this.qcell[me] < 0) return;
    const stunned = this.stunnedIx();
    const n = this.occCount;
    for (let i = 0; i < n; i++) {
      const cid = this.occ[i];
      const h = this.h[cid];
      const ix = this.tile[cid * MAXHEIGHT + h - 1] - 1;
      if (this.pColor[ix] !== me) continue; // only the top tile of a stack can move
      // A piece a Pillbug threw (actor != moved) is stunned on the next turn.
      if (ix === stunned) continue;
      switch (this.pBug[ix]) {
        case 0: this.queenMoves(ix, cid, h - 1); break;
        case 1: this.spiderMoves(ix, cid, h - 1); break;
        case 2: this.beetleMoves(ix, cid, h - 1); break;
        case 3: this.hopperMoves(ix, cid, h - 1); break;
        case 4: this.antMoves(ix, cid, h - 1); break;
        case 5: this.mosquitoMoves(ix, cid, h - 1); break;
        case 6: this.ladybugMoves(ix, cid, h - 1); break;
        case 7: this.pillbugMoves(ix, cid, h - 1); break;
        default: break;
      }
    }
  }

  queenMoves(ix, cid, h) {
    if (h > 0 || this.isPinnedAt(cid)) return;
    const base = cid * 6;
    for (let d = 0; d < 6; d++) {
      const nb = NBR[base + d];
      if (nb < 0) continue;
      if (this.canSlideAt(cid, nb)) this.emit(ix, cid, nb, K_MOVE, -1);
    }
  }

  spiderMoves(ix, cid, h) {
    if (h > 0 || this.isPinnedAt(cid)) return;
    SPATH[0] = cid;
    this.spiderWalk(ix, cid, cid, 0);
  }

  spiderWalk(ix, from, cur, depth) {
    if (depth === 3) { this.emit(ix, from, cur, K_MOVE, -1); return; }
    const base = cur * 6;
    for (let d = 0; d < 6; d++) {
      const nb = NBR[base + d];
      if (nb < 0 || !this.canSlideAt(cur, nb, from)) continue;
      let seen = false;
      for (let i = 0; i <= depth; i++) if (SPATH[i] === nb) { seen = true; break; }
      if (seen) continue;
      SPATH[depth + 1] = nb;
      this.spiderWalk(ix, from, nb, depth + 1);
    }
  }

  antMoves(ix, cid, h) {
    if (h > 0 || this.isPinnedAt(cid)) return;
    const gen = nextStamp();
    STAMP[cid] = gen;
    QUEUE[0] = cid;
    let head = 0;
    let tail = 1;
    while (head < tail) {
      const cur = QUEUE[head++];
      const base = cur * 6;
      for (let d = 0; d < 6; d++) {
        const nb = NBR[base + d];
        if (nb < 0 || STAMP[nb] === gen || !this.canSlideAt(cur, nb, cid)) continue;
        STAMP[nb] = gen;
        QUEUE[tail++] = nb;
        this.emit(ix, cid, nb, K_MOVE, -1);
      }
    }
  }

  hopperMoves(ix, cid, h) {
    // The One Hive Rule binds hoppers too: it may not jump out of a bridge.
    if (h > 0 || this.isPinnedAt(cid)) return;
    for (let d = 0; d < 6; d++) {
      let cur = cid;
      let jumped = 0;
      let nx = NBR[cur * 6 + d];
      while (nx >= 0 && this.h[nx] > 0) { jumped++; cur = nx; nx = NBR[cur * 6 + d]; }
      if (jumped > 0 && nx >= 0) this.emit(ix, cid, nx, K_JUMP, -1);
    }
  }

  // The Beetle gate (BGG FAQ): a Beetle may not pass between two cells when
  // both side cells are taller than the level it stands on and the cell it
  // enters. `below` is that level; the carry uses it too, from the Pillbug's
  // back. Returns true when the move is blocked.
  beetleGate(a, b, below) {
    const dest = this.h[b];
    const base = a * 6;
    let shared = 0;
    for (let d = 0; d < 6; d++) {
      const s = NBR[base + d];
      if (s < 0 || distIds(s, b) !== 1) continue;
      shared++;
      const sh = this.h[s];
      if (!(sh > below && sh > dest)) return false;
    }
    return shared > 0;
  }

  beetleMoves(ix, cid, h) {
    const onTop = h > 0;
    if (!onTop && this.isPinnedAt(cid)) return;
    const base = cid * 6;
    for (let d = 0; d < 6; d++) {
      const nb = NBR[base + d];
      if (nb < 0) continue;
      if (this.h[nb] > 0) {
        // Climbing onto an adjacent stack (from the ground or from the top).
        if (!this.beetleGate(cid, nb, h)) this.emit(ix, cid, nb, K_CLIMB, -1);
      } else if (onTop) {
        // Stepping down from the top onto an empty ground cell.
        if (!this.beetleGate(cid, nb, h)) this.emit(ix, cid, nb, K_MOVE, -1);
      } else if (this.canSlideAt(cid, nb)) {
        this.emit(ix, cid, nb, K_MOVE, -1);
      }
    }
  }

  // Mosquito: copies the power of any adjacent bug (never through another
  // Mosquito). On top of the hive it is a Beetle and nothing else.
  //
  // The copies are dispatched in neighbour-scan order, not in bug order: two
  // different powers can reach the same cell, `legalMoves` keeps whichever
  // comes first, and the kind it keeps is what the log prints and what the
  // history table in `ai.js` is indexed by. Scan order keeps that tie broken the
  // same way for the same position instead of depending on bug numbering.
  mosquitoMoves(ix, cid, h) {
    if (h > 0) { this.beetleMoves(ix, cid, h); return; }
    let bits = 0;
    const base = cid * 6;
    for (let d = 0; d < 6; d++) {
      const nb = NBR[base + d];
      if (nb < 0) continue;
      const t = this.topIx(nb);
      if (t < 0) continue;
      const b = this.pBug[t];
      if (b === BM || (bits & (1 << b))) continue;
      bits |= 1 << b;
      switch (b) {
        case 0: this.queenMoves(ix, cid, h); break;
        case 1: this.spiderMoves(ix, cid, h); break;
        case 2: this.beetleMoves(ix, cid, h); break;
        case 3: this.hopperMoves(ix, cid, h); break;
        case 4: this.antMoves(ix, cid, h); break;
        case 6: this.ladybugMoves(ix, cid, h); break;
        case 7: this.pillbugMoves(ix, cid, h); break;
        default: break;
      }
    }
  }

  // Ladybug: two spaces across the top of the hive, then one step down.
  ladybugMoves(ix, cid, h) {
    if (h > 0 || this.isPinnedAt(cid)) return;
    const b0 = cid * 6;
    for (let d1 = 0; d1 < 6; d1++) {
      const c1 = NBR[b0 + d1];
      if (c1 < 0 || this.h[c1] === 0) continue;
      if (this.beetleGate(cid, c1, h)) continue;
      const b1 = c1 * 6;
      for (let d2 = 0; d2 < 6; d2++) {
        const c2 = NBR[b1 + d2];
        if (c2 < 0 || c2 === cid || this.h[c2] === 0) continue;
        if (this.beetleGate(c1, c2, this.h[c1])) continue;
        const b2 = c2 * 6;
        for (let d3 = 0; d3 < 6; d3++) {
          const c3 = NBR[b2 + d3];
          if (c3 < 0 || this.h[c3] > 0) continue;
          if (this.beetleGate(c2, c3, this.h[c2])) continue;
          this.emit(ix, cid, c3, K_MOVE, -1);
        }
      }
    }
  }

  // Pillbug: moves like the Queen, or picks up a neighbour and sets it down on
  // another cell beside itself. `id` is the piece that actually travels and
  // `by` is the Pillbug, so the log and the UI can tell them apart.
  pillbugMoves(ix, cid, h) {
    // Only a Pillbug standing alone on the ground has the ability at all: not
    // one that is itself on a stack (`h > 0`), and not one with a bug stacked
    // on top of it (`height > 1` means the mover is buried).
    if (h > 0 || this.h[cid] > 1) return;
    this.queenMoves(ix, cid, h);
    // A Pillbug that was itself moved on the last turn may not carry now.
    if (this._lastMovedIx === ix) return;
    const base = cid * 6;
    for (let d = 0; d < 6; d++) {
      const nk = NBR[base + d];
      // Only a single piece standing on the ground can be lifted. A tower --
      // anything with a piece on top of it, including the top piece itself --
      // is not a candidate: the Pillbug picks a bug off the table, it does not
      // take the hive apart.
      if (nk < 0 || this.h[nk] !== 1) continue;
      const carriedIx = this.tile[nk * MAXHEIGHT] - 1;
      // ...and it may not carry the piece that moved on the last turn.
      if (carriedIx === this._lastMovedIx) continue;
      if (this.isPinnedAt(nk)) continue; // the lifted tile may not split the hive
      const below = this.h[cid];
      for (let e = 0; e < 6; e++) {
        const to = NBR[base + e];
        if (to < 0 || to === nk || this.h[to] > 0) continue;
        if (this.beetleGate(cid, to, below)) continue; // no lift over a beetle gate
        this.emit(carriedIx, nk, to, K_CARRY, ix);
      }
    }
  }

  // The interface's question rather than the rules': this tile cannot be thrown
  // right now, but would it be if it had not just been played? That one
  // restriction leaves no mark on the board — the tile looks exactly like one
  // the Pillbug may pick up — so the player clicks it and gets silence, which
  // reads as a broken Pillbug. Everything else that stops a throw is visible
  // (a tower, the one-hive rule, no free cell beside the Pillbug, a Pillbug that
  // has just moved) and returns false here.
  //
  // Two narrowings worth stating, because both are easy to get wrong:
  // the Pillbug has to belong to the side to move (a tile beside its OWN
  // Pillbug is not protected by anything, and that Pillbug's own throw is the
  // opponent's problem on the opponent's turn), and the side to move has to have
  // its Queen down -- before that it may only place, so no throw is owed.
  carryBlockedByLastPlay(id) {
    const me = this.turn === 'w' ? 0 : 1;
    if (this.qcell[me] < 0) return false;
    const ix = this.ixOf.get(id);
    if (ix === undefined || ix !== this._lastMovedIx) return false;
    const nk = this.pcell[ix];
    if (nk < 0 || this.h[nk] !== 1 || this.isPinnedAt(nk)) return false;
    for (let d = 0; d < 6; d++) {
      const pc = NBR[nk * 6 + d];
      if (pc < 0) continue;
      const pi = this.topIx(pc);
      // A Mosquito copying the Pillbug is deliberately not offered the hint:
      // the copy is the one part of the ability a player cannot read off the
      // board, and guessing at it would explain a move that may not exist.
      if (pi < 0 || this.pColor[pi] !== me || this.pBug[pi] !== 7) continue;
      if (this.h[pc] > 1 || pi === this._lastMovedIx) continue;
      const below = this.h[pc];
      for (let e = 0; e < 6; e++) {
        const to = NBR[pc * 6 + e];
        if (to < 0 || to === nk || this.h[to] > 0) continue;
        if (this.beetleGate(pc, to, below)) continue;
        return true;
      }
    }
    return false;
  }

  movesFor(id) {
    const here = this.cellOf(id);
    return this.legalMoves().filter((m) => {
      if (m.by === id) return true; // a Pillbug moving somebody else
      if (m.id !== id) return false;
      return (m.from || null) === (here ? here.key : null);
    });
  }

  // ---------- applying moves ----------
  // ---------- applying moves ----------

  // The object-shaped entry point: the interface, the move log and the root of
  // the search. `trusted` skips re-validating the move against a fresh
  // legalMoves() call -- only for the search, which just generated that list.
  apply(move, trusted = false) {
    if (this.over) throw new Error('The game is over.');
    let m = move;
    if (!trusted) {
      m = this.legalMoves().find(
        (x) => x.id === move.id && x.to === move.to && (x.from || null) === (move.from || null),
      );
      if (!m) throw new Error('Illegal move: ' + JSON.stringify(move));
    }
    const ix = m.ix !== undefined ? m.ix : this.ixOf.get(m.id);
    const fromId = m.fromId !== undefined ? m.fromId : (m.from ? idOfKey(m.from) : -1);
    const toId = m.toId !== undefined ? m.toId : idOfKey(m.to);
    const kind = typeof m.kind === 'number' ? m.kind : KIND_CODE[m.kind];
    const byIx = m.by === undefined ? -1 : (typeof m.by === 'number' ? m.by : this.ixOf.get(m.by));
    this.applyCore(ix, fromId, toId, kind, byIx, trusted);
    return m;
  }

  // The search's entry point: a move straight out of the arena.
  applyAt(i, trusted = true) {
    this.applyCore(
      this.mvIx[i], this.mvFrom[i], this.mvTo[i], this.mvKind[i], this.mvBy[i], trusted,
    );
  }

  applyCore(ix, fromId, toId, kind, byIx, trusted) {
    // The undo record: the few integers that put the tile back where it was.
    this.history.push({
      f: fromId,
      fPos: fromId >= 0 ? this.occPos[fromId] : -1,
      t: toId,
      ix,
      turn: this.turn,
      ply: this.ply,
      over: this.over,
      lm: this._lastMove,
      lmi: this._lastMovedIx,
      la: this._lastActorIx,
      logLen: this.log.length,
    });

    if (fromId >= 0) this.popAt(fromId);
    this.pushAt(toId, ix);

    const actorIx = byIx >= 0 ? byIx : ix;
    this._lastMovedIx = ix;
    this._lastActorIx = actorIx;
    if (trusted) {
      // The search never reads `lastMove`, and building its strings per node
      // would be the single most expensive line in the search.
      this._lastMove = null;
    } else {
      this._lastMove = { actor: this.pId[actorIx], moved: this.pId[ix] };
      const piece = this.pieces.get(this.pId[ix]);
      const actor = this.pieces.get(this.pId[actorIx]);
      const who = actor.color === 'w' ? 'White' : 'Black';
      const text = kind === K_CARRY
        ? `${who} Pillbug (${this.pId[actorIx]}) carries ${BUG_NAMES[piece.bug]} (${piece.id})`
        : `${who} ${fromId >= 0 ? 'moves' : 'plays'} ${BUG_NAMES[piece.bug]} (${piece.id})`;
      this.log.push({
        ply: this.ply,
        color: actor.color,
        mul: KIND_NAME[kind],
        text,
        from: fromId < 0 ? null : keyOfId(fromId),
        to: keyOfId(toId),
      });
    }

    this.checkEnd();
    this.advanceTurn(trusted);
    // This position joins the line history. If it is the third occurrence of the
    // same position on that line, the game is drawn -- in the live game as a
    // banner, and in the search as a node worth zero, which is what stops the
    // engine from walking into a repetition it could have avoided (or, on the
    // other side, from believing a line it cannot win is a win).
    this.pushPos();
    if (!this.over && this.repCount() >= 3) {
      this.over = { winner: 'draw', reason: 'Threefold repetition.' };
    }
  }

  // `lastMove` is the shape the UI and `nullTurn` speak; the rules use the two
  // integer fields, so a trusted apply can skip the object entirely.
  get lastMove() { return this._lastMove; }

  set lastMove(v) {
    this._lastMove = v || null;
    if (!v || !v.moved) {
      this._lastMovedIx = -1;
      this._lastActorIx = -1;
      return;
    }
    const ix = this.ixOf.get(v.moved);
    this._lastMovedIx = ix === undefined ? -1 : ix;
    const a = v.actor ? this.ixOf.get(v.actor) : undefined;
    this._lastActorIx = a === undefined ? this._lastMovedIx : a;
  }

  // `trusted` skips the "no legal move, so pass" probe: the search treats an
  // empty move list as a dead position itself, and cannot afford the scan.
  advanceTurn(trusted = false) {
    this.turn = this.turn === 'w' ? 'b' : 'w';
    if (this.turn === 'w') this.ply++;
    if (this.over || trusted) return;
    if (this.legalMoves().length === 0) {
      this.log.push({
        ply: this.ply,
        color: this.turn,
        text: `${this.turn === 'w' ? 'White' : 'Black'} has no legal move and passes`,
      });
      // A pass moves no piece, so nothing is "the piece that just moved" when
      // the turn comes back: both Pillbug guards read these fields, and a pass
      // that left them behind would forbid a throw nobody forbade. This is what
      // the reference engine does on `pass` (`board.last_moved = None`).
      this._lastMovedIx = -1;
      this._lastActorIx = -1;
      this._lastMove = null;
      this.turn = this.turn === 'w' ? 'b' : 'w';
      if (this.turn === 'w') this.ply++;
      if (this.legalMoves().length === 0) {
        this.over = { winner: 'draw', reason: 'Neither side can move.' };
      }
    }
  }

  surrounded(cid) {
    const base = cid * 6;
    for (let d = 0; d < 6; d++) {
      const nb = NBR[base + d];
      if (nb < 0 || this.h[nb] === 0) return false;
    }
    return true;
  }

  checkEnd() {
    const wQ = this.qcell[0];
    const bQ = this.qcell[1];
    const wDead = wQ >= 0 && this.surrounded(wQ);
    const bDead = bQ >= 0 && this.surrounded(bQ);
    if (!wDead && !bDead) return;
    if (wDead && bDead) this.over = { winner: 'draw', reason: 'Both Queens surrounded.' };
    else this.over = { winner: wDead ? 'b' : 'w', reason: 'Queen surrounded.' };
  }

  // ---------- snapshots (undo / bot search) ----------

  snapshot() {
    const cells = [];
    for (let i = 0; i < this.occCount; i++) {
      const cid = this.occ[i];
      const n = this.h[cid];
      const base = cid * MAXHEIGHT;
      const ids = new Array(n);
      for (let j = 0; j < n; j++) ids[j] = this.pId[this.tile[base + j] - 1];
      cells.push([keyOfId(cid), ids]);
    }
    // The line history travels with the board. The search worker owns its own
    // Hive and only the repetition rule needs more than the position in front
    // of it: a line that repeats a position from *before* the search began is
    // still a draw, and without this the worker would score it as a win. An
    // older snapshot has no `hashes`, and `restore` starts the line there.
    const hashes = new Array(this.hsN);
    for (let i = 0; i < this.hsN; i++) hashes[i] = [this.hsLo[i], this.hsHi[i]];
    return {
      cells,
      turn: this.turn,
      ply: this.ply,
      over: this.over ? { ...this.over } : null,
      lastMove: this._lastMove ? { ...this._lastMove } : null,
      logLen: this.log.length,
      hashes,
    };
  }

  restore(snap) {
    this.clearBoard();
    this.history.length = 0;
    this.turn = snap.turn;
    this.ply = snap.ply;
    this.over = snap.over ? { ...snap.over } : null;
    this.lastMove = snap.lastMove ? { ...snap.lastMove } : null;
    for (let i = 0; i < snap.cells.length; i++) {
      const k = snap.cells[i][0];
      const ids = snap.cells[i][1];
      const cid = idOfKey(k);
      if (cid < 0) throw new Error('Cell off the board: ' + k);
      for (let j = 0; j < ids.length; j++) {
        const ix = this.ixOf.get(ids[j]);
        if (ix === undefined) throw new Error('Unknown piece: ' + ids[j]);
        this.pushAt(cid, ix);
      }
    }
    // The log itself is not part of the snapshot: the caller that owns it
    // (the page) keeps it, and only its length travels.
    this.log.length = snap.logLen;
    // The hash is rebuilt once, here: this is the cold path (a worker's board,
    // a clone, an undo across a snapshot). `pushAt` XORed the tiles in as they
    // went back on the board; the side to move and the last-moved piece are
    // folded in by the accessors. If the snapshot carries the line history and
    // its last entry really is this position, keep it, so the repetition rule
    // still sees the whole game; otherwise the line starts at this position.
    this.hsN = 0;
    const carried = snap.hashes;
    if (Array.isArray(carried) && carried.length) {
      const last = carried[carried.length - 1];
      if (Array.isArray(last) && last[0] === this.hashLo() && last[1] === this.hashHi()) {
        for (let i = 0; i < carried.length; i++) {
          const n = this.hsN;
          if (n === this.hsLo.length) {
            const lo = new Int32Array(n * 2);
            lo.set(this.hsLo);
            this.hsLo = lo;
            const hi = new Int32Array(n * 2);
            hi.set(this.hsHi);
            this.hsHi = hi;
          }
          this.hsLo[n] = carried[i][0] | 0;
          this.hsHi[n] = carried[i][1] | 0;
          this.hsN = n + 1;
        }
      }
    }
    if (this.hsN === 0) this.pushPos();
  }

  // Put the board back the way it was before the last `apply`.
  undo() {
    const r = this.history.pop();
    if (!r) return false;
    this.popAt(r.t);
    if (r.f >= 0) this.pushAt(r.f, r.ix, r.fPos);
    this.turn = r.turn;
    this.ply = r.ply;
    this.over = r.over;
    this._lastMove = r.lm;
    this._lastMovedIx = r.lmi;
    this._lastActorIx = r.la;
    this.log.length = r.logLen;
    // Drop the position the undone move created. The board, the turn and the
    // last-moved piece were all restored above, so the entry now on top of the
    // line history is this position again.
    if (this.hsN > 1) this.hsN--;
    this.invalidate();
    return true;
  }

  clone() {
    const c = new Hive({ tournamentRule: this.tournamentRule, expansions: this.expansions });
    c.restore(this.snapshot());
    return c;
  }
}
