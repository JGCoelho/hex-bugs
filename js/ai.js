// Opponent: negamax with alpha-beta, in the shape of a small chess engine
// (sunfish, Mzinga's AI): static move values for ordering, killer moves,
// iterative deepening with aspiration windows, null-window re-searches.
//
// The branching factor is the problem, not the depth: mid-game Hive offers
// 60-150 moves. Nothing is ever *deleted* from a move list, though -- an engine
// that drops candidates cannot notice that the one it dropped was the only move
// that survived, because nothing fails high and nothing gets re-searched. Every
// real engine is full-width and buys its speed back with reductions. So every
// node keeps its whole move list and pays for it with:
//   - placements of identical bugs are merged (wS1 and wS2 on 0,0 are the same
//     position to the evaluator), and in the first few moves so are moves that
//     are rotations or reflections of each other (see sym.js),
//   - late moves are searched a ply or two shallower (LMR) unless they beat
//     alpha, in which case they are re-searched at full depth,
//   - quiet moves past the width allowance are skipped -- but never a move that
//     touches a Queen, and never while a Queen is two sides from death,
//   - a null move proves most "nothing to gain here" nodes, guarded by a static
//     eval precondition and by the same Queen-danger test,
//   - killers and a per-move history table reorder cut nodes on the next visit.
import { NBR, distIds, MAXHEIGHT } from './hex.js';
import { dedupeSymmetries, orbitMembers, SYM_TILES } from './sym.js';
import { KIND_CODE } from './rules.js';

export const WIN = 1e6;

// Centipawns. The queen terms dominate; structure and mobility break ties.
// The key change from the naive version: queen danger is *nonlinear* — closing
// the 5th side of a queen is worth far more than closing the 1st — and a
// Beetle standing on the queen is treated as its own, near-decisive event.
export const W = {
  queenInHand: 320,  // my queen is still in reserve with 3 tiles out

  // Queen pressure, by distance of MY pieces to the ENEMY queen (and vice
  // versa). Distance 1 = closing the surround (and blocking her step);
  // distance 2 = the setup from which a surround is built. These dominate
  // everything else, because surrounding is the only way to win.
  //
  // `attackAdjacent` and `defendAdjacent` only ever enter the score added
  // together (my piece beside her queen = her piece beside mine, seen from the
  // other side), so raising both is what makes the bot *aggressive* rather than
  // merely careful: queen contact outweighs shuffling pieces and material.
  attackAdjacent: 112, // each of my pieces sitting beside the enemy queen
  attackNear: 40,      // each of my pieces two hexes from the enemy queen
  defendAdjacent: 112, // each enemy piece beside MY queen (mirror of above)

  beetleOnQueen: 520, // a Beetle standing on my queen (near-decisive)
  queenCantMove: 120, // covered OR articulation point: no legal step, at most once

  // A pinned enemy Queen cannot step out of the surround, so every tempo spent
  // closing her sides is permanent. These two are the aggressive terms: they
  // reward building a hive that traps her, not just standing next to her.
  enemyPinned: 80,      // the enemy queen is an articulation point
  adjacentToPinned: 46, // my tile touching the pinned enemy queen (steps toward surround)
  pinOwn: 20,           // flat: my queen is pinned (my own tile in the loop is punished too)

  // Pinning an enemy piece freezes it where it stands, and what it costs the
  // opponent depends on the bug: an ant can reach any cell on the board, so
  // losing it hurts most; the queen aside, everything else is worth less.
  pinAnt: 34,
  pinOther: 14,

  material: 8,       // each board tile more than the opponent (tempo/control)
  mobilePiece: 6,    // each of my pieces with at least one legal move
  stuckPiece: 16,    // each of my pieces that cannot move at all
  stackEnemy: 30,    // my Beetle on top of an enemy tile
  stackOwn: 9,       // ...or on top of my own
  stackDepth: 4,     // per level of height
  spawn: 3,          // base value of one placement cell
  spawnCap: 6,
};

// The weights actually used by the evaluator. `search` swaps in a candidate set
// (for the evolutionary tuner) and restores the default `W` on the way out;
// plain `evaluate` calls outside a search always see the default.
let EW = W;

const other = (c) => (c === 'w' ? 'b' : 'w');

// Count the pieces of colour `by` (0 = white, 1 = black) at hex distance 1 and
// 2 from a cell. This is the single most important signal in Hive: distance-1
// pieces are closing the surround (and blocking the queen's step), distance-2
// pieces are the setup from which a surround is built. The old eval only counted
// *occupied* neighbours (either colour) and ignored distance 2 entirely, so the
// search — which can never see the whole surround sequence at its beam-pruned
// depth — had no gradient to follow and just wandered.
//
// Returns `adj * 32 + two` packed: the caller unpacks it, so a leaf that asks
// this four times allocates nothing. `two` is at most 22, so 32 is enough room.
const RING = new Int32Array(6);
function proximity(g, cid, by) {
  const h = g.h;
  const base = cid * 6;
  let adj = 0;
  for (let d = 0; d < 6; d++) {
    const nb = NBR[base + d];
    RING[d] = nb;
    if (nb >= 0 && h[nb] > 0 && g.pColor[g.topIx(nb)] === by) adj++;
  }
  let two = 0;
  for (let d = 0; d < 6; d++) {
    const nb = RING[d];
    if (nb < 0) continue;
    const b2 = nb * 6;
    for (let e = 0; e < 6; e++) {
      const fk = NBR[b2 + e];
      if (fk < 0 || fk === cid) continue;
      let ring = false;
      for (let z = 0; z < 6; z++) if (RING[z] === fk) { ring = true; break; }
      if (ring) continue;
      if (h[fk] > 0 && g.pColor[g.topIx(fk)] === by) two++;
    }
  }
  return adj * 32 + two;
}

// Does a top-level tile have at least one legal move? Cheap and direction-
// agnostic enough for an eval: the One-Hive pin is the dominant blocker, and
// that needs no exhaustive scan to detect. `bug` is the bug index, G = 3.
function pieceCanMove(g, cid, bug) {
  if (g.isPinnedAt(cid)) return false;
  const base = cid * 6;
  if (bug === 3) {
    // A grasshopper jumps over at least one contiguous tile, so it can move
    // exactly when some neighbour is occupied (the far side can never be so
    // blocked that the whole line is full — and if it were, that is still a
    // "reachable" configuration the search would have caught).
    for (let d = 0; d < 6; d++) {
      const nb = NBR[base + d];
      if (nb >= 0 && g.h[nb] > 0) return true;
    }
    return false;
  }
  for (let d = 0; d < 6; d++) {
    const nb = NBR[base + d];
    if (nb < 0 || g.h[nb] > 0) continue;
    if (g.canSlideAt(cid, nb)) return true;
  }
  return false;
}

// Everything that is good for one colour, ignoring the opponent's own terms.
// evaluate() subtracts the two, so the score is symmetric by construction.
// `c` is the colour index (0 = white, 1 = black) and every board question is
// an array read on the typed-array board.
function terms(g, c) {
  const e = c ^ 1;
  const h = g.h;
  const pColor = g.pColor;
  let s = 0;

  // ---- my queen's safety ----
  const qk = g.qcell[c];
  if (qk >= 0) {
    const p = proximity(g, qk, e); // enemy pieces near MY queen
    s -= EW.defendAdjacent * (p >> 5) + EW.attackNear * (p & 31);
    if (g.pBug[g.topIx(qk)] !== 0) s -= EW.beetleOnQueen;
    else if (g.isPinnedAt(qk)) s -= EW.queenCantMove + EW.pinOwn;
    else if (!pieceCanMove(g, qk, 0)) s -= EW.queenCantMove;
  } else {
    const out = g.pcount[c];
    if (out >= 3) s -= EW.queenInHand * 2; // the fourth turn must be the Queen
    else if (out === 2) s -= EW.queenInHand;
    else s -= 40;
  }

  // ---- pressure on the enemy queen ----
  const ek = g.qcell[e];
  if (ek >= 0) {
    const p = proximity(g, ek, c); // my pieces near the enemy queen
    s += EW.attackAdjacent * (p >> 5) + EW.attackNear * (p & 31);
    if (g.pBug[g.topIx(ek)] !== 0) s += EW.beetleOnQueen;
    if (g.isPinnedAt(ek)) {
      // The pinned queen cannot undo the surround; every one of my tiles that
      // already touches her is a permanent step toward the win.
      s += EW.enemyPinned;
      const base = ek * 6;
      for (let d = 0; d < 6; d++) {
        const nb = NBR[base + d];
        if (nb >= 0 && h[nb] > 0 && pColor[g.topIx(nb)] === c) s += EW.adjacentToPinned;
      }
    }
  }

  // ---- pieces: material, stacks, mobility, how stuck the enemy is ----
  const n = g.occCount;
  const occ = g.occ;
  const tile = g.tile;
  for (let i = 0; i < n; i++) {
    const cid = occ[i];
    const hh = h[cid];
    const base = cid * MAXHEIGHT;
    const top = tile[base + hh - 1] - 1;
    if (pColor[top] === c) {
      if (g.pBug[top] !== 0 && !g.isPinnedAt(cid)) {
        s += pieceCanMove(g, cid, g.pBug[top]) ? EW.mobilePiece : -EW.stuckPiece;
      }
      if (hh > 1) {
        s += pColor[tile[base] - 1] === c ? EW.stackOwn : EW.stackEnemy;
        s += EW.stackDepth * (hh - 2);
      }
    } else {
      // Their ground piece on top: if its cell is an articulation point it is
      // frozen where it stands. Only height 1 counts -- a stacked Beetle may
      // always climb off, so it is not pinned by anything.
      if (hh === 1 && g.pBug[top] !== 0 && g.isPinnedAt(cid)) {
        s += g.pBug[top] === 4 ? EW.pinAnt : EW.pinOther;
      }
      if (hh > 1 && pColor[tile[base] - 1] === c) {
        // My tile buried under theirs: it is frozen and cannot be defended.
        s -= EW.stackEnemy / 2;
      }
    }
  }
  s += EW.material * (g.pcount[c] - g.pcount[e]);

  // ---- placement ----
  s += EW.spawn * Math.min(g.placementTargetCount(c === 0 ? 'w' : 'b'), EW.spawnCap);
  return s;
}

export function evaluate(g, me) {
  if (g.over) {
    if (g.over.winner === me) return WIN;
    return g.over.winner === 'draw' ? 0 : -WIN;
  }
  const c = me === 'w' ? 0 : 1;
  return terms(g, c) - terms(g, c ^ 1);
}

// Every score here is centipawns from the side to move. The HUD's eval bar reads
// from White's side, so it has to be converted rather than negated blindly:
// passing the wrong side in flips the bar instead of moving it.
export function whiteCp(cp, mover) {
  return mover === 'w' ? cp : -cp;
}

// What the eval bar shows for a finished search: the score of the position the
// chosen move leads to, from White's side, and how deep that score goes.
//
// `result.score` is the mover's score for the move it picked, so the child is
// worth the negation of it to the side that moves next — which is why `turn`
// has to be the turn *after* the move, not before it. The child was searched one
// ply shallower than the root, so the depth is reduced by one.
export function whiteScoreOfChild(result, turn) {
  return {
    // `|| 0` normalises -0, which would otherwise print as "-0".
    cp: whiteCp(-result.score, turn) || 0,
    depth: Math.max(1, result.depth - 1),
  };
}

// ---------- move ordering ----------
// Identical bugs are interchangeable: wS1 and wS2 on the same cell are the same
// position to the evaluator, so only one of them has to be searched. The key is
// an integer (bug index and destination), so deduping costs no string per move.
const DUPES = [1, 2, 2, 3, 3, 1, 1, 1]; // by bug index: Q S B G A M L P
function dedupe(g, moves) {
  const seen = new Set();
  const out = [];
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    if (m.kind === 'place') {
      const bug = g.pBug[m.ix];
      if (DUPES[bug] > 1) {
        const k = bug * 4096 + m.toId;
        if (seen.has(k)) continue;
        seen.add(k);
      }
    }
    out.push(m);
  }
  return out;
}

// A move that fills the last free side of the enemy Queen wins immediately; it
// is checked at every node so the beam can never cut a mate.
//
// Filling the gap is necessary but NOT sufficient. A move that starts on
// another side of the same Queen opens that side as it closes the gap, so the
// count stays at five and nothing happens. The engine used to treat any move
// whose destination was the gap as a win, which made it announce a forced win
// ("score 1000000") and then play an ant out of the surrounding ring -- and,
// symmetrically, made it believe the opponent had mates that they did not have.
export function mateInOne(g, moves) {
  const turn = g.turn === 'w' ? 0 : 1;
  const ek = g.qcell[turn ^ 1];
  if (ek < 0) return null;
  const base = ek * 6;
  let gap = -1;
  for (let d = 0; d < 6; d++) {
    const nb = NBR[base + d];
    if (nb < 0) return null; // a Queen on the grid edge: not a mate, ever
    if (g.h[nb] > 0) continue;
    if (gap >= 0) return null; // more than one side open: not a mate
    gap = nb;
  }
  if (gap < 0) return null;
  // Filling the enemy's last side can fill MY last side at the same time, and
  // then the game ends as a draw (or a loss), not a win. The engine used to
  // take that as a win -- the discarding ranks printed a score of 1000000 for a
  // move that ended the game 0-0.
  const mq = g.qcell[turn];
  const own = mq >= 0 && openSides(g, mq) === 1 ? mq : -1;
  for (let i = 0; i < moves.length; i++) {
    const m = moves[i];
    if (m.toId !== gap) continue;
    // It only wins if the piece does not come from one of the other five
    // sides, or if the stack it leaves behind keeps that cell occupied.
    if (m.fromId >= 0 && distIds(m.fromId, ek) === 1 && g.h[m.fromId] === 1) continue;
    if (own >= 0 && distIds(m.toId, own) === 1) continue;
    return m;
  }
  return null;
}

// "One move from being surrounded" is the top danger in Hive, but it is a
// *threat*, not a mate: two sides open, the enemy can close one next turn.
// These moves must survive the beam even when their static score is average.
// Returns a Set of moves that either (a) close a side of a 2-open enemy queen,
// or (b) open a side of my own 2-open queen. Cheap: it only scans the queen's
// neighbourhood, never the whole board.
// How many of the six sides of the Queen's cell are still empty. 1 means the
// opponent wins on their next move; 2 means the next tempo decides the game.
function openSides(g, cid) {
  if (cid < 0) return 6;
  const base = cid * 6;
  let n = 0;
  for (let d = 0; d < 6; d++) {
    const nb = NBR[base + d];
    if (nb < 0 || g.h[nb] === 0) n++;
  }
  return n;
}
// ---------- search ----------

// Width allowance per remaining depth for *quiet* moves. This is no longer a
// beam: a move is never discarded because of its rank (see `isLoud` and the
// root loop) -- only moves that cannot touch either Queen are skipped, and
// only when no Queen is close to being surrounded.
const BEAM = [0, 18, 14, 11, 9, 7, 6, 5, 5, 4, 4];
const ASPIRATION = 60;  // root window around the previous iteration's score


// Ordered move indices for the node being searched, and the scratch for the
// merge sort. One range per ply is alive at a time and released when the node
// returns, so the search never allocates a sort list.
const ORD = new Int32Array(16384);
const ORD_TMP = new Int32Array(16384);

// A move as one integer, for killer comparisons: origin, destination, piece.
const packMove = (g, i) => ((g.mvFrom[i] + 1) * 4096 + g.mvTo[i]) * 32 + g.mvIx[i];

// ---------- transposition table ----------
//
// The search reaches the same position by more than one road: the root's
// finalist re-search revisits what the last iteration just searched, a line that
// differs only in a move order that ends with the same piece lands on the same
// key, and two identical bugs are interchangeable. Without a table the search
// pays for that position again every time -- the numbers are in the README -- so
// this is a straight, lossless win: nothing is pruned, the table only avoids
// *recomputing* what was already computed.
//
// Note that a plain swapped pair is *not* a transposition here: the key includes
// the piece that moved last (see the Zobrist note in rules.js), which is what the
// Pillbug rule needs, so "A then B" and "B then A" are different positions. That
// is why the hit rate is modest by chess standards.
//
// Direct-mapped, 2^18 entries, both hash halves stored and compared (one 32-bit
// half collides about twice over a search of this size, and a collision here is
// a wrong score, not a slow search). Entries carry the depth they were searched
// to, the bound kind, the packed best move (so a re-visit starts with the move
// that was best last time) and a generation stamp, so a position from an old
// search is replaced instead of being trusted forever.
const TT_BITS = 18;
const TT_SIZE = 1 << TT_BITS;
const TT_MASK = TT_SIZE - 1;
const TT_LO = new Int32Array(TT_SIZE);
const TT_HI = new Int32Array(TT_SIZE);
const TT_DEP = new Int8Array(TT_SIZE);
const TT_SCORE = new Int32Array(TT_SIZE);
const TT_MOVE = new Int32Array(TT_SIZE).fill(-1);
const TT_BOUND = new Uint8Array(TT_SIZE); // 0 = empty, else TT_EXACT/LOWER/UPPER
const TT_AGE = new Int32Array(TT_SIZE);
const TT_EXACT = 1;
const TT_LOWER = 2; // the score is at least this (a fail-high)
const TT_UPPER = 3; // the score is at most this (a fail-low)
let TT_GEN = 0;
// Scratch results of `ttProbe`, read into locals immediately and before any
// recursion, so one pair per engine is enough.
let TT_CUT = 0;      // the score that cuts this node
let TT_PMOVE = -1;   // packed best move from the entry, -1 when unknown

function ttSlot(lo, hi) { return (lo ^ Math.imul(hi, 0x9e3779b1)) & TT_MASK; }

// Forget every entry. Only the evolutionary tuner needs this: its candidates
// score the same positions with different weights, and a table filled under one
// weight set would answer for another.
export function clearTranspositionTable() { TT_BOUND.fill(0); TT_AGE.fill(0); TT_MOVE.fill(-1); }

// Probe. Returns true when the entry answers this node outright (score in
// `TT_CUT`); either way `TT_PMOVE` holds the stored move, if any, for ordering.
function ttProbe(g, depth, alpha, beta, ply) {
  TT_PMOVE = -1;
  const lo = g.hashLo();
  const hi = g.hashHi();
  const i = ttSlot(lo, hi);
  if (TT_BOUND[i] === 0 || TT_LO[i] !== lo || TT_HI[i] !== hi) return false;
  TT_PMOVE = TT_MOVE[i];
  if (TT_DEP[i] < depth) return false;
  let s = TT_SCORE[i];
  // Mate scores are stored as a distance from the *node* and read back as a
  // distance from the root: `ttStore` added this node's ply, so this has to be
  // the negation of that. Getting the sign wrong here is not subtle in the
  // result -- it reports a mate as further away the deeper the line went, and
  // in a cycle it can push a score past WIN in both directions.
  if (s > WIN - 500) s -= ply;
  else if (s < -WIN + 500) s += ply;
  const b = TT_BOUND[i];
  if (b === TT_EXACT
    || (b === TT_LOWER && s >= beta)
    || (b === TT_UPPER && s <= alpha)) {
    TT_CUT = s;
    return true;
  }
  return false;
}

function ttStore(g, depth, score, bound, moveKey, ply) {
  const lo = g.hashLo();
  const hi = g.hashHi();
  const i = ttSlot(lo, hi);
  // Replacement: an empty or matching slot always takes the entry; a different
  // position is replaced when it is from an older search or is not much deeper.
  if (TT_BOUND[i] !== 0 && (TT_LO[i] !== lo || TT_HI[i] !== hi)
    && TT_AGE[i] === TT_GEN && TT_DEP[i] > depth + 2) return;
  let s = score;
  if (s > WIN - 500) s += ply;
  else if (s < -WIN + 500) s -= ply;
  TT_LO[i] = lo;
  TT_HI[i] = hi;
  TT_DEP[i] = depth;
  TT_SCORE[i] = s;
  TT_BOUND[i] = bound;
  TT_MOVE[i] = moveKey;
  TT_AGE[i] = TT_GEN;
}

// Stable merge sort over one range of ORD, highest score first. Stability is
// not cosmetic: ties keep the generation order, which is the order the engine
// has always offered moves in, and alpha-beta's node count depends on it.
function sortRange(scores, lo, n) {
  let src = ORD;
  let dst = ORD_TMP;
  for (let width = 1; width < n; width <<= 1) {
    for (let i = lo; i < lo + n; i += width << 1) {
      const mid = Math.min(i + width, lo + n);
      const end = Math.min(i + (width << 1), lo + n);
      let a = i;
      let b = mid;
      let k = i;
      while (a < mid && b < end) {
        // `>` and not `>=`: an equal score leaves the earlier move first.
        if (scores[src[b]] > scores[src[a]]) dst[k++] = src[b++];
        else dst[k++] = src[a++];
      }
      while (a < mid) dst[k++] = src[a++];
      while (b < end) dst[k++] = src[b++];
    }
    const t = src; src = dst; dst = t;
  }
  if (src !== ORD) for (let i = lo; i < lo + n; i++) ORD[i] = src[i];
}

// A move that fills the last free side of the enemy Queen, as an arena index, or
// -1. Same reasoning as `mateInOne`, which does it for plain move objects.
function mateAt(g, at, end) {
  const turn = g.turn === 'w' ? 0 : 1;
  const ek = g.qcell[turn ^ 1];
  if (ek < 0) return -1;
  const base = ek * 6;
  let gap = -1;
  for (let d = 0; d < 6; d++) {
    const nb = NBR[base + d];
    if (nb < 0) return -1; // a Queen on the grid edge: not a mate, ever
    if (g.h[nb] > 0) continue;
    if (gap >= 0) return -1; // more than one side open: not a mate
    gap = nb;
  }
  if (gap < 0) return -1;
  const mq = g.qcell[turn];
  const own = mq >= 0 && openSides(g, mq) === 1 ? mq : -1;
  for (let i = at; i < end; i++) {
    if (g.mvTo[i] !== gap) continue;
    const from = g.mvFrom[i];
    if (from >= 0 && distIds(from, ek) === 1 && g.h[from] === 1) continue;
    if (own >= 0 && distIds(g.mvTo[i], own) === 1) continue;
    return i;
  }
  return -1;
}

// Mark the moves that answer a mate threat so the width allowance can never drop
// them: filling a side of a 2-open enemy Queen, or stepping my own Queen off a
// 2-open cell. Flags live in the arena, so this allocates nothing.
function markThreats(g, at, end) {
  const threat = g.mvThreat;
  for (let i = at; i < end; i++) threat[i] = 0;
  const turn = g.turn === 'w' ? 0 : 1;
  const ek = g.qcell[turn ^ 1];
  if (ek >= 0 && openSides(g, ek) === 2) {
    const base = ek * 6;
    for (let d = 0; d < 6; d++) {
      const nb = NBR[base + d];
      if (nb < 0 || g.h[nb] > 0) continue;
      for (let i = at; i < end; i++) if (g.mvTo[i] === nb) threat[i] = 1;
    }
  }
  const qk = g.qcell[turn];
  if (qk >= 0 && openSides(g, qk) === 2) {
    const qi = g.qix[turn];
    for (let i = at; i < end; i++) if (g.mvIx[i] === qi && g.mvKind[i] === 1) threat[i] = 1;
  }
}

// The opening is the one place where two different moves reach the same
// position (see sym.js), and it only happens with a cell or two on the board, so
// the handful of objects here costs nothing. Compacts the arena range in place.
function openingDedupe(g, at, end) {
  const objs = [];
  for (let i = at; i < end; i++) objs.push(g.moveObject(i));
  const kept = dedupeSymmetries(g, objs);
  if (kept.length === objs.length) return end;
  let n = at;
  for (let j = 0; j < kept.length; j++) {
    const m = kept[j];
    g.mvIx[n] = m.ix;
    g.mvFrom[n] = m.fromId;
    g.mvTo[n] = m.toId;
    g.mvKind[n] = KIND_CODE[m.kind];
    g.mvBy[n] = m.by === undefined ? -1 : g.ixOf.get(m.by);
    n++;
  }
  g.mvN = n;
  return n;
}

// One mutable search state per search: node count, deadline, killers per ply,
// and the history table (indexed by bug kind, so it costs no allocation).
let S = null;

function makeState(timeMs, maxNodes) {
  return {
    nodes: 0,
    abort: false,
    // Why it stopped, for the line the interface prints: a search that ended four
    // plies short of the slider is only confusing if nothing says what ended it.
    abortReason: null,
    deadline: performance.now() + timeMs,
    maxNodes,
    killers: [],
    hist: Array.from({ length: 8 }, () => [0, 0, 0, 0, 0]),
    ordN: 0,
    // How many repetition draws the search has hit so far (a node's storage
    // decision compares against the count it entered with), and the ply whose
    // key is not a real position because a null move created it.
    reps: 0,
    noTT: -1,
  };
}

// The null move: hand the turn over without moving. Hive has no zugzwang worth
// worrying about — there is nearly always a placement to make — so if the
// opponent still cannot beat beta while we "pass", the node is hopeless for
// them and we cut it at reduced depth.
function nullTurn(g) {
  // The Pillbug's "may not carry the piece that moved last turn" is read from
  // `_lastMovedIx`, not from `lastMove`: a trusted apply builds no `lastMove`
  // object at all, so saving and restoring that (null) object would leave the
  // two fields disagreeing and hand the search carries it must not have.
  const { turn, ply } = g;
  const lastMove = g.lastMove;
  const lastMovedIx = g._lastMovedIx;
  const lastActorIx = g._lastActorIx;
  g.turn = other(turn);
  g.ply++;
  g.lastMove = null;
  return () => {
    g.turn = turn;
    g.ply = ply;
    g._lastMove = lastMove;
    g._lastMovedIx = lastMovedIx;
    g._lastActorIx = lastActorIx;
  };
}
function negamax(g, depth, alpha, beta, ply) {
  const st = S;
  if ((++st.nodes & 255) === 0 && (st.nodes > st.maxNodes || performance.now() > st.deadline)) {
    st.abort = true;
    st.abortReason = st.nodes > st.maxNodes ? 'nodes' : 'time';
  }
  if (st.abort) return 0;

  if (g.over) {
    if (g.over.winner === g.turn) return WIN - ply;
    if (g.over.winner === 'draw') {
      // A repetition on the current line is worth exactly nothing, for both
      // sides. The flag is only for the table: a subtree that reached a draw
      // has a score that depends on the *path*, not on the position, so it is
      // not stored (see `ttStore` below and the note beside it).
      if (g.over.reason === 'Threefold repetition.') st.reps++;
      return 0;
    }
    return -WIN + ply;
  }
  if (depth <= 0) return evaluate(g, g.turn);

  // Transposition table. Only nodes with a subtree ask: a leaf is 3,4 us of
  // evaluation and a probe cannot save that, only a subtree can.
  // `reps0` remembers whether a repetition happened anywhere below this node;
  // a path-dependent score is not a transposition, so such nodes are not stored.
  //
  // `alpha < beta` is a guard, not a formality: the root's aspiration loop can
  // hand a null-window re-search an *inverted* window when the previous move's
  // fail-soft score overshot `hi` (see `rootSearch`). Any value that search
  // returns is meaningless, and the search that ignores the window and returns
  // it is harmless -- but a meaningless *score keyed by position* would be
  // handed to the next, well-formed search of that position, and that does
  // break the result (it cost the demo position a mate before this line
  // existed). So such nodes neither read nor write the table.
  const reps0 = st.reps;
  const ttAllowed = ply !== st.noTT && alpha < beta;
  if (ttAllowed && ttProbe(g, depth, alpha, beta, ply)) return TT_CUT;
  const ttMove = TT_PMOVE;

  // The move list lives in the board's arena. [at, end) belongs to this node and
  // everything below writes past `end`, so the list stays valid while the
  // children run -- which is what lets `applyAt` take an index.
  const at = g.mvN;
  let end = g.genMoves(at);
  // In the first moves the board is symmetric, so several legal moves are the
  // same position. Collapse them before the ordering sees them.
  if (g.cellCount <= SYM_TILES) end = openingDedupe(g, at, end);
  const count = end - at;
  // No legal move = the side to move passes. In practice that means they are
  // pinned or nearly surrounded while the opponent still moves freely: treat it
  // as a decisive loss for the stuck side, not a draw. (Both-sides-stuck is
  // already resolved to g.over === 'draw' before we get here.)
  if (count === 0) { g.mvN = at; return -WIN + ply; }

  const mate = mateAt(g, at, end);
  if (mate >= 0) { g.mvN = at; return WIN - ply - 1; }

  // The Hive analogue of "in check": a Queen two sides from being surrounded
  // means the next tempo decides the game. Such a node gets no short cuts at
  // all. Stockfish leaves search() for the move loop whenever the side to move
  // is in check, skipping every reduction; the enemy-Queen half is the same as
  // its "seeking a mate" mode, and it is what makes the bot go for the throat.
  const turn = g.turn === 'w' ? 0 : 1;
  const ekc = g.qcell[turn ^ 1];
  const mkc = g.qcell[turn];
  const crit = openSides(g, mkc) <= 2 || openSides(g, ekc) <= 2;

  // The null move. All three guards are load-bearing: `evaluate >= beta` is the
  // standard precondition (without it this is an unverified guess that costs
  // more than it saves), `crit` stops us passing out of a threat -- the null
  // move's premise, "passing is worse than any move", is exactly what a Queen
  // about to be surrounded falsifies -- and the depth floor keeps `depth - 3`
  // from collapsing into a bare static eval.
  if (depth >= 4 && !crit && beta < WIN - 100 && alpha > -WIN + 100
      && evaluate(g, g.turn) >= beta) {
    const restore = nullTurn(g);
    // The null move hands the turn over without a piece moving, so the position
    // below it is not one the game can reach (the last-moved term is gone and
    // the side to move is flipped): no probing or storing there.
    const noTT = st.noTT;
    st.noTT = ply + 1;
    const score = -negamax(g, depth - 3, -beta, -beta + 1, ply + 1);
    st.noTT = noTT;
    restore();
    if (st.abort) { g.mvN = at; return 0; }
    if (score >= beta) { g.mvN = at; return score; }
  }

  // Ordering. The Queen cells were looked up at the top of the node.
  const qi = g.qix[turn];
  markThreats(g, at, end);
  const kill = st.killers[ply] || (st.killers[ply] = [-1, -1]);
  const hist = st.hist;
  const mvTo = g.mvTo;
  const mvIx = g.mvIx;
  const mvKind = g.mvKind;
  const mvS = g.mvS;
  const mvLoud = g.mvLoud;
  const mvThreat = g.mvThreat;
  const pBug = g.pBug;
  for (let i = at; i < end; i++) {
    const to = mvTo[i];
    const de = ekc >= 0 ? distIds(to, ekc) : 99;
    const dm = mkc >= 0 ? distIds(to, mkc) : 99;
    const kind = mvKind[i];
    const ix = mvIx[i];
    // A move that lands beside either Queen, or that moves a Queen, is the Hive
    // equivalent of a capture: it is never skipped, at any depth. Everything the
    // game is decided by happens on those few cells.
    mvLoud[i] = de <= 1 || dm <= 1 || ix === qi ? 1 : 0;
    let s = kind === 0 ? 6 : 2;
    if (de === 0) s += 120;      // climbing onto the enemy Queen
    else if (de === 1) s += 90;  // taking one of her six sides (the surround)
    else if (de === 2) s += 40;  // setup: one hop from closing a side
    // Stepping my own Queen out of trouble ranks above wandering.
    if (ix === qi && kind === 1) s += 50;
    s += hist[pBug[ix]][kind];
    const key = packMove(g, i);
    if (key === ttMove) s += 1200;      // best here last time: try it first
    else if (key === kill[0]) s += 400;
    else if (key === kill[1]) s += 300;
    if (mvThreat[i]) s += 900;   // a mate threat / escape is never cut
    mvS[i] = s;
  }

  const ob = st.ordN;
  for (let i = 0; i < count; i++) ORD[ob + i] = at + i;
  sortRange(mvS, ob, count);
  st.ordN = ob + count;
  const width = Math.min(count, Math.max(4, BEAM[depth] - (ply >> 1)));

  const alpha0 = alpha;
  let best = -Infinity;
  let bestKey = ttMove;
  for (let k = 0; k < count; k++) {
    const i = ORD[ob + k];
    // Late-move pruning, not a beam. Only quiet moves past the width allowance
    // are dropped, and never while a Queen is critical. The old loop ran
    // `i < width` instead, so the move that saved the position was discarded
    // silently: nothing failed high, nothing was re-searched, and the search
    // then reported "every move loses" holding a truncated move list.
    if (k >= width && !mvLoud[i] && !crit) continue;

    // Late move reduction: later moves are searched a ply or two shallower and
    // only re-searched properly if they beat alpha.
    const red = k >= 3 && depth >= 3 ? (k >= 8 ? 2 : 1) : 0;

    g.applyAt(i);
    let score;
    if (k === 0) {
      score = -negamax(g, depth - 1, -beta, -alpha, ply + 1);
    } else {
      score = -negamax(g, depth - 1 - red, -alpha - 1, -alpha, ply + 1);
      if (score > alpha && (red > 0 || score < beta)) {
        score = -negamax(g, depth - 1, -beta, -alpha, ply + 1);
      }
    }
    g.undo();
    if (st.abort) { g.mvN = at; st.ordN = ob; return best === -Infinity ? 0 : best; }

    if (score > best) { best = score; bestKey = packMove(g, i); }
    if (score > alpha) alpha = score;
    if (alpha >= beta) {
      const key = packMove(g, i);
      if (key !== kill[0]) { kill[1] = kill[0]; kill[0] = key; }
      const bag = hist[pBug[mvIx[i]]];
      const ki = mvKind[i];
      bag[ki] = Math.min(200, bag[ki] + depth * depth);
      break;
    }
  }
  g.mvN = at;
  st.ordN = ob;
  const val = best === -Infinity ? alpha : best;
  // Store what this node is worth -- but never a score from an abandoned search
  // (`st.abort` leaves 0 in hand, not a value), never one whose subtree saw a
  // repetition (those scores belong to the path, not to the position, and a
  // table keyed by position would hand them to a line that cannot repeat), and
  // never one from a node that cut its own move list to nothing (`best` still
  // -Infinity: the width allowance dropped every quiet move, so `alpha` is not a
  // bound of anything). The first is the conservative half of the graph-history
  // problem; the cost is a few uncached nodes in lines that repeat, which are
  // draws and cheap anyway.
  if (ttAllowed && !st.abort && best !== -Infinity && st.reps === reps0) {
    const bound = best >= beta ? TT_LOWER : (best <= alpha0 ? TT_UPPER : TT_EXACT);
    ttStore(g, depth, val, bound, bestKey, ply);
  }
  return val;
}

// The root searches every legal move on every iteration. The tail is searched
// shallower first and re-searched at full depth the moment it beats alpha, so
// nothing is ever dropped from the list. The old code truncated the root to
// `6 + 7d` moves ordered by a one-ply static eval, which is how it came to play
// a losing move while the only saving move sat at static rank 46 of 91.
//
// The floor of depth 1 is deliberate: depth 1 is where the opponent's mate in
// one is detected, so a reduced root move still gets the check that matters.
const rootReduction = (i, d) => (i < 3 ? 0 : Math.min(i >= 11 ? 2 : 1, Math.max(0, d - 2)));

// How many moves get an exact re-search before the bot chooses between them.
const FINALISTS = 8;

// Pick a move to play. Two hard rules first, then soft sampling:
//   1. A proven win (score >= WIN - 500) is always taken — never gamble.
//   2. If every move loses, take the least-bad one — never randomize into a
//      worse loss.
// Otherwise sample among near-best moves, with a temperature that shrinks as
// the game goes on. In the opening the temperature is wide enough that the
// spread is nearly uniform over the good moves — which is what the opening
// randomisation was for, minus the part where it played a random legal move.
//
// Shared by both root passes: the worker count must not be able to change what
// the bot plays, so the choice (and the `rng` it draws from) is written once.
function chooseMove(finalists, game, raw, rng, bestScore) {
  let pick;
  const wins = finalists.filter((r) => r.score >= WIN - 500);
  if (wins.length) {
    pick = wins[0];                              // a forced win: take it
  } else if (bestScore <= -WIN + 500) {
    pick = finalists[0];                         // least-bad loss
  } else {
    const ply = game.ply;
    // Temperature in centipawns: wide early, ~0 by midgame.
    const T = ply <= 3 ? 45 : ply <= 6 ? 30 : ply <= 10 ? 12 : 4;
    const pool = finalists.filter((r) => r.score >= bestScore - T);
    // Weight by how much better each candidate is (softmax), so a move 20cp
    // down is still much less likely than the true best, unlike a flat tie.
    let total = 0;
    const w = pool.map((r) => { const x = Math.exp((r.score - bestScore) / (T || 1)); total += x; return x; });
    let roll = rng() * total;
    pick = pool[0];
    for (let i = 0; i < pool.length; i++) { roll -= w[i]; if (roll <= 0) { pick = pool[i]; break; } }
  }
  // In the opening the moves were collapsed to one per orbit, and which member
  // of an orbit gets played is a free choice. Take it at random: keeping the
  // representative would make the bot replay the same first reply every game,
  // while the raw distribution over the board stays exactly what it was.
  const orbit = pick ? orbitMembers(game, pick.m, raw) : null;
  if (orbit) pick = { ...pick, m: orbit[Math.floor(rng() * orbit.length)] };
  return { move: pick.m, score: pick.score };
}

function rootSearch(game, depth, timeMs, maxNodes, rng, onDepth) {
  const t0 = performance.now();
  const raw = game.legalMoves();
  const rootMoves = dedupe(game, dedupeSymmetries(game, raw));
  if (!rootMoves.length) return { move: null, score: 0, depth: 0, nodes: 0, ms: 0 };

  const win = mateInOne(game, rootMoves);
  if (win) return { move: win, score: WIN, depth: 1, nodes: 0, ms: 0 };

  S = makeState(timeMs, maxNodes);
  // One generation per search: entries left by an earlier search are still
  // usable if they match, but they lose their slot to a fresh one.
  if (++TT_GEN === 0x7fffffff) { TT_AGE.fill(0); TT_GEN = 1; }
  // Seed the first pass with a real eval-delta per move (apply, evaluate, undo)
  // so depth 1 searches best-first and alpha-beta prunes from a strong first
  // move. One eval is ~15us over ~140 root moves ≈ 2ms, only at the root.
  let scored = rootMoves.map((m) => {
    const mover = game.turn;
    game.apply(m, true);
    const s = evaluate(game, mover);
    game.undo();
    return { m, score: s };
  });
  let done = 0;
  let prev = 0;
  let proven = false;

  for (let d = 1; d <= depth && !S.abort; d++) {
    scored.sort((a, b) => b.score - a.score);
    const order = scored;                  // every legal move, every iteration
    let local = null;

    // Aspiration: search the last iterations' score +/- a small window first,
    // and only widen when the position refused to stay inside it.
    for (let attempt = 0; attempt < 3 && !local && !S.abort; attempt++) {
      const lo = attempt === 0 && d > 1 ? prev - ASPIRATION : -2 * WIN;
      const hi = attempt === 0 && d > 1 ? prev + ASPIRATION : 2 * WIN;
      let alpha = lo;
      const rows = [];
      for (let i = 0; i < order.length; i++) {
        const m = order[i].m;
        const red = rootReduction(i, d);
        game.apply(m, true);
        // The first move gets a full window; the rest only need to prove they
        // beat alpha, so they are searched against a null window.
        let s = -negamax(game, d - 1 - red, i === 0 ? -hi : -alpha - 1, -alpha, 1);
        if (i > 0 && s > alpha) s = -negamax(game, d - 1, -hi, -alpha, 1);
        game.undo();
        if (S.abort) break;
        rows.push({ m, score: s });
        if (s > alpha) alpha = s;
      }
      if (S.abort) break;
      // Failed high or low: the window was too tight, search it again wider.
      if (rows.length && (alpha >= hi || (alpha <= lo && lo > -2 * WIN)) && attempt < 2) continue;
      local = rows;
    }
    if (!local) break;

    scored = local;
    done = d;
    prev = local.reduce((a, r) => (r.score > a ? r.score : a), -Infinity);
    // Every finished iteration is a checkpoint: the caller can show that the
    // search is moving instead of leaving a still screen for the whole budget,
    // and the numbers are the real ones (the previous depths are already paid for).
    if (onDepth) onDepth({ depth: d, maxDepth: depth, nodes: S.nodes, ms: performance.now() - t0 });
    if (Math.abs(prev) > WIN - 500) { proven = true; break; } // a win or loss is already proven
  }

  // Those scores are a mixture: exact for the moves that beat alpha and were
  // re-searched, an upper bound for the ones that failed low against a null
  // window. Sampling a temperature window over bounds is how the old bot could
  // choose a move hundreds of centipawns worse than its best -- the bounds all
  // cluster just under alpha, so they all looked equally good. Re-search the
  // contenders with an open window so what follows are values, not bounds.
  scored.sort((a, b) => b.score - a.score);
  const finalists = scored.slice(0, FINALISTS);
  let exact = true;
  if (done >= 1) {
    for (const r of finalists) {
      game.apply(r.m, true);
      r.score = -negamax(game, done - 1, -2 * WIN, 2 * WIN, 1);
      game.undo();
      if (S.abort) { exact = false; break; }
    }
    if (exact) finalists.sort((a, b) => b.score - a.score);
  }
  const bestScore = finalists[0].score;
  const chosen = chooseMove(finalists, game, raw, rng, bestScore);
  return {
    move: chosen.move,
    score: chosen.score,
    // The candidates that were actually compared, for tests and diagnostics.
    rows: finalists.map((r) => ({ m: r.m, score: r.score })),
    depth: done,
    // What the level allowed, and what actually ended it: 'depth' means it got
    // all the way, 'time'/'nodes' that the budget ran out, 'proven' that it found
    // a forced result and stopped because looking deeper cannot change one.
    // Reaching the level counts as finishing even if the last iteration's tail
    // tripped the deadline, which is why `done >= depth` comes first.
    maxDepth: depth,
    reason: proven ? 'proven'
      : done >= depth ? 'depth'
        : S.abort ? S.abortReason || 'time' : 'depth',
    nodes: S.nodes,
    ms: performance.now() - t0,
  };
}

export const MAX_DEPTH = 7; // the deepest the interface offers; see THINK_MS in main.js

export function search(game, opts = {}) {
  const depth = Math.max(1, Math.min(MAX_DEPTH, opts.depth ?? 3));
  // Swap in candidate weights for this search, if the caller (the evolutionary
  // tuner) supplied them, and restore the defaults afterwards.
  const prevW = EW;
  if (opts.weights) {
    EW = { ...W, ...opts.weights };
    // A score means nothing without the weights that produced it, and the tuner
    // asks for the same positions under different ones: forget the table.
    clearTranspositionTable();
  }
  try {
    return rootSearch(
      game,
      depth,
      opts.timeMs ?? 2500,
      // A million nodes is the hard ceiling on one search; the time budget is what
      // normally ends it, and this only exists so a pathological position cannot
      // run away.
      opts.maxNodes ?? 1000000,
      opts.rng ?? Math.random,
      opts.onDepth,
    );
  } finally {
    EW = prevW;
  }
}

