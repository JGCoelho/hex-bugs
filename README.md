> **This repository is the playable build, published with GitHub Pages at
> <https://jgcoelho.github.io/hex-bugs/>.**
> Tests and tooling are not included here; the game is the whole of it.
# Bugs on a hex grid — three.js

A playable browser implementation of Hive: HTML + CSS + ES modules, three.js
for the 3D table, and a small rules engine that is unit-tested in Node.

![The game after a short opening](preview.png)

## Run it

ES modules and an import map need a real HTTP origin — opening `index.html`
from the filesystem will not work.

```bash
node tools/serve.mjs                       # → http://localhost:8080/
node tools/serve.mjs 3000                  # another port
node tools/serve.mjs 3000 --host 0.0.0.0   # reachable from the LAN
```

`tools/serve.mjs` is a static server in `node:http` and nothing else: the MIME
types an ES-module page needs (a module script served as anything but
`text/javascript` is refused) and `no-store` on everything, so an edit shows up
on reload. Nothing to install — no `package.json`, no bundler, no
`node_modules`. Any static server does the same job, `python3 -m http.server
8080` included.

**No network is needed**: three.js r160 is vendored in `vendor/` (MIT, ~1.2 MB)
and the import map points at it.

`?demo=1` sets up a short opening — handy for a screenshot or a quick look at a
real position: <http://localhost:8080/?demo=1>

`?bot=1` turns the opponent on and `?level=1..7` picks its strength, e.g.
<http://localhost:8080/?demo=1&bot=1&level=4>. `?eval=420` puts a score on the
eval bar (`?wheel=` and `?menu=1` open the placement wheel and the drawer, and
`?still=`/`?shot=` are the capture switches).


## Play

| Action | How |
|---|---|
| Place a tile | Click a bug in the **Reserve** bar at the bottom, then a highlighted cell — or click a glowing cell and pick the bug there |
| Move a tile | Click it on the board, then a highlighted ring |
| Inspect a tower | Click it once to select its top piece, again to list the stack |
| Pillbug carry | Click the bug to be carried — **either side's** — then a cyan ring |
| Cancel | `Esc`, or click the tile again |
| Move the view | Drag (the angle never changes; the view slides) |
| Zoom | Mouse wheel, or pinch |
| Undo | The arrow under the right end of the top bar (with the bot on, it takes back both plies) |

Green rings are placements, amber rings are moves, violet rings are Beetle
climbs, and cyan rings are Pillbug carries. You never select the Pillbug in
order to carry: select the *bug being carried* and its carry cells light up
cyan, whichever Pillbug (or Mosquito copying one) would do the lifting. That
also covers an enemy bug, and keeps a Mosquito that copies both Pillbug and
Beetle from being mistaken for a climb.

Each tile can wear one small badge in its top corner, because the three states
behind it never overlap:

| Badge | Means |
|---|---|
| Pillbug on a cyan rim | this tile can be thrown this turn |
| Shield on an amber rim | it cannot, and the **only** reason is that it was the piece played on the previous turn — the one refusal the board does not otherwise show. Clicking it says so. |
| Swirl on a violet rim | a Pillbug threw it on the previous turn, so it may not act at all this turn |

Only the side to move's Pillbugs count: a tile beside its *own* Pillbug is not
protected by anything (and by its owner's next turn the last-played piece is
somebody else's anyway). None of the three appears before the badge's side has
its Queen down, because until then that side may only place.

A tower opens as a small card beside it: the first click selects its top piece
(the six neighbours are the moves, so nothing is allowed to cover them), and a
second click on the same tower lists every piece, top first. The card is sized
from the window, so a seven-high tower still fits a phone; a click anywhere or
`Esc` closes it.

![Placement glow](preview-glow.png)

Before you pick anything, every cell you may place a new tile on carries a soft
glow — a blurred white disc, additive over the table.

The HUD is one row across the top and one across the bottom, both mostly tiles.
The top row is the board strength as a thin vertical pill on the left, then the
opponent's reserve with the menu button as its last segment on the right. A side
grows from the bottom of the pill, so "more" reads as "fuller". Which side that
is depends on you: White fills the track upwards, and playing Black turns the
whole track over, so the dark side is the one at the base of the screen, next to
your own reserve. Nothing in that row is written out: the tiles are the reserve
and the pill is the position, and a label on a strip that narrow is the first
thing to lose when the window does. The pill's scale is deliberately flat — a
±600 centipawn swing moves it a quarter of the way from the middle, so the
ordinary wander of a middlegame, a pawn or two either way, reads 54-58% instead
of swinging end to end — and it only reaches its ends when the engine does: at a
proven win, or at ±19 pawns, which is a position nobody argues about.

The three lines are a **segment of the reserve bar**, not a chip beside it: the
row's gap is cancelled with a negative margin, the facing corners square off, the
shared edge is the panel's own hairline, and the segment stretches to the bar's
height. It is still a separate element in the DOM, and that is the point — opening
the drawer takes the pill and the reserve out with `visibility`, which leaves
their boxes in the row, so nothing reflows between the two states and the X they
become lands exactly on the spot the button occupied: same box, same 1px border
(it only changes colour), and a corner radius, which is paint rather than layout.
That button opens everything else — turn, log, the game buttons and the settings —
which is the difference between a game on a table and a dashboard. On a phone the
row and the drawer take the same 8px margins as the reserve bar under them — not
the screen's edge — and the reserve bar takes whatever width the pill and the
button leave rather than sitting at the far right with the shortfall as a hole
beside the pill: the tiles share it out, so the pill stands 8px off the bar at
every width, not 8px at 320 and 82px at 560, and the row still ends flush at the
button. The drawer fills the same width.

Two controls did not stay in the drawer. **Undo** is the back arrow under the right
end of the row: it is used often enough to deserve a click that costs nothing, it
only exists once there is a move to take back (`hidden` until `history` is not
empty), and it is absolutely positioned so that appearing does not change the HUD's
box — which is what the camera's free area is measured from, so no re-frame. It
goes away while the drawer is open, because the drawer covers that corner. And
**Rules** replaced Undo in the drawer's first row, as a plain link to the video that
teaches the game in a few minutes (Hive's own introduction, in a new tab;
`<a class="btn">`, dressed as a button by one selector shared with `button`).
A rules summary was never going to be honest — the Pillbug alone takes a paragraph
and a picture — and nobody reads a PDF before their first game: the video shows
the placement rule and the Queen's deadline faster than any text.

Your reserve stays at the bottom of the screen, with the counts on each tile
hanging on the tile's bottom vertex: orange on a black disc, because a count is
the only thing in a reserve you actually read. A bug whose count has run out
draws its glyph in a light rose on a faded tile, rather than as a paler copy of
itself: a pale copy still reads as "here", and zero means the opposite. The hint
above it is an opening instruction, so it retires once the first tile is played.

The bottom bar is the reserve you can place from, so it always belongs to the side
that may place: your colour against the bot, and the side to move with the bot off
(both sides are yours then, and a bar that only ever showed one of them left the
other with a reserve that clicked like a dead button). The log names where each
move landed (`White plays Spider (wS1) → 1,-1`) in the same axial coordinates the
rest of the tooling uses, because a list of moves without destinations is a list
you cannot read back.

The four settings live in the same drawer, under the buttons: they are a
once-a-game decision, so they do not deserve a dialog of their own, and behind
the three lines they still fit on a phone. The bottom of the drawer points at
Gen42's shop, because Hive is theirs, and at Board Game Arena, which is where
the official multiplayer version runs in a browser.

The board is centred on the cell the game starts from, in the middle of whatever
part of the window the UI actually leaves free — measured from the DOM, not
guessed, so a phone (cards across the top) and a desktop (cards down the side)
both put cell `0,0` in the middle of the space left over.

The number under the turn line is the **engine's** verdict, not a fresh guess: the
search already scored the move it played, and the position it played into is
worth the negation of that score to the side that moves next, so the number
costs nothing and arrives with the depth it was calculated at (`+42 · d6`). It
dims, rather than lying, when the board has moved on since — one more move and
the last calculation no longer describes what you are looking at. With the bot
off there is no search to quote, so it falls back to the static evaluation and
shows no depth.

The game ends the way a real one does: the last tile lands and nothing says
"over" for two seconds. Those two seconds are the whole point — they are the last
chance to look at the position before something covers it — so the result arrives
after them, faded in over an 80% scrim instead of snapping down on the winning
move. That scrim is frosted (`backdrop-filter`), which is the one place in the
page where a full-window blur is free: the hive is static by then, so the
compositor has a single layer to blur and nothing redrawing underneath it.

The losing Queen lights up for a second and a half of those two — **red** when it
is your Queen, gold when it is theirs: a halo of light on the table around her,
opening out as it fades, with her own glyph left alone so she stays readable while
she is the thing being pointed at. It is the board answering before the dialog
does, and it is also the only hint of *why* the game ended — "Black wins" says
nothing about which tile did it.

The card does not insist. **Hide** — or a click on the scrim, or `Esc` —
collapses it to one chip in the bottom-left corner carrying the same sentence,
the board comes back at full brightness and stays draggable, and the chip opens
the card again. So the order things are read in is the order they happened:
mate first, result second, and the result still reachable without hunting for a
button. The "play as" question keeps the plain scrim it always had, because it
covers a table that is still live and a blur there would be recomposited every
frame for a dialog nobody is looking through.

## What is reused (and what could not be)

The point was not to reinvent anything, so:

- **three.js r160** — renderer, lighting, shadows, `OrbitControls`, raycasting.
  Vendored, loaded through an import map: no bundler, no build step, no
  `node_modules`.
- **Mzinga's rules model** — the reference UHP engine
  ([jonthysell/Mzinga](https://github.com/jonthysell/Mzinga)). Specifically its
  two central ideas, as described in
  [../docs/04-engineering-notes.md](docs/04-engineering-notes.md):
  the One-Hive Rule is "the moving tile is not an articulation point", and
  ground sliding is decided by the **gate test** (two shared neighbours, both
  occupied ⇒ blocked), which also gives the Freedom-to-Move rule for free.
  Piece identifiers (`wQ`, `bS1`, `wA3`, …) and move semantics follow the
  **Universal Hive Protocol**, so positions and notation line up with existing
  engines.
- **No JavaScript Hive engine exists to depend on.** npm and GitHub were
  searched during the research phase: the npm "hive" packages are Apache Hive
  drivers / GraphQL Hive / a Kanban app, and every JS repo named "hive" was
  unrelated. Mzinga is C#, Nokamute and HiveGame are Rust, Hivemind is Python —
  none runs in a browser. So `js/rules.js` is a careful port of that model
  rather than a dependency, kept pure (no DOM, no three.js) so it can be tested
  headlessly and later swapped for a UHP engine behind a WASM bridge.

## Structure

```
hex-bugs/
├── index.html          markup + import map + boot-failure banner
├── vendor/             three.js r160 + OrbitControls (MIT)
├── css/style.css       HUD, trays, banner, responsive layout
├── js/
│   ├── hex.js          axial coordinates, the integer grid, neighbour tables
│   ├── rules.js        the game: board, legality, move arena, undo, position hash
│   ├── pieces.js       bug glyphs drawn on canvas (shared by 3D and HUD)
│   ├── art.js          the ink box of every glyph, measured once
│   ├── scene.js        three.js table, tiles, rings, picking
│   ├── ai.js           evaluation + the search + the transposition table
│   ├── bot-worker.js   the search, off the main thread
│   ├── sym.js          the board's sixfold symmetry, for opening dedupe
│   └── main.js         UI controller: selection, moves, HUD, bot loop
├── art/                the rasters five of the glyphs were traced from
├── tools/serve.mjs     a static server with the MIME types modules need
├── tools/trace-art.py  rasters to path data: the vectoriser for js/art.js
└── ../docs/04-engineering-notes.md
```

`rules.js` imports only `hex.js`; everything visual is downstream of it. That
split is what makes the engine testable headlessly, and it is why the search can
run in a worker with no DOM in sight.

## Inside the engine

The first version of this engine was easy to read and slow: **58 µs per node**,
which is 17 000 nodes a second, which is a level-7 search cut off by its own
clock at 343 000 nodes. A chess engine does a node in about a microsecond. The
gap was never the search — alpha-beta, LMR, killers, history, aspiration and the
null move were all there — it was that **a node rebuilt the world**: the board
was a `Map` keyed by `"q,r"` strings, every board question hashed a string,
`apply` deep-copied the position into an undo stack, the evaluator walked the
whole board for both colours, and the move list was an array of fresh objects
deduped through a `Set` of strings. A node cost what a chess engine spends on
fifty.

Two changes fixed it, and neither gives up a single move or a ply of depth: the
board became typed arrays indexed by an integer, and the move list became a
buffer of integers. **6 µs per node, 175 000 a second — 10× the throughput — and
depth 7 now finishes in 5,3 s with 954 000 nodes instead of running out of clock
at 343 000.** The search's decisions are unchanged: the same position produces
the same tree, node for node (see [How it is checked](#how-it-is-checked)). Two
things were added after that rewrite and both are described below: a **Zobrist
hash with a transposition table** — the one change since that is deliberately not
node-for-node identical — and **threefold repetition**, which is the game rule the
engine was missing. Level 7 is now 434 612 nodes in 2,4 s, and a repeated
position is a draw.

### Coordinates are integers, not strings

`hex.js` owns the mapping. A cell is an index into a fixed 64 × 64 window of
axial coordinates with the origin in the middle (`idOf(q, r)`, `QOF`/`ROF` for
the way back), and everything downstream — the board, the move arena, the
search — speaks only that integer. `"q,r"` survives where a human reads it: the
move log, the selectors, the move objects the UI holds. `keyOfId` serves one
interned string per cell, so even those are not rebuilt per move.

The window is fixed because the hive cannot wander: the One-Hive Rule makes a
cut vertex illegal to move, so a 28-tile hive is always one connected group and
cannot travel 32 cells from the first tile in any real game. Off-grid neighbours
are `-1` and the generators skip them, so a runaway position degrades into "that
cell does not exist" instead of wrapping a tile to the far side of the board.

One `Int32Array` of 24 576 entries holds the six neighbours of every cell
(`NBR[id * 6 + dir]`), built once at load (98 KB). Adjacency, sliding, gates and
the surround check are array reads: no string, no `Map`, no allocation.
`stepDir` and `distIds` answer the two questions the search asks in its inner
loop, from the same tables.

### The board is six typed arrays

| Array | Type | Meaning |
|---|---|---|
| `h` | `Uint8Array(4096)` | height of the stack on a cell, 0 = empty |
| `tile` | `Uint8Array(4096 × 5)` | piece index + 1 per level, bottom first |
| `occ` | `Uint16Array` | occupied cells, **in insertion order** |
| `occPos` | `Int16Array` | cell → its index in `occ`, −1 when absent |
| `pcell` / `plevel` | `Int32Array(32)` / `Uint8Array(32)` | piece → its cell / its level |
| `pcount` / `qcell` / `qix` | `Int32Array(2)` each | tiles per colour, each Queen's cell, each Queen's **piece** |

`MAXHEIGHT` is 7: a ground tile plus the four Beetles and the two Mosquitoes that copy a Beetle. Empty is 0, so
"is this cell occupied" is `h[id] !== 0` and needs no bitset. Pieces are indexed
0…27 in a fixed order, so a piece is a byte in a stack and a colour is one shift.

`qix` exists because the Queen's *piece* and the piece standing on the Queen's
*cell* are different questions: a Beetle can climb onto her, and an engine that
confuses the two marks the Beetle's moves as "the Queen's move" and mis-orders
them. That was a real bug, caught by the differential harness.

`occ` is kept in **insertion order** rather than swap-removed, because the move
generator walks it and the order moves are offered in decides ties, and ties
decide how much alpha-beta prunes. Removal shifts the tail (at most 28 entries),
and `undo` puts a cell back at its recorded position (`addOccAt`) instead of at
the end — appending was worth +29% nodes, because every node's move order
drifted a little further from the root's.

### Asking "can this tile move?" is one Tarjan pass

The One-Hive Rule is "a tile may not move if removing it splits the hive", so
every legal move asks a question about articulation points. Asking it per tile
and per query is what made the old engine slow: the evaluator asks for both
colours, once per piece, on every leaf.

So it is inverted. `computeCuts` runs **one** iterative Tarjan pass over the
occupied cells and marks every cut vertex in `cutFlag`, with a list of the cells
it flagged so that clearing costs nothing (`cutState` says stale / computed /
hive already in pieces). Everything else reads a byte. When the hive is already
in pieces the fast answer does not apply, and `isPinnedAt` falls back to a BFS
that ignores the candidate cell.

The placement frontier is the same idea: one pass over the occupied cells marks
each empty neighbour with *which colours touch it* (two bits), and both placement
lists come out of it — top tile's colour, first-tile rules included — cached
until the board changes.

### A move is an index

The move list is a struct of arrays — `mvIx`, `mvFrom`, `mvTo`, `mvKind`,
`mvBy`, plus the search's own `mvS`, `mvLoud` and `mvThreat` — sized 16 384,
about 200 KB per board. A node writes its whole legal list starting at a cursor
and gets the end cursor back; every child writes past that, so the parent's list
stays valid while the children run. That is what makes `applyAt(index)` possible,
and why a node allocates nothing to search.

Two consequences worth knowing:

- **Move objects still exist**, but only at the edges. `legalMoves()` rebuilds
  them for the UI, the log and `sym.js`, and `moveObject(i)` is the only place
  the string form is assembled. The search never touches one.
- **Deduping is a hash table, not a `Set`.** Identical bugs in reserve are the
  same move (one entry per bug and cell) and the spider can reach a cell two
  ways (one entry per piece, origin, destination). The key is an integer packed
  from those fields, held in an open-addressed table of 4 096 slots with a
  generation stamp — clearing it is one integer bump — so a node dedupes a
  hundred moves without allocating.

The opening's symmetry dedupe (`sym.js`) is the one path that still builds
objects: it only applies with one or two tiles on the board, where there are a
handful of moves.

### Applying a move writes an undo record

`apply` used to push a deep copy of the position onto `history` — 1,8 µs of
allocation per node and a full `Map` rebuild per undo, 9,4 µs for the pair. Now
it pushes eleven integers (origin, the origin's position in `occ`, destination,
piece, turn, ply, `over`, the previous `lastMove` and its two indices, the log
length) and mutates the arrays in place. `undo` reverses it: pop the tile, put it
back where it came from, restore the eleven fields. **0,34 µs.**

`trusted` still means "skip re-validating against `legalMoves()`", and it also
means "do not build the log entry or the `lastMove` strings": the search reads
neither, and building them was the most expensive line in a node. The Pillbug's
"may not carry the piece that moved last turn" reads `_lastMovedIx`, an integer,
so it keeps working without the object — a null move has to save and restore that
integer explicitly, not the object.

The worker protocol is the only place that still serialises a position, and its
format is `{ cells: [[key, [ids]]], turn, ply, over, lastMove, logLen, hashes }`
— the last one added when threefold repetition arrived, because the search needs
the game's own line history and not just the board in front of it (see
[Threefold repetition](#threefold-repetition-is-the-rule-not-an-inference)). An
older snapshot without it still restores: the line then starts at the position.

### The position has a hash, and the hash is the table key

The position hash is 64 bits, kept as two `Int32` halves (`zLo`/`zHi`) and
compared as both. 64 bits and not 32: a search visits on the order of 100k–1M
positions, and the birthday bound puts the expected number of colliding pairs at
~1.2 for 100k positions and ~116 for a million. A 32-bit key would therefore hand
the transposition table a score for a position nobody searched — not a
curiosity, a wrong move.

What goes in:

- every tile on the board, as `(cell, bug, colour, level in its stack)` — the
  level matters because a buried tile is a different board from a tile on top;
- the side to move;
- **the piece that moved on the previous ply**.

That last term is the Hive-specific one. A Pillbug may not carry the piece that
just moved, so two boards that differ only in which piece arrived last are
*different positions*: one may allow a carry the other forbids. A hash that left
it out would be a hash of the wrong game. It also means swapped-order
transpositions (`A` then `B` versus `B` then `A`) are **not** transpositions — the
last-moved piece differs — which is why the hit rate below is modest by chess
standards. Identical bugs are deliberately *not* distinguished (`wS1` and `wS2`
on one cell hash the same), for the same reason the search already merges their
moves.

The tables (cell × level × bug × colour, side to move, last-moved piece) come
from a **fixed seed** — 650k mulberry32 draws at module load — so a position
hashes the same in every run, in the page and in the search worker. That is
load-bearing: the snapshot ships the game's hash history across the thread
boundary.

The board half is maintained by XOR: `pushAt` XORs a tile in at its level,
`popAt` XORs it out, and `undo` is the exact inverse because the same two calls
run backwards. The side to move and the last-moved piece are folded in by
`hashLo()`/`hashHi()` on demand, which is three XORs and cannot go stale — the
search's null move flips `turn` behind the rules' back, and a stored field would
have to be patched there. `restore()` rebuilds from zero once; it is the cold
path.

### The transposition table

`ai.js`, typed arrays, 2^18 entries (5,8 MB): both key halves, the depth the
entry was searched to, the score, the bound (exact / lower / upper), the best
move as the same packed integer the killers use, and a generation stamp. Direct
mapped — one slot per key, no buckets — because the measurement said the extra
rows are not the bottleneck: 2^19 and 2^20 gave a slightly better depth-6 tree
and a worse depth-7 one, which is the ordering noise talking, not the table size.

- Probed at the top of `negamax` for nodes with `depth > 0`, before move
generation. Leaves are not probed: the evaluator is 3,4 µs and a probe is not
worth skipping it for.
- Stored at the end with the bound the fail-soft value earned. Never stored when
the search aborted (`st.abort` leaves 0 in hand, not a value), never when the
node's window was inverted (see below), never when a repetition happened
anywhere below the node, and never when the node's own width allowance cut every
move it had.
- Mate scores are stored as a distance from the *node* (`WIN - ply` at the root
would differ for the same node reached a ply deeper) and converted back on the
way out.
- The stored move is the first ordering signal: `+1200`, above killers (+400,
+300) and above the mate-threat bonus (+900), so a position visited again starts
with the move that was best there.

The repetition caveat, stated because it is a real one: a score can depend on
the *path* (a position that is one ply from repeating is a draw here and a
normal position somewhere else), which a table keyed by position cannot express.
The conservative half is taken — a node whose subtree reached a repetition draw
is not stored at all, and a repetition node itself returns 0 before it can
probe — and a table hit is never read as a repetition (only the hash stack is).
What is *not* done: entries stored below a repetition point can still be reused
elsewhere. That is a graph-history interaction every engine lives with.

The inverted-window case cost real time to find, so it is worth writing down:
the root's aspiration loop updates `alpha` from a fail-soft score that can
overshoot `hi`, and the next root move's fail-high re-search is then called with
`(-hi, -alpha)` already inverted. That search returns nonsense, which is
harmless because the iteration is thrown away and retried — but storing the
nonsense keyed by position is not: it came back through the table on the retry
and cost one position in the parity set a forced mate. Such nodes
(`alpha >= beta`) now neither read nor write the table.

Measured on the demo position, one core, cold table (median of three runs):

| Depth | Nodes before | Nodes now | Time before | Time now |
|---|---|---|---|---|
| 4 | 9 639 | 9 687 | 53 ms | 44 ms |
| 5 | 52 090 | 39 294 | 264 ms | 194 ms |
| 6 | 208 904 | 182 842 | 1 222 ms | 940 ms |
| 7 | 953 813 | 434 612 | 5 443 ms | 2 421 ms |

The table is worth most where the search is deepest, and worth more than the
cold number suggests in a real game: the worker keeps it between moves, so a
position the previous search already explored is not searched from scratch. The
same position searched twice at level 6 is 182 842 nodes cold and **72 878**
warm (level 5: 39 294 → 16 837), which is also the honest way to read the cold
depth-6 number: most of that tree is leaves at depth 1, where a table hit saves
three nodes rather than a subtree.

### Threefold repetition is the rule, not an inference

The third occurrence of the same position — same board, same side to move, same
last-moved piece, which is exactly what the hash is — is a draw:
`over = { winner: 'draw', reason: 'Threefold repetition.' }`, and the banner
says so.

`Hive` keeps a **stack of position hashes**: `clearBoard` starts it at the
opening position, `applyCore` pushes the position the move created, `undo` pops
it, `restore` rebuilds it (from the snapshot's `hashes` when they are there and
consistent, from the board otherwise). After a move it counts, backwards over
that stack, how many times the current hash occurs. Early exit at three; the
scan is one integer compare per entry in the common case (unrelated positions
differ in the low half).

This is what lets the search *score* a repetition: the push happens in
`applyCore`, so the node after the third occurrence carries `over`, and
`negamax` returns 0 for it before generating a move. A bot that is winning
therefore refuses the repeating line, and a bot that is losing takes it — and in
both cases it is the game rule doing the work, not a heuristic. Repetition is
never inferred from a transposition-table hit: a hit is a position, and what
makes a repetition is the path.

The game's whole line travels to the worker in the snapshot, so a move that
repeats a position from before the search began is still seen as a draw.

### What the numbers look like

Measured on the demo position (16 tiles, 103 legal moves, one core of a Ryzen 7
5700U), median of five runs:

| Operation | Before | Now |
|---|---|---|
| one node of the search | 58 µs | **6 µs** |
| `legalMoves()` — the whole list, as objects | 130 µs | 16,5 µs |
| `genMoves()` — the whole list, into the arena | — | 10,4 µs |
| `evaluate()` | 21 µs | 3,4 µs |
| `apply` + `undo` | 9,4 µs | 0,34 µs |
| `placementTargets()` — the placement frontier | 24 µs | 0,5 µs |
| `computeCuts()` — one Tarjan pass, every pin at once | 56% of a depth-5 search | 0,6 µs |
| throughput | 17 100 nodes/s | **175 000 nodes/s** |

The profile is flat now, with no single dominator:

```
13% computeCuts         one Tarjan pass per position
12% negamax             the loop itself
11% proximity           the evaluator's distance-1/2 counts
11% sortRange           the stable merge sort behind move ordering
10% terms               the rest of the evaluator
 9% antMoves
 6% computePlacements
 5% dedupeMoves
 2% applyCore
```

Garbage collection disappeared from the profile (zero collections over a depth-6
search; RSS grows 6 MB instead of 22 MB), which is what "a node allocates
nothing" means in practice.

What is left is the constant factors above — the profile is flat, and each item
is a few percent. The other open item is the one the score-parity check exposed
(see [How it is checked](#how-it-is-checked)): the
engine's node values are approximations that depend on the order the tree is
walked (width pruning, LMR and the null move all trade exactness for nodes), and
~8 root moves are also chosen for their exact re-search by fail-soft bounds. It
is the loudest remaining source of run-to-run difference in the engine, and it is
not the table's fault — the table only made it visible.

## Rules implemented

- Base game: Queen, Spider, Beetle (including stacking), Grasshopper, Soldier Ant.
- Expansions, on by default and switchable: **Mosquito** (copies an adjacent
  bug, never through another Mosquito; a Beetle while on top), **Ladybug**
  (two spaces across the hive, one step down) and **Pillbug** (Queen move, or
  carries a neighbour — respecting the one-hive rule, the "neither the Pillbug
  nor the carried tile just moved" restrictions and the Beetle gate; only a tile
  standing on the ground can be lifted, never one in a tower).
- Placement adjacency (own tiles only, no enemy contact), with the two
  first-tile exceptions.
- Queen deadline (fourth turn) and the **Tournament Opening Rule** (a toggle, off
  by default: the 2001 base game lets you open with the Queen).
- One-Hive Rule via connectivity, for every mover including the Grasshopper,
  plus "the destination must still touch the hive".
- Gate blocking for ground slides: exactly one of the two cells shared by the
  origin and the destination must be occupied. Both occupied is a gate, neither
  leaves the tile hanging off the hive.
- The Beetle gate: a Beetle may not pass between two stacks that are both
  taller than the level it stands on and the cell it enters.
- Win by surrounding a Queen on six sides, draw on simultaneous capture.
- Passing when a side has no legal move.
- **Threefold repetition**: the third occurrence of a position (same board, same
  side to move, same last-moved piece) is a draw, in the live game and inside the
  search, where such a line is scored 0.

Deliberately not implemented (documented rather than faked):

- UHP `GameString` import/export (the id scheme is ready for it).

## The opponent

`ai.js` is a small chess engine with Hive's rules swapped in: negamax with
alpha-beta, scores in centipawns, and seven levels that are the search depth it may
use (1–7). The interface calls that slider **Difficulty** and starts it at 2: a
260 ms think that plays a coherent opening without making you watch it.

The branching factor is the problem, not the depth: a midgame offers 60–140
moves, so a plain 5-ply tree is ~10^10 nodes. Everything here exists to cut that
number before alpha-beta does:

| Trick | What it saves |
|---|---|
| Transposition table | a position reached again (same board, same side, same last-moved piece) is not searched again: 953 813 → 434 612 nodes at level 7, 39 294 → 16 837 on a warm re-search at level 5 |
| Identical-bug dedupe | `wS1` and `wS2` on one cell are one position: the opening drops from 10 moves to 4 |
| Opening symmetry dedupe | while the hive is ≤ 2 tiles, moves that are rotations/reflections of each other are one position: Black's first reply drops from 42 moves to 7, White's second from 24 to 16 |
| PVS | one full window per node; later moves get a null window and are re-searched only if they beat alpha |
| LMR | from the 4th move on, search a ply or two shallower first, and re-search at full depth on a fail-high |
| Late-move pruning | only *quiet* moves past the width allowance are skipped, never a move that touches a Queen, never while a Queen is two sides from death |
| Null move | "if passing were legal and the opponent still cannot reach beta, cut" — only when the static eval already promises the cut |
| Killers + history | the move that cut last time at this ply is tried first |
| Mate in one | checked at every node *before* any pruning, and it verifies the mover does not open another side on the way in, so a mate can never be pruned and a non-mate is never announced |
| Aspiration window | each iteration searches ±60 around the previous score |
| Trusted apply | the search already has the move list, so `apply` skips re-validating it |
| Time budget | iterative deepening: the deadline aborts and the last completed depth plays |

No move is ever deleted from a list. Every root move is searched on every
iteration (the tail shallower, re-searched on a fail-high), and the ~8
contenders get an exact open-window re-search before the bot chooses, so the
scores it chooses between are values rather than null-window bounds.

Sampling: among root moves within 15 cp of the best, one is picked at random, so
the bot does not replay the same game.

The evaluator is a weighted sum per colour, subtracted so the score is exactly
zero-sum:

| Term | Weight | Why |
|---|---|---|
| one of my pieces beside the enemy Queen | +112 | it is closing a side, and blocking her step |
| one of my pieces two cells from her | +40 | the setup from which a surround is built |
| one of her pieces beside my Queen | −112 | the same, against me |
| one of her pieces two cells from my Queen | −40 | |
| my tile standing on her Queen | +520 | near-decisive: she is frozen |
| her tile standing on my Queen | −520 | |
| her Queen covered, or with no legal step | +120 | she cannot step out of the surround |
| my Queen in the same trouble | −120 (−140 if pinned) | |
| her Queen pinned (a cut vertex) | +80 | every tempo I spend closing a side is permanent |
| each of my tiles touching a pinned enemy Queen | +46 | |
| my Queen still in hand: 2 tiles out / 3 or more | −320 / −640 | the fourth turn must be the Queen |
| one of my pieces with a legal move / with none | +6 / −16 | mobility, and dead weight |
| my Beetle on an enemy tile / on my own | +30 / +9 | a frozen enemy tile; height that also freezes a friend |
| each extra level of a stack | +4 | |
| my tile buried under hers | −15 | it is out of the game |
| each board tile more than the opponent | +8 | tempo and control |
| a pinned enemy Ant / any other pinned enemy bug | +34 / +14 | an Ant reaches the whole board, so losing it hurts most |
| each cell I may place a tile on | +3, capped at 6 | options next turn |

Measured on the demo position (103 legal moves, one core), with the budgets the
interface actually uses:

| Difficulty | Budget | Reached | Nodes (before → now) | Time now | Ended by |
|---|---|---|---|---|---|
| 1 | 120 ms | 1 ply | 111 → 111 | 7 ms | finished |
| 2 | 260 ms | 2 plies | 966 → 816 | 11 ms | finished |
| 3 | 600 ms | 3 plies | 3 899 → 3 032 | 18 ms | finished |
| 4 | 1.4 s | 4 plies | 9 639 → 9 687 | 44 ms | finished |
| 5 | 2.6 s | 5 plies | 52 090 → 39 294 | 194 ms | finished |
| 6 | 6 s | 6 plies | 208 904 → 182 842 | 940 ms | finished |
| 7 | 20 s | 7 plies | 953 813 → 434 612 | 2.4 s | finished |

Level 4 is the one place the table costs a few nodes (0,5%) instead of saving
them: at four plies there is almost nothing to transpose, and the ordering it
imposes is not yet paying for itself. It is 17% faster all the same.

Every level finishes on depth, well inside its clock: the budgets were sized for
an engine that needed 58 µs a node, and they are no longer the binding
constraint. The levels are therefore pure depth now.

Two budgets, not one: a level is the deepest it *may* go, and a clock that grows
with it, so a level is a time you are willing to wait for, not a promise of a
depth. A million nodes is the hard ceiling in case a position runs away. The line
the page prints after a move says which one ended the search — `Bot searched 5 of
6 plies, 88578 nodes (6011 ms, out of time)` — because "4 plies" on a slider that
says 7 reads as a bug until something explains it. Three endings: it finished the
depth, it ran out of time, or it proved a forced win/loss and stopped, since
looking deeper cannot change a proven result.

At 6 µs a node the top levels are still measured in seconds, so the search runs
in a Web Worker: the page keeps painting and taking clicks while the bot thinks,
and the board is passed across as a snapshot so the live game is never touched by
the search. (A C or WASM port would buy less than it looks: at 6 µs a node the
language is no longer the bottleneck — move generation and the evaluator are, and
both are what this engine already rebuilt.)

A worker keeps the main thread free, but it does not make a long wait
legible: an unchanging screen and a hung page look the same. So the worker
reports every finished deepening iteration back (`kind: 'progress'`) and the
notice line counts them — `Bot thinking… 5 of 7 plies, 22k nodes` — with the
numbers being real, since depth five is fully searched before it is printed.
Measured in a headless browser (software rasteriser, so this is not a frame-rate
claim) during a level-7 search: the main thread is **96% idle** — 550 ms of work
in 14.3 s, all of it three.js — with no task over 50 ms, and a round trip through
the main thread takes 2.7 ms at the median. The worker is its own browser target,
so painting and clicks do not wait for it.

When no worker can be started (an old browser, a blocked module script, a
`file://` page) the search has to run on the main thread, and the whole point of
the slicing is that it never gets the whole budget in one call: `inlineThink`
runs one deepening step per task, each capped at 200 ms, and keeps the last
completed move. It costs strength — the earlier depths are paid for again — but
the first move lands in milliseconds and the longest single block measured is
205 ms instead of the 20 s the same fallback used to freeze for.

## How it is checked

The engine was rewritten twice — an integer board, then a move arena — under a
constraint that is easy to state and hard to hold: **the result has to be
indistinguishable from the version it replaced**, not merely plausible. So the
check is differential, against the previous implementation kept side by side:

| Check | Result |
|---|---|
| **Perft** at depth 1–3, with and without expansions | 140 463 and 814 756 leaves — identical counts, before and after the hash and the repetition rule |
| 35 838 positions from 200 random playouts (tournament rule on and off, undo/redo every five plies) | identical move lists **in order**, stacks, heights, pins, cut vertices, reserves, placement targets, snapshots |
| `evaluate()` over 2 972 calls | bit-for-bit identical |
| the full search at depth 1–5, both rule sets, before the table | identical score **and identical node count** |
| the incremental hash against a rebuild from the board, 6 308 positions plus undo back to the opening | never differs, and the hash stack's top is the position after every apply and every undo |
| **Score parity**, shipped engine, before vs after: 132 positions from random playouts, table cold, at depth 4 and 5 | 47/132 identical at depth 4 and 74/132 at depth 5; the rest differ by a mean of ~57 cp (worst 345) — explained below |
| the same with the table on and off in the *same* engine, every root move re-searched | still 44/132 at depth 4 — so the root's finalist list is not the cause |
| the same with the width allowance, LMR and the null move switched off too | **132/132 identical** — the table changes no value when the search itself is order-independent |
| **repetition**: a 4-ply cycle played into the real game | draws exactly at the third occurrence, undo un-draws it, `snapshot`/`restore` keeps the history, and the search scores the repeating line **0** (the same line with the history dropped scores −428) |
| the page in a real browser | boots clean, the bot plays over the worker, a repetition played into the live board renders *Draw / Threefold repetition.*, no console errors |

Node-count equality is the strong one. The search's tree depends on move order,
on ties, on the history table and on the killers, so if any of those had drifted
the counts would differ even where the score did not. Three real bugs were caught
this way and are worth remembering:

- placement follows the colour of the **top** tile of a stack, not the bottom;
- an undone move has to put its cell back at its **original** position in the walk
  order, or the tie-breaking drifts from the root's (+29% nodes);
- the Queen's **piece** index is not the piece standing on the Queen's **cell**.

The table is the first change that is *not* node-for-node identical, and the
score-parity check is the one that had to be reinterpreted. With the width
allowance, LMR and the null move switched off in both engines, every root move
re-searched at full depth, 132 positions at depth 3 give **132/132 identical
scores** — that is the table proved sound: the keys, the bounds, the mate-score
conversion and the replacement policy change nothing they should not.

The divergence in the engine as shipped is **not** the table's doing, and it is
not only the finalist list either. Re-searching *every* root move exactly (the
root's `FINALISTS` raised past the move count) still leaves 44/132 positions
differing at depth 4, mean 57 cp; the same configuration, same engine, with only
the table switched off on one side, differs on exactly the same 44. What the
fourth experiment isolates is the cause: with the table on and off again but the
*selective search* also off, the two agree on 132/132. So the engine's node values
are approximations whose value depends on the order the tree is walked — width
pruning drops quiet moves, LMR trusts a reduced search, the null move accepts a
pass — and the table changes that order. A bound-ranked finalist list is one more
place the order leaks into the reported number, not the source of it.

What that means in practice: the reported score can move by ~50 cp between the
two engines, and the *move chosen* barely at all — 40 positions judged by a
deeper search of the resulting position gave 7 better, 26 equal, 7 worse for the
table's engine (mean +10 cp), and a 32-game match at depth 3 ended 15–17. The
honest summary is: **the table is exact where the search is exact, and the
search's own order-dependence is what shows up in the scores.** Removing it means
making the selective search stable (re-search more of the root, or rank finalists
by something that is not a bound) — a separate change, and one that costs nodes.

`node tools/serve.mjs` plus `?demo=1` is the manual check. The harnesses
themselves (the perft comparison, the random-playout differential, the DevTools
frame-rate and screenshot tools) live in `tools/` and `test/`, one level up from
this folder's published copy; what they measure is in
[Inside the engine](#inside-the-engine).

## Notes from building it

- The camera never orbits: drag pans across the table and leaves the height
  alone, the wheel dollies along the fixed view direction (raise and move south,
  or lower and move north) and a two-finger pinch does the same on a touch
  screen, and the framing follows the bounding box of the pieces plus a tile of
  padding. It only ever pulls back for a bigger hive: a piece that fits what
  the camera already covers leaves it where it is, and when it does move it
  takes 0.3 s to raise and re-centre in one motion. **Zooming out stops a quarter
  past that framing**, so the board can never shrink to a stamp on an empty table:
  the ceiling is recomputed from the same box, and a hive that shrinks (an undo, a
  new game) brings the camera back in with it.
- The camera sits 20° off vertical -- close to straight down, so the hive reads as
  a map, with just enough tilt to give the tiles a side. Because the angle is
  fixed, the frustum can be shifted by half the sidebar width and the hive still
  stays centred in the space the UI leaves free.
- `OrbitControls`' damping is **off**. On a pan it is not inertia, it is a lag
  towards the accumulated offset: measured with `dampingFactor 0.08`, the view kept
  coasting for 37 frames (620 ms) after the pointer stopped, and trailed the hand by
  as much for the whole drag. A board you push around should be attached to the
  pointer. Panning is orthogonal to world up (`screenSpacePanning = false`), so
  a drag cannot change the height, and the wheel and the pinch move our framing
  distance rather than OrbitControls' dolly, so the height follows the fixed
  angle.
- The hover ring is skipped while the pointer is down: raycasting on every move of
  a drag is work nobody can see, and the cursor is only written when it changes
  because writing it per move invalidates style every time.
- The page used to load three.js from unpkg; in a locked-down browser that
  import silently fails and leaves an empty table. It is vendored now, and a
  banner reports any startup error instead of showing a blank board.
- The interface is sized from one fluid root (`font-size: clamp(17px, 0.42vw +
  11px, 22px)`) and everything else is in `rem`, so the HUD grows with the
  window instead of staying at 10px type.
- Placements get a soft additive glow (a radial-gradient hex, breathing at
  ~0.6 Hz) instead of another ring, so "where can I put a tile" reads at a
  glance without competing with the destination rings.
- A piece is **a slab 0.8 thick on the same footprint as before**, and its edges
  are geometry, not shading: the top rim is rounded over an ellipse (0.09 in,
  0.22 down), the underside carries a 0.05 fillet, and the six points of the
  hexagon are arcs tangent to the flats beside them, so the piece keeps its width
  and only loses its tips. `CylinderGeometry` has square edges and the build ships
  no bevel helper, so the profile is written out by hand in `tileGeometry`: six
  rings of eighteen vertices plus a fan per cap, **144 vertices and 212 triangles
  per piece**, one buffer shared by every tile on the board. That took the demo
  board from 500 to 3 696 triangles and the frame time from 1.95 ms to 1.95 ms on
  the desktop GPU; the software rasteriser, which is the worst case, paid 6%.
- The scale is **one constant**, `T`. Everything that stacks or floats is measured
  in it — the stack pitch, the selection ring, the destination markers, the Queen
  flash, the camera's box height — so doubling the thickness doubled the board's
  height and nothing had to be found by eye. Two places are deliberately not
  proportional: the tile badge sits `T/2 + 0.28` above the cap, because it only
  has to clear the rim, and a move hops 3 heights instead of 4, because at four
  the flying tile left the frame.
- A piece **sits on the one below**: its bottom face and the lower piece's top
  face are one plane (`y = h·T`), and the measured gap is 0.000. What reads as a
  gap at eye level is the lower piece's rounded shoulder showing around the upper
  piece's base — which is why the underside is a small fillet and the top
  roundover is elliptical. A circular one has to take as much width as height, and
  0.2 of the face twice over left every stacked piece standing on a visible step.
- The table grid is **geometry, not a texture**: every hexagon is generated with
  `toWorld()` from `hex.js` at the same radius as a tile, so each drawn hex *is*
  one playable cell, and the divisions always line up with where pieces can go.
  The lines are ribbons, not `LineSegments`: WebGL ignores `linewidth`, so a
  `LineSegments` grid is one pixel wide at every zoom, and the single-pixel hairline
  disappeared on a phone. Each edge is a quad 0.035 units wide — about two pixels at
  the default framing, thicker as the camera comes in — and each interior edge is
  drawn once (three of a cell's six edges), which is a single mesh, one draw call,
  and no double-blended quad along the joins.
- The HUD cards are **opaque, not frosted**. `--panel` is 96% opaque, so the
  `backdrop-filter: blur(14px)` they used to carry was blurring the four percent
  underneath: no visible difference, and a translucent layer over a canvas that is
  still drawing is the most expensive thing a page can ask a compositor for. The
  only blur left is the placement wheel's ring, which is ~190 px and on screen only
  while you are choosing a bug.
- The fog band rides on the zoom (near = 1.15 × the camera distance) instead of
  sitting at a fixed 20–46 units. A fixed band swallowed the board at the far end
  of the zoom, which read as the game going dim when you pulled back.
- Shadows are drawn by hand: `shadowMap.autoUpdate = false`, and `needsUpdate`
  only when a tile actually moves. Panning and zooming no longer re-render the
  depth map — the lights and the geometry have not changed.
- The sun's **shadow camera is fitted to the hive**, not to a fixed 32-unit box.
  The old box spent 1024 texels on ground nobody looks at — 0.031 units a texel, 62
  texels across a tile — which is what made the shadows stair-step. Re-aiming the
  light at the middle of the box and sizing its ortho to the box plus 2.4 units is a
  free move: the direction does not change (both ends shift by the same offset), it
  happens in `sync` where the board already changed, and the same frame re-renders
  the map. At 2048 the result is about 0.009 units a texel, roughly three and a
  half times the old density, for 16 MB of shadow map and the same 60 fps.
- The drawing buffer is capped at about four megapixels (a 4K panel at 200%
  scaling asks for eight), MSAA is off past 1.5 device pixels per CSS pixel, and
  the buffer is only preserved (`preserveDrawingBuffer`) for screenshots.
- The trays and the move log are DOM-diffed against a signature instead of being
  rebuilt on every render — 16 buttons and 16 images per click is a lot of layout
  for a selection change. The signature has to say *why* the thing was built, not
  just what it looks like: `interactive` was missing from the tray's key for a
  while, so the tray rebuilt during the bot's turn (deliberately handlerless) was
  never rebuilt when the turn came back, and placing from the reserve worked
  exactly once per game. Same reason `gameSeq` is in the key: a new game must
  never reuse a tray whose handlers point at the previous board.

## Credits and licences

- **Piece art**: one-colour paths, tinted per player at runtime, which is why one
  asset serves both the cream and the charcoal tiles. The Queen Bee, Spider,
  Soldier Ant, Ladybug and Pillbug are now **vectorised from the rasters in
  `art/`** by `tools/trace-art.py` — the bitmaps the project was given are
  crisper than the icons it had, and the Pillbug is finally a woodlouse rather
  than the nearest silhouette in a set. The other three are still silhouettes
  from [game-icons.net](https://game-icons.net), licensed **CC BY 3.0**, and
  four of the traced five are those same icons (the `bee`, `spider-alt`, `ant`
  and `ladybug` shapes), so the credit below covers them as well. The Pillbug is
  the project's own drawing.

  | Piece | Icon | Author |
  |---|---|---|
  | Queen Bee | `bee` | Lorc |
  | Spider | `spider-alt` | Carl Olsen |
  | Beetle | `scarab-beetle` | Lorc |
  | Grasshopper | `cricket` | Delapouite |
  | Soldier Ant | `ant` | Delapouite |
  | Mosquito | `dragonfly` | Lorc |
  | Ladybug | `ladybug` | Delapouite |
  | Pillbug | woodlouse, drawn for this project | — |

  The Grasshopper used to be a praying mantis, which is not a hopper at all: a
  mantis is the insect that eats grasshoppers. It is a `cricket` now — same order,
  long folded hind legs, and it reads as "the bug that jumps" from across the
  table. One is still the closest silhouette the set has rather than a literal
  match: there is no mosquito on game-icons.net (I looked, by name and by tag,
  and their API lists no such icon), so the Mosquito stays a `dragonfly` —
  slender body, long wings, and crucially a silhouette nobody mistakes for the
  Bee. The Pillbug used to be that kind of compromise (`tick`, a domed body on
  short legs); it is a segmented woodlouse now, and the segments are what makes
  it readable on a tile.

  Each glyph is fitted by its **own ink box**, measured once per icon and stored
  in `js/art.js` (`box: [x, y, w, h]`), not by the 512×512 canvas it was drawn
  on: the artists used anything from 340 to 481 of that canvas, so fitting the
  canvas made some bugs noticeably smaller than others on identical tiles.

- **three.js** r160 — MIT, vendored in `vendor/`.
- **Material Symbols** `undo` — Apache 2.0, inlined as a path in `index.html` so
  the arrow takes the text colour and costs no request.
- **The tab icon** is no new drawing: it is the same traced Queen Bee
  (`js/art.js`) in the HUD's count yellow on a charcoal tile, written out once as
  `favicon.svg` (the glyph's own path in a 64-unit box) and rasterised to
  `favicon-32.png` for browsers that only take a raster, plus `favicon-180.png`
  with square corners, which is what iOS puts on a home screen.
- **No Gen42 artwork** is used. The official Hive illustrations are
  copyrighted, so this project deliberately does not bundle them; Hive is a
  trademark of Gen42 Games. This is an **unofficial fan project**: not
  affiliated with Gen42, not endorsed by them, and the wordmark is deliberately
  absent from the interface. The drawer points at their shop, because the game is
  theirs and it is worth owning, and at
  [Board Game Arena](https://boardgamearena.com/gamepanel?game=hive), which is
  the official multiplayer version in a browser.
- Game code: do what you like with it.
