// UI controller: wires the rules engine to the three.js view and the HUD.
import { Hive, BUG_NAMES } from './rules.js';
import { createView } from './scene.js';
import { glyphURL } from './pieces.js';
import { search, evaluate, whiteScoreOfChild, WIN } from './ai.js';

const $ = (id) => document.getElementById(id);
const canvas = $('scene');
const params = new URLSearchParams(location.search);

let view;
try {
  // The drawing buffer is only kept around when something is going to read the
  // pixels back (`?still=`, `?shot=`). Keeping it costs a copy of the whole
  // framebuffer every frame, which is the kind of thing that quietly eats the
  // budget on a phone.
  view = createView(canvas, { keepBuffer: params.has('still') || params.has('shot') });
} catch (err) {
  console.error(err);
  canvas.replaceWith(Object.assign(document.createElement('div'), {
    id: 'fatal',
    textContent: 'This demo needs WebGL. Try a current Chrome, Edge or Firefox.',
  }));
  throw err;
}

// Keep the board in the middle of the part of the window the UI leaves free.
// The HUD sits across the top and the reserve bar across the bottom, so the free
// area is one horizontal band; the boxes are measured rather than guessed, so the
// first thing you see is cell 0,0 in the middle of it.
function placeBoard() {
  const w = window.innerWidth;
  const h = window.innerHeight;
  const hud = $('hud').getBoundingClientRect();
  const bar = $('traybar').getBoundingClientRect();
  view.setViewInsets({
    top: hud.bottom,
    bottom: Math.max(0, h - bar.top),
  });
  // The reserve bar and the hint centre themselves on the same axis.
  document.documentElement.style.setProperty('--free-cx', `${Math.round(w / 2)}px`);
}
window.addEventListener('resize', placeBoard);

const el = {
  turnDot: $('turn-dot'), turnText: $('turn-text'), turnNo: $('turn-no'),
  moveCount: $('move-count'), notice: $('notice'),
  strength: $('strength'), strengthFill: $('strength-fill'), strengthNote: $('strength-note'),
  tray: $('tray'), trayOpp: $('tray-opp'),
  log: $('log'), banner: $('banner'), bannerTitle: $('banner-title'),
  bannerSub: $('banner-sub'), bannerBtn: $('banner-btn'), bannerHide: $('banner-hide'),
  chip: $('banner-chip'), chipText: $('banner-chip-text'),
  btnNew: $('btn-new'), btnUndo: $('btn-undo'), btnCam: $('btn-cam'),
  btnMenu: $('btn-menu'),
  hud: $('hud'), hudBody: $('hud-body'),
  wheel: $('wheel'),
  inspect: $('inspect'),
  start: $('start'), pickW: $('pick-w'), pickB: $('pick-b'),
  optBot: $('opt-bot'), optLevel: $('opt-level'), levelOut: $('level-out'),
  optTournament: $('opt-tournament'), optExp: $('opt-exp'),
  hint: $('hint'),
};

// A search budget per difficulty level, and the depth that level may use. Seven
// levels, not ten: with the demo position measured, depth 6 costs ~12 s and depth
// 7 ~34 s (600k nodes), so a "10" would advertise a ceiling nobody would sit
// through. At 7 the top level thinks for 20 s at most and still gets a good look.
const THINK_MS = [0, 120, 260, 600, 1400, 2600, 6000, 20000];

const state = {
  // Replaced at boot with a game built from the options as loaded (see below).
  game: new Hive({ tournamentRule: false, expansions: true }),
  sel: null,     // { id, h } selected board piece
  bug: null,     // selected reserve bug
  targets: [],
  glow: [],      // cells a new tile may go to, with nothing chosen yet
  wheel: null,   // the cell whose placement wheel is open, if any
  tower: null,    // the tower clicked once; its next click opens the inspector
  inspect: null,  // the cell whose stack the inspector is showing, if any
  bot: true,     // the opponent is played by the search
  me: 'w',       // the human's colour; the bot takes the other one
  busy: false,
  think: '',     // what the last search did, shown under the turn line
  // The last thing the engine said about a position: { cp, depth, at }, in
  // centipawns from White's side. Null until the first search finishes.
  eval: null,
};

const BUG_ORDER = ['Q', 'S', 'B', 'G', 'A', 'M', 'L', 'P'];
const bugOfId = (id) => id[1];
const colorName = (c) => (c === 'w' ? 'White' : 'Black');

function bugsInPlay() {
  const set = new Set([...state.game.pieces.values()].map((p) => p.bug));
  return BUG_ORDER.filter((b) => set.has(b));
}

// ---------- derived UI data ----------

function computeTargets(moves) {
  const g = state.game;
  if (g.over) return [];
  let list = [];
  if (state.sel) {
    // A piece shows every move whose subject is that piece. A Pillbug carry is
    // a move whose subject is the CARRIED bug (`m.id`), so selecting a bug also
    // shows the cells a Pillbug (or a Mosquito copying one) can carry it to,
    // drawn in their own colour. There is no separate "carrier" selection, so
    // a Mosquito that copies both Pillbug and Beetle can no longer be confused
    // for a Beetle climb.
    list = moves.filter((m) => m.id === state.sel.id);
  } else if (state.bug) {
    list = moves.filter((m) => m.kind === 'place' && bugOfId(m.id) === state.bug);
  }
  const seen = new Map();
  for (const m of list) {
    // One ring per cell. A carry and an ordinary move can reach the same cell;
    // let the carry win so its distinct colour is never hidden behind a plain
    // move ring.
    const prev = seen.get(m.to);
    if (!prev || (m.kind === 'carry' && prev.kind !== 'carry')) {
      seen.set(m.to, { cell: m.to, height: g.height(m.to), kind: m.kind, move: m });
    }
  }
  return [...seen.values()];
}

// Ids of every piece that has at least one legal move this turn. Includes an
// ENEMY piece when the only move is a Pillbug carry of it, which is what makes
// those pieces clickable.
function movablePieceIds(g) {
  const ids = new Set();
  for (const m of g.legalMoves()) ids.add(m.id);
  return ids;
}

// Where a new tile may go: the soft glow. The human only — watching the bot's own
// options is just noise. A bug picked in the reserve narrows it to that bug's
// cells instead of switching the highlight off: the glow is the "place here"
// signal, and taking it away the moment you pick the piece is exactly backwards
// (it read as the board going dead when you clicked a reserve tile).
function glowCells(moves) {
  const g = state.game;
  if (g.over || state.sel || state.busy) return [];
  if (state.bot && g.turn !== state.me) return [];
  if (state.bug) {
    const mine = moves.filter((m) => m.kind === 'place' && bugOfId(m.id) === state.bug);
    return [...new Set(mine.map((m) => m.to))];
  }
  const cells = new Set();
  for (const m of moves) if (m.kind === 'place') cells.add(m.to);
  return [...cells];
}

// Nothing here redraws HTML it has already drawn: a click used to rebuild both
// reserve trays (16 buttons, 16 images) and the whole move log even when only the
// selection had changed. The signature is cheap to build and exact enough -- the
// game generation is part of it, so a new game never reuses an old tray whose
// handlers point at the old board.
let gameSeq = 0;
const domSig = new Map();

function renderTray(node, color, interactive) {
  const g = state.game;
  const reserve = g.reserveOf(color);
  // When the Queen is overdue, nothing else can be played this turn.
  const forcedQueen = !g.queenPlaced(color) && g.piecesOnBoard(color) === 3;
  const bugs = bugsInPlay();
  // `interactive` belongs in the key, not just the selected bug: the tray is
  // rebuilt while the bot is thinking (without handlers, because clicking it then
  // must do nothing), and if that rebuild does not change the key the handlers
  // never come back when the turn returns. That is the bug that made placing from
  // the reserve work exactly once, on the first move.
  const sig = `${gameSeq}|${color}|${interactive ? '1' : '0'}${state.bug || ''}|`
    + bugs.map((b) => `${b}${reserve[b] || 0}${forcedQueen && b !== 'Q' ? '-' : ''}`).join(',');
  if (domSig.get(node) === sig) return;
  domSig.set(node, sig);

  node.innerHTML = '';
  for (const bug of bugs) {
    const n = reserve[bug] || 0;
    const locked = forcedQueen && bug !== 'Q';
    const b = document.createElement('button');
    b.className = `bug ${color}`;
    // Two different nothings. `dead` is an empty slot and draws the glyph in the
    // reserve's red (DEAD_INK in pieces.js); `locked` is a tile that is still
    // there but cannot be played this turn, so it greys instead.
    if (n === 0) b.classList.add('dead');
    if (locked) b.classList.add('locked');
    if (interactive && state.bug === bug) b.classList.add('sel');
    b.title = `${BUG_NAMES[bug]} — ${n} in reserve`;
    b.innerHTML = `<img src="${glyphURL(bug, n === 0 ? 'dead' : color)}" alt="${BUG_NAMES[bug]}"><span class="count">${n}</span>`;
    if (interactive && n > 0 && !locked) {
      b.addEventListener('click', () => {
        if (state.busy || g.over) return;
        state.bug = state.bug === bug ? null : bug;
        state.sel = null;
        render();
      });
    }
    node.appendChild(b);
  }
}

function renderHud(legalCount) {
  const g = state.game;
  el.turnDot.className = 'dot ' + g.turn;
  el.turnText.textContent = `${colorName(g.turn)} to move`;
  el.turnNo.textContent = `Turn ${g.ply}`;
  const n = g.over ? 0 : legalCount;
  el.moveCount.textContent = g.over ? 'game over' : `${n} legal move${n === 1 ? '' : 's'}`;

  let notice = '';
  if (!g.over) {
    if (!g.queenPlaced(g.turn) && g.piecesOnBoard(g.turn) === 3) {
      notice = 'Your Queen Bee must be placed now.';
    } else if (state.busy) {
      // Whatever the search has reported so far. With a worker that is the last
      // finished iteration; without one it is the slice that just landed.
      notice = state.think || 'Opponent is thinking…';
    } else if (state.bug) {
      notice = `Placing: ${BUG_NAMES[state.bug]}. Pick a highlighted cell.`;
    } else if (state.sel) {
      // If this piece can be carried by a Pillbug, its carry destinations are
      // already on screen in cyan; mention them so the colour is unambiguous.
      const carried = state.targets.some((t) => t.kind === 'carry');
      notice = carried
        ? 'Cyan cells are Pillbug carries; the rest are this tile\'s own moves.'
        : 'Pick a highlighted destination, or click the tile again.';
    } else {
      notice = state.think;
    }
  }
  el.notice.hidden = notice === '';
  el.notice.textContent = notice;
}

function renderLog() {
  const g = state.game;
  const entries = g.log.slice(-14);
  const sig = `${gameSeq}|${g.log.length}|${entries.length ? entries[entries.length - 1].text : ''}`;
  if (domSig.get(el.log) === sig) return;
  domSig.set(el.log, sig);
  // The cell a move lands on is half of what the line means: "White moves Spider
  // (wS1)" says nothing about where, and two rows of that read the same. The
  // coordinates are the same axial keys the rest of the project uses (`?wheel=0,0`,
  // the tests, a bug report), so they are worth showing rather than numbering.
  el.log.innerHTML = entries
    .map((e) => {
      const where = e.to ? ` <span class="cell">→ ${e.to}</span>` : '';
      return `<li><span class="${e.color}">${e.color === 'w' ? '●' : '○'}</span> ${e.text}${where}</li>`;
    })
    .join('');
  el.log.scrollTop = el.log.scrollHeight;
}

// ---------- the result card ----------
//
// The card used to land on the same frame as the winning tile, and that is the
// wrong moment for it: the board it is talking about is exactly what the player
// is still reading. It waits two seconds, fades in over a frosted scrim, and
// can be collapsed to a chip -- so the hive can be panned around with the
// result still on screen, instead of hidden underneath a dialog.
const BANNER_DELAY = 2000;
let bannerWait = null;   // the pending two seconds
let bannerUp = false;    // they have elapsed for this game
let bannerMini = false;  // the player collapsed the card

function resetBanner() {
  clearTimeout(bannerWait);
  bannerWait = null;
  bannerUp = false;
  bannerMini = false;
  el.banner.hidden = true;
  el.banner.classList.remove('in', 'mini');
  el.chip.hidden = true;
}

function setBannerMini(on) {
  bannerMini = on;
  el.banner.classList.toggle('mini', on);
  el.chip.hidden = !on;
}

function renderBanner() {
  const g = state.game;
  if (!g.over) { resetBanner(); return; }

  if (g.over.winner === 'draw') {
    el.bannerTitle.textContent = 'Draw';
    el.bannerSub.textContent = g.over.reason || 'Neither Queen can be surrounded.';
  } else {
    const winner = colorName(g.over.winner);
    const loser = colorName(g.over.winner === 'w' ? 'b' : 'w');
    el.bannerTitle.textContent = `${winner} wins`;
    el.bannerSub.textContent = `${loser}'s Queen Bee is surrounded.`;
  }
  el.chipText.textContent = el.bannerTitle.textContent;

  if (!bannerUp) {
    if (bannerWait) return;   // the two seconds are already running
    bannerWait = setTimeout(() => {
      bannerWait = null;
      if (!state.game.over) return;   // undone, or a new game, while we waited
      bannerUp = true;
      el.banner.hidden = false;
      // Land on `opacity: 0` for one layout, or the class that fades it in has
      // nothing to transition from and the card simply appears.
      void el.banner.offsetWidth;
      el.banner.classList.add('in');
      setBannerMini(bannerMini);
    }, BANNER_DELAY);
    return;
  }
  setBannerMini(bannerMini);
}

// Relative board strength: White's share of the position on a [0,1] scale.
//
// The number is the engine's own, not a fresh evaluate(): the search already
// scored the move it played, and the position it played into is worth minus
// that to the side that is now to move (negamax: a move's score is the negated
// value of the child). Convert to White's view and the bar shows what the
// engine thinks of the board in front of you, at the depth it reached — for
// free, because nothing is recomputed. A static evaluate() is only the fallback
// when no search has run (bot off), and it carries no depth.
// The curve is deliberately flat. At 180 centipawns a two-pawn edge already
// filled most of the pill, so a normal middlegame -- where the number swings by
// a couple of hundred between moves -- made the bar jump end to end and read as
// noise. At 600 the same swing is 54-62%, a real advantage of five pawns is 70%,
// and the pill only reaches its ends when the engine does: at a proven win, or
// at ±1900cp, which is a position nobody argues about.
const K = 600; // steepness: a ±600cp swing moves the bar most of the way

function setStrength(p) {
  // One number, one custom property. The fill spans the track's full width and
  // its height is the share, growing from the bottom (turned over when you play
  // Black -- see .strength.inv). Writing both dimensions as inline styles is what
  // broke this: with `left: 0; right: 0` already in the stylesheet, an inline
  // width makes the box over-constrained, the browser drops `right`, and the fill
  // covered half the track's width instead of all of it. --share only says how
  // much.
  el.strengthFill.style.setProperty('--share', `${(p * 100).toFixed(1)}%`);
}

// `+42 · d6`: centipawns for White and the depth behind them. Dimmed when the
// board has moved on since that search, so a stale number never reads as
// current — the readout keeps the last calculation, it does not pretend to be
// live. It sits in the drawer with the rest of the detail; the pill above the
// table carries the glance.
function setEvalNote(e) {
  if (!e) {
    el.strengthNote.hidden = true;
    el.strengthNote.classList.remove('stale');
    el.strength.classList.remove('stale');
    return;
  }
  const proof = Math.abs(e.cp) >= WIN - 500;
  el.strengthNote.textContent = proof
    ? `${e.cp > 0 ? 'White' : 'Black'} is winning · d${e.depth}`
    : `${e.cp > 0 ? '+' : ''}${Math.round(e.cp)} · d${e.depth}`;
  const stale = e.at !== state.game.log.length;
  el.strengthNote.title = stale
    ? 'Computed before the last move; the board has moved since.'
    : 'Engine evaluation for this position.';
  el.strengthNote.hidden = false;
  el.strengthNote.classList.toggle('stale', stale);
  el.strength.classList.toggle('stale', stale);
}

// The static fallback on the eval bar (bot off) is the same for the same
// position, and render() runs on every click: evaluate once per position.
let staticEval = { key: '', cp: 0 };
function staticCp(g) {
  const key = `${gameSeq}|${g.log.length}|${g.turn}`;
  if (staticEval.key !== key) staticEval = { key, cp: evaluate(g, 'w') };
  return staticEval.cp;
}

function renderStrength() {
  const g = state.game;
  // Whose side sits at the bottom of the screen. The pill is a comparison of the
  // two bodies, so it has no natural orientation; yours is the one that belongs
  // at the base, next to your reserve.
  const mine = state.me === 'b';
  el.strength.classList.toggle('inv', mine);
  // "first" rather than "at the bottom": the pill stands beside the tiles, and
  // only the reserve on screen has a bottom.
  el.strength.title = `Relative board strength, ${mine ? 'black' : 'white'} side first`;
  if (g.over) {
    setStrength(g.over.winner === 'w' ? 1 : g.over.winner === 'b' ? 0 : 0.5);
    setEvalNote(null);
    return;
  }
  const e = state.eval;
  const cp = e ? e.cp : staticCp(g);
  let p;
  if (e && Math.abs(cp) >= WIN - 500) {
    p = cp > 0 ? 1 : 0;            // a proven win is not "96%"
  } else {
    p = 1 / (1 + Math.exp(-cp / K)); // sigmoid: never clips at an end
    p = Math.max(0.04, Math.min(0.96, p));
  }
  setStrength(p);
  setEvalNote(e);
}

// ---------- the losing Queen ----------
//
// The game ends on the same frame as the tile that closes the ring, and the
// player is looking at the board, not at the top of the window. So the board
// says it first: the surrounded Queen flashes for a second and a half, and only
// then (see BANNER_DELAY) does the card arrive.
//
// It is the losing Queen either way -- she is the one the light has to explain --
// but the colour is the player's news: red when it is your Queen on the block,
// gold when it is theirs and you have won. `endedFor` keeps it to one burst per
// game -- render() runs for every click, and an undo puts the game back in play,
// so the flag is cleared when `over` goes away.
const LOSE_FLASH = 0xff2f2f;   // your Queen
const WIN_FLASH = 0xffd166;    // theirs: the accent gold
let endedFor = null;

function flashLosingQueen() {
  const g = state.game;
  if (!g.over) { endedFor = null; return; }
  if (endedFor === g) return;
  endedFor = g;
  if (g.over.winner === 'draw') return;    // nothing was captured
  const loser = g.over.winner === 'w' ? 'b' : 'w';
  const at = g.cellOf(`${loser}Q`);
  // A Queen in the reserve never lost the game, so `at` is null only in a
  // position built by hand (?demo=, a test).
  if (at) view.flash(at.key, g.height(at.key), loser === state.me ? LOSE_FLASH : WIN_FLASH);
}

// One sentence, where the player is looking. The drawer's own notice is only on
// screen while the drawer is open, which is never when a click on the board has
// just been refused, so the hint pill speaks for it and then goes back to its
// job. `sayPrev` also keeps `render` from hiding the pill mid-sentence.
let sayTimer = 0;
let sayPrev = null;
function hush() {
  if (!sayPrev) return;
  clearTimeout(sayTimer);
  el.hint.textContent = sayPrev.text;
  el.hint.hidden = sayPrev.hidden;
  el.hint.classList.remove('say');
  sayPrev = null;
}
function say(text) {
  if (!sayPrev) sayPrev = { text: el.hint.textContent, hidden: el.hint.hidden };
  el.hint.textContent = text;
  el.hint.hidden = false;
  el.hint.classList.add('say');
  clearTimeout(sayTimer);
  sayTimer = setTimeout(hush, 3200);
}

function render() {
  const g = state.game;
  const moves = g.over ? [] : g.legalMoves();
  view.sync(g);
  state.targets = computeTargets(moves);
  state.glow = glowCells(moves);
  view.showTargets(state.targets);
  view.showGlow(state.glow);
  // Badges on the tiles. Only while the human is to move: watching the bot's own
  // options is just noise. The stun is not an option but a fact about the board,
  // so it is drawn whenever there is one.
  const carry = new Set();
  const shield = new Set();
  if (!g.over && !state.busy && !(state.bot && g.turn !== state.me)) {
    for (const m of moves) if (m.kind === 'carry') carry.add(m.id);
    // The tile played last turn has no carry and no visible reason why. It wears
    // the shield only when that is the sole thing in the way, so the badge never
    // argues with a tile that is simply pinned or stacked.
    for (const p of g.pieces.values()) {
      if (g.carryBlockedByLastPlay(p.id)) shield.add(p.id);
    }
  }
  const stun = new Set();
  const stunned = g.over ? null : g.stunnedId();
  // A stun before the owner's Queen is down says nothing: that side may only
  // place, so it had no move to lose.
  if (stunned && g.queenPlaced(stunned[0])) stun.add(stunned);
  view.showMarks({ carry, shield, stun });
  closeWheel(); // any board change invalidates an open wheel

  // The selection ring always sits on the piece you clicked — which, for a
  // Pillbug carry, is the bug being carried.
  const here = state.sel ? g.cellOf(state.sel.id) : null;
  view.setSelected(here ? here.key : null, here ? here.h : 0);

  renderHud(moves.length);
  renderStrength();
  // The big tray is the one you can place from, and it has to be the colour that
  // may place right now. Against the bot that is always your colour (the strip
  // above is the bot's). With the bot off both sides are yours, so the bar
  // follows whoever is to move — otherwise half the game had a reserve that
  // belonged to the other player and clicked like a dead button.
  const mine = !state.bot;
  const owner = mine ? g.turn : state.me;
  const opp = owner === 'w' ? 'b' : 'w';
  renderTray(el.tray, owner, mine || g.turn === state.me);
  renderTray(el.trayOpp, opp, false);
  renderLog();
  flashLosingQueen();
  renderBanner();
  // The hint is an opening instruction, not furniture: once a tile has been
  // played it has done its job and the board gets the space back. While it is
  // saying something (a refused click), it keeps the space.
  el.hint.hidden = !sayPrev && g.log.length > 0;
  // The undo arrow only exists once there is something to take back, and it is
  // dead rather than gone while the bot is thinking -- otherwise it would blink
  // out for every opponent move.
  el.btnUndo.hidden = g.history.length === 0;
  el.btnUndo.disabled = state.busy;
  el.btnNew.disabled = false;
}

// ---------- actions ----------

function play(move) {
  const g = state.game;
  try {
    g.apply(move);
  } catch (err) {
    console.error('move rejected', err, move);
    return;
  }
  state.sel = null;
  state.bug = null;
  state.think = '';
  closeInspect();
  render();
  scheduleBot();
}

let botTimer = null;
// The search itself runs in js/bot-worker.js, so a long think never blocks
// painting or input. `thinkSeq` makes a reply that arrives after the game moved
// on (undo, new game) a no-op, and a new search terminates the old worker.
let worker = null;
let thinkSeq = 0;

function onBotMessage(ev) {
  const m = ev.data;
  if (!m || m.id !== thinkSeq) return;
  if (m.kind === 'progress') {
    // A search that says nothing for twenty seconds cannot be told apart from a
    // frozen page. The count is the real one: iterations finish in order, so
    // "4 of 7 plies" means depth four is fully searched, not that four are queued.
    state.think = `Bot thinking… ${m.depth} of ${m.maxDepth} plies, ${Math.round(m.nodes / 1000)}k nodes`;
    render();
    return;
  }
  if (m.kind !== 'move') return;
  const g = state.game;
  state.busy = false;
  if (!m.move) { render(); return; }
  let played = false;
  try {
    g.apply(m.move);
    played = true;
  } catch (err) {
    console.error('bot move rejected', err, m.move);
  }
  if (played) {
    // The search scored the move from the bot's side; the position it just
    // played into is worth the opposite to the side that moves next. That is
    // what the bar shows, and it is the engine's number, not a fresh one. `at`
    // is the board the number belongs to: one log entry per move or pass, so a
    // later move makes it visibly stale (`ply` would not — it only counts the
    // turns that end with White).
    state.eval = { ...whiteScoreOfChild(m, g.turn), at: g.log.length };
    // Say what ended the search, not just how far it got: "4 plies" on a slider
    // that says 7 looks broken until the line also says why — out of time, out of
    // nodes, or a forced result that looking deeper cannot improve.
    const why = m.reason === 'time' ? ', out of time'
      : m.reason === 'nodes' ? ', out of nodes'
        : m.reason === 'proven' ? ', forced win/loss found'
          : '';
    state.think = `Bot searched ${m.depth}${m.maxDepth ? ` of ${m.maxDepth}` : ''} plies, `
      + `${m.nodes} nodes (${Math.round(m.ms)} ms${why})`;
  }
  render();
  scheduleBot();
}

function stopThinking() {
  thinkSeq++;
  if (worker) { worker.terminate(); worker = null; }
  state.busy = false;
  state.think = '';        // the notice must not outlive the search it describes
}

function scheduleBot() {
  clearTimeout(botTimer);
  const g = state.game;
  if (!state.bot || g.over || g.turn === state.me) { state.busy = false; return; }
  state.busy = true;
  state.think = '';        // the last move's report is not this move's progress
  render();
  botTimer = setTimeout(botTurn, 420);
}

function botTurn() {
  const g = state.game;
  const level = Number(el.optLevel.value) || 2;
  try {
    if (!worker) {
      const w = new Worker(new URL('./bot-worker.js', import.meta.url), { type: 'module' });
      worker = w;
      w.onmessage = onBotMessage;
      // Without this a worker that never loads, or throws mid-search, leaves
      // state.busy true for ever (only onBotMessage clears it).
      w.onerror = () => {
        if (worker === w) worker = null;
        w.terminate();
        if (state.busy) inlineThink(Number(el.optLevel.value) || 2);
      };
    }
    thinkSeq++;
    worker.postMessage({
      kind: 'think',
      id: thinkSeq,
      snapshot: g.snapshot(),
      rules: { tournamentRule: g.tournamentRule, expansions: g.expansions },
      depth: level,
      timeMs: THINK_MS[level],
    });
  } catch (err) {
    // No worker (an old browser, a blocked module script, a file:// page): the
    // search has to happen here. Do not hand it the whole budget in one call --
    // that is a tab frozen for up to twenty seconds, which is exactly what this
    // path looked like before. Slice it instead; see inlineThink.
    console.error('worker unavailable, searching in slices', err);
    inlineThink(level);
  }
}

// The fallback for when no worker can be started: one deepening step per task,
// each capped at a couple hundred milliseconds, instead of one long search.
// Restarting from scratch each slice does cost strength -- the earlier depths
// are paid for again -- but the visible result is a move after a few
// milliseconds and a page that keeps painting, which is worth more than the
// extra ply.
function inlineThink(level) {
  const id = ++thinkSeq;
  const t0 = performance.now();
  const budget = Math.max(120, THINK_MS[level] || 260);
  const maxDepth = Math.min(level, 4);
  let depth = 0;
  let nodes = 0;
  let best = null;

  const step = () => {
    if (id !== thinkSeq || !state.busy || state.game.over) return;   // cancelled while we worked
    const spent = performance.now() - t0;
    if (depth >= maxDepth || spent >= budget) {
      if (best) onBotMessage({ data: { kind: 'move', id, ...best, nodes, ms: performance.now() - t0, maxDepth, reason: 'time' } });
      else { state.busy = false; render(); }
      return;
    }
    depth++;
    const slice = Math.max(40, Math.min(200, budget - spent));
    const r = search(state.game, { depth, timeMs: slice });
    nodes += r.nodes;
    if (r.move) best = { move: r.move, score: r.score, depth: r.depth };
    state.think = `Bot thinking… ${r.depth} of ${maxDepth} plies (no worker, sliced)`;
    render();
    setTimeout(step, 0);          // yield: paint, take clicks, then go again
  };
  setTimeout(step, 0);
}

// The depth slider is also the readout: the number beside it and the filled
// part of the track follow the input.
function syncLevel() {
  const v = Math.round(Number(el.optLevel.value) || 2);
  el.levelOut.textContent = String(v);
  el.optLevel.style.setProperty('--pct', `${((v - 1) / 6) * 100}%`);
}

// The opening question: pick a colour, the bot takes the other one.
function startAs(side) {
  state.me = side;
  el.start.hidden = true;
  // A new game is played on the board, so the drawer steps aside: coming from
  // "New game" it was open over the table a moment ago, and leaving it open would
  // hide the empty board the next move is placed on.
  setMenu(false);
  newGame();
}

// "New game" asks again rather than restarting under the same colour: you may
// well want to swap sides, and the dialog is the only place that is asked.
function askColour() {
  clearTimeout(botTimer);
  stopThinking();
  resetBanner();
  el.start.hidden = false;
}

function newGame() {
  clearTimeout(botTimer);
  stopThinking();
  gameSeq++;          // cache keys for the trays/log/eval, never across games
  state.busy = false;
  closeInspect();
  state.game = new Hive({
    tournamentRule: el.optTournament.checked,
    expansions: el.optExp.checked,
  });
  state.sel = null;
  state.bug = null;
  state.think = '';
  state.eval = null;
  // After the render, not before: `resetCamera` frames whatever the view last
  // synced, and the point is the new, empty board. Before, it framed the old
  // one and the framing's "never pull in" rule kept the camera out there.
  render();
  view.resetCamera();
  scheduleBot();
}

function undoGame() {
  if (state.busy) return;
  clearTimeout(botTimer);
  stopThinking();
  const g = state.game;
  if (!g.undo()) return;
  // With the bot on, take back its reply as well, so the human can redo their move.
  if (state.bot && !g.over && g.turn !== state.me) g.undo();
  // The engine's last number was about a position that no longer exists.
  state.eval = null;
  state.sel = null;
  state.bug = null;
  closeInspect();
  render();
}

// ---------- placement wheel ----------
//
// With nothing selected the legal placement cells glow, and clicking one used
// to do nothing: the only way in was to pick the bug in the tray first. Click
// one now and the bugs that may go *there* fan out around it — which is the
// order of the decision ("here, with what?") rather than the tray's ("what,
// where?"). Picking one places it immediately.

function closeWheel() {
  if (state.wheel === null) return;
  state.wheel = null;
  el.wheel.hidden = true;
  el.wheel.innerHTML = '';
}

function openWheel(cell) {
  const g = state.game;
  if (state.wheel === cell) { closeWheel(); return; }  // click again to dismiss

  // One entry per bug: the moves that reach this cell, grouped.
  const byBug = new Map();
  for (const m of g.legalMoves()) {
    if (m.kind !== 'place' || m.to !== cell) continue;
    const bug = bugOfId(m.id);
    if (!byBug.has(bug)) byBug.set(bug, m);
  }
  if (!byBug.size) return;

  const p = view.project(cell);
  const rect = canvas.getBoundingClientRect();
  // The ring reaches ~127px out from its centre, so the centre has to stay that
  // far from every edge for all eight slots to be clickable -- but never so far
  // that even the window's middle is outside the clamp.
  const margin = Math.min(126, Math.max(60, Math.min(window.innerWidth, window.innerHeight) / 2 - 6));
  const cx = Math.min(Math.max(rect.left + p.x, margin), window.innerWidth - margin);
  const cy = Math.min(Math.max(rect.top + p.y, margin), window.innerHeight - margin);

  const bugs = BUG_ORDER.filter((b) => byBug.has(b));
  // The slots are 62px wide, so the ring has to be big enough that eight of them
  // do not touch: the chord at radius r is ~0.77r.
  const radius = bugs.length <= 4 ? 80 : bugs.length <= 6 ? 88 : 96;

  el.wheel.innerHTML = '';
  el.wheel.style.left = `${cx}px`;
  el.wheel.style.top = `${cy}px`;
  // The frosted ring is sized from the radius the buttons sit on.
  el.wheel.style.setProperty('--ring', `${radius}px`);
  bugs.forEach((bug, i) => {
    const a = -Math.PI / 2 + (i * 2 * Math.PI) / bugs.length;
    const slot = document.createElement('div');
    slot.className = 'slot';
    slot.style.setProperty('--dx', `${Math.round(Math.cos(a) * radius)}px`);
    slot.style.setProperty('--dy', `${Math.round(Math.sin(a) * radius)}px`);
    const b = document.createElement('button');
    b.className = `bug ${g.turn}`;
    b.title = `Place the ${BUG_NAMES[bug]} here`;
    b.innerHTML = `<img src="${glyphURL(bug, g.turn)}" alt="${BUG_NAMES[bug]}">`;
    b.addEventListener('click', (ev) => {
      ev.stopPropagation();
      play(byBug.get(bug));
    });
    slot.appendChild(b);
    el.wheel.appendChild(slot);
  });
  el.wheel.hidden = false;
  state.wheel = cell;
}

// ---------- the tower inspector ----------
// A DOM card, not a 3D fan: any fan that separates the tiles has to cover the
// six neighbours, and those are exactly the cells the top piece can move to.
// The card sits beside the tower, shows the pieces top first, and is sized from
// the window so a seven-high tower still fits a phone.
function closeInspect() {
  state.tower = null;
  if (!state.inspect) return;
  state.inspect = null;
  el.inspect.hidden = true;
}

function openInspect(cell) {
  const stack = state.game.stack(cell);   // bottom first
  if (stack.length < 2) return;
  state.inspect = cell;
  state.bug = null;
  // The chips share the height left after padding and gaps.
  const n = stack.length;
  const pad = 8;
  const gap = 4;
  const room = Math.max(160, window.innerHeight - 24);
  const chip = Math.max(18, Math.min(46,
    Math.floor((room - pad * 2 - (n - 1) * gap) / (n * 1.08))));
  el.inspect.style.setProperty('--chip', `${chip}px`);
  el.inspect.innerHTML = '';
  for (let i = n - 1; i >= 0; i--) {
    const p = stack[i];
    const c = document.createElement('div');
    c.className = `chip ${p.color}${i === n - 1 ? ' top' : ''}`;
    c.title = `${BUG_NAMES[p.bug]} — level ${i + 1} of ${n}`;
    c.innerHTML = `<img src="${glyphURL(p.bug, p.color)}" alt="${BUG_NAMES[p.bug]}">`;
    el.inspect.appendChild(c);
  }
  el.inspect.hidden = false;
  // Beside the tower, clear of its tile: the offset is half a cell pitch plus a
  // margin, measured on screen so it holds at every zoom. Clamped to the window.
  const at = view.project(cell, n - 0.5);
  const [q, r] = cell.split(',').map(Number);
  const nb = view.project(`${q + 1},${r}`, n - 0.5);
  const off = Math.hypot(nb.x - at.x, nb.y - at.y) / 2 + 12;
  const w = el.inspect.offsetWidth;
  const h = el.inspect.offsetHeight;
  let left = at.x + off;
  if (left + w > window.innerWidth - 10) left = at.x - off - w;
  left = Math.max(10, Math.min(left, window.innerWidth - w - 10));
  const top = Math.max(10, Math.min(at.y - h / 2, window.innerHeight - h - 10));
  el.inspect.style.left = `${Math.round(left)}px`;
  el.inspect.style.top = `${Math.round(top)}px`;
  render();
}

window.addEventListener('resize', closeInspect);

function handleClick(ev) {
  const g = state.game;
  if (g.over || state.busy) return;
  if (state.bot && g.turn !== state.me) return;
  hush(); // any click supersedes the last sentence the pill said

  const hit = view.pick(ev);
  // The inspector is a look, not a mode: any click closes it. Clicking the tower
  // it belongs to only closes; any other click carries on with its own action.
  if (state.inspect) {
    const was = state.inspect;
    closeInspect();
    if (!hit || hit.cell === was) return;
  }
  if (!hit) return;

  // 1. Clicking a highlighted destination plays the move.
  const target = state.targets.find((t) => t.cell === hit.cell);
  if (target) { play(target.move); return; }

  // 2. Nothing chosen yet and the cell glows: fan out the pieces that can go
  //    there, so the tray is no longer the only way to place a tile.
  if (!hit.pieceId && !state.sel && !state.bug && state.glow.includes(hit.cell)) {
    openWheel(hit.cell);
    return;
  }

  // 2b. A tower: the first click selects its top piece (so it can move to a
  //     neighbour), the second click on it shows the stack. No fan: separating
  //     the tiles would cover the six neighbours, and those are exactly where
  //     the top piece can go.
  if (hit.pieceId && g.height(hit.cell) > 1) {
    if (state.tower === hit.cell || (state.sel && state.sel.id === hit.pieceId)) {
      openInspect(hit.cell);
      return;
    }
    state.tower = hit.cell;
  } else {
    state.tower = null;
  }

  if (hit.pieceId) {
    // 2. Select the clicked piece when it has any legal move. That includes the
    //    opponent's piece when the only move is your Pillbug carrying it.
    if (state.sel && state.sel.id === hit.pieceId) {
      state.sel = null;                 // clicking it again deselects
      render();
      return;
    }
    const here = g.cellOf(hit.pieceId);
    if (here && movablePieceIds(g).has(hit.pieceId)) {
      state.sel = { id: hit.pieceId, h: here.h };
      state.bug = null;
      render();
      return;
    }
    state.sel = null;
    state.bug = null;
    render();
    const piece = g.pieces.get(hit.pieceId);
    if (g.carryBlockedByLastPlay(hit.pieceId)) {
      // An opponent's tile beside your Pillbug that cannot be thrown, with
      // nothing on screen to say why: the tile was the piece played last turn.
      say('Played last turn — a Pillbug can only throw it next turn.');
    } else if (piece && piece.color === g.turn) {
      say('That tile cannot move right now.');
    }
    return;
  }

  // 3. Clicked empty table or an inert piece: clear the selection.
  if (state.sel || state.bug) {
    state.sel = null;
    state.bug = null;
    render();
  } else {
    closeWheel();
  }
}

// ---------- input ----------

let down = null;

canvas.addEventListener('pointerdown', (ev) => {
  down = { x: ev.clientX, y: ev.clientY, t: performance.now() };
  // A drag is a view move, not a hover: the ring goes away for its duration.
  view.setHover(null);
});

canvas.addEventListener('pointerup', (ev) => {
  if (!down) return;
  const moved = Math.hypot(ev.clientX - down.x, ev.clientY - down.y);
  const held = performance.now() - down.t;
  down = null;
  if (moved > 6 || held > 650) { closeWheel(); return; } // it was an orbit drag
  // Touching the table is playing: the menu gets out of the way.
  if (!el.hudBody.hidden) setMenu(false);
  handleClick(ev);
});

// The hover ring marks what the next click would do, so it only matters when the
// pointer is not busy pushing the view around. Raycasting on every pointermove of
// a drag is work nobody sees.
let cursorNow = 'default';
function setCursor(next) {
  if (next === cursorNow) return; // writing it every move invalidates style
  cursorNow = next;
  canvas.style.cursor = next;
}

canvas.addEventListener('pointermove', (ev) => {
  if (down || state.busy) return;
  const hit = view.pick(ev);
  if (!hit) {
    view.setHover(null);
    setCursor('default');
    return;
  }
  const target = state.targets.find((t) => t.cell === hit.cell);
  if (target) {
    view.setHover(hit.cell, target.height);
    setCursor('pointer');
    return;
  }
  const piece = hit.pieceId ? state.game.pieces.get(hit.pieceId) : null;
  if (piece && piece.color === state.game.turn) {
    view.setHover(hit.cell, state.game.height(hit.cell));
    setCursor('pointer');
    return;
  }
  view.setHover(null);
  setCursor('default');
});

// ---------- HUD shell ----------
//
// The screen shows the board, the opponent's reserve, the position bar and one
// button. The turn, the log, the game buttons and the settings are behind the
// three lines, which is the difference between "a game on the table" and "a
// dashboard".

function setMenu(open) {
  if (open) closeInspect();
  el.hud.classList.toggle('open', open);
  el.hudBody.hidden = !open;
  el.btnMenu.setAttribute('aria-expanded', open ? 'true' : 'false');
  el.btnMenu.setAttribute('aria-label', open ? 'Hide menu' : 'Show menu');
  // The pill and the opponent's reserve are board furniture: the drawer covers
  // the table, so they step aside with the reserve bar and the hint. They go by
  // CSS `visibility`, which leaves their boxes in the row -- that is what keeps
  // the button from moving, and the X that closes the drawer is the same element
  // in the same place as the three lines that opened it.
  document.body.classList.toggle('menu-open', open);
}

el.btnMenu.addEventListener('click', () => {
  if (el.hudBody.hidden) closeWheel();
  setMenu(el.hudBody.hidden);
});

window.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  if (!el.hudBody.hidden) { setMenu(false); return; }
  if (state.inspect) { closeInspect(); return; }
  // The card folds away like anything else Escape closes, and the chip brings
  // it back; it never disappears the way an unrecoverable dialog would.
  if (bannerUp && !bannerMini) { setBannerMini(true); return; }
  state.sel = null;
  state.bug = null;
  render();
});

el.btnNew.addEventListener('click', askColour);
el.bannerBtn.addEventListener('click', askColour);
el.bannerHide.addEventListener('click', () => setBannerMini(true));
el.chip.addEventListener('click', () => setBannerMini(false));
// A click on the scrim is the same gesture as Hide: get the dialog out of the
// way without hunting for the button that says so.
el.banner.addEventListener('click', (ev) => {
  if (ev.target === el.banner) setBannerMini(true);
});
el.btnUndo.addEventListener('click', undoGame);
el.btnCam.addEventListener('click', () => view.resetCamera());
el.optTournament.addEventListener('change', newGame);
el.optExp.addEventListener('change', newGame);
el.optLevel.addEventListener('input', syncLevel);
el.pickW.addEventListener('click', () => startAs('w'));
el.pickB.addEventListener('click', () => startAs('b'));
el.optBot.addEventListener('change', () => {
  state.bot = el.optBot.checked;
  // Two humans: no search will produce a number, so fall back to the static bar
  // instead of leaving the bot's last opinion frozen on screen.
  if (!state.bot) state.eval = null;
  // Switching the bot off has to cancel a search already in flight, or its reply
  // still passes the id check and lands after the bot was told to stop.
  if (!state.bot) stopThinking();
  render();
  scheduleBot();
});

// ---------- go ----------

// ?demo=1 sets up a small opening (handy for screenshots and manual checks).
function runDemo() {
  const g = state.game;
  const seq = [
    ['wS1', '0,0'], ['bS1', '1,0'], ['wS2', '-1,0'], ['bS2', '2,0'],
    ['wB1', '-1,1'], ['bB1', '2,1'], ['wQ', '0,-1'], ['bQ', '3,0'],
    ['wA1', '-1,2'], ['bA1', '3,-1'], ['wG1', '-2,1'], ['bB1', '2,0'],
    ['wM', '-2,0'], ['bM', '3,1'], ['wL', '-2,2'], ['bL', '3,2'],
    ['wP', '-3,1'], ['bP', '4,1'],
  ];
  for (const [id, to] of seq) {
    const move = g.legalMoves().find((m) => m.id === id && m.to === to);
    if (!move) { console.warn('demo skipped', id, to); continue; }
    g.apply(move);
  }
  if (g.movesFor('wP').length) state.sel = { id: 'wP', h: 0 };
  render();
}

// The opening game follows the options as the page was loaded, so the checkbox
// and the rules never disagree about the tournament rule.
state.game = new Hive({
  tournamentRule: el.optTournament.checked,
  expansions: el.optExp.checked,
});
view.sync(state.game);
if (params.has('level')) el.optLevel.value = params.get('level');
syncLevel();
if (params.get('bot') === '0') state.bot = false;
el.optBot.checked = state.bot;
const sideParam = params.get('side');
if (sideParam === 'w' || sideParam === 'b') state.me = sideParam;
else if (!params.has('demo')) el.start.hidden = false;
if (params.has('demo')) runDemo();
else render();
// After the first render, not before: the reserve bar has no height until its
// tiles are in it, and the inset is measured from it.
placeBoard();
scheduleBot();
view.renderOnce();
// ?wheel=<cell> opens the placement wheel on a glowing cell, for screenshots and
// manual checks (the camera matrices are only valid after the first frame).
if (params.has('wheel')) {
  const cell = params.get('wheel');
  if (state.glow.includes(cell)) openWheel(cell);
}
// ?eval=<centipawns> puts a number on the eval bar, for screenshots and manual
// checks. `at: 0` means "before any move was made", so on a board that has
// already moved it draws the stale style too.
if (params.has('eval')) {
  const cp = Number(params.get('eval'));
  if (Number.isFinite(cp)) {
    state.eval = { cp, depth: 3, at: 0 };
    render();
  }
}
// ?menu=1 opens the HUD, for screenshots and manual checks.
if (params.has('menu')) setMenu(true);
// Exposed for tools/shots.mjs: it checks that cell 0,0 really lands in the
// middle of the area the UI leaves free, at every device size.
window.__hiveProject = (cell) => view.project(cell);
// How many frames the renderer has drawn, for the idle-cost check: the loop
// parks itself when nothing is moving and this is how you tell.
window.__hiveFrames = () => view.renderer.info.render.frame;
// Renderer throughput, for tools/fps.mjs: draws flat out for `ms` and reports the
// frames per second actually achieved, plus what the backend is and how many
// draw calls a frame costs.
window.__hiveProfile = (ms) => view.profile(ms);
// The view itself, so tools/fps.mjs can change a renderer or material setting
// and re-measure without a rebuild: that is how the frame budget gets attributed.
window.__hiveView = view;
// And the controller's own state, so a probe can see what the game thinks is
// selectable instead of guessing from pixels.
window.__hiveState = state;
view.start(params.has('still') ? 40 : 0);
window.__hiveBooted = true;

