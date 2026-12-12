# 04 — Engineering notes for building a Hive engine

Opinionated synthesis of what the existing implementations do, aimed at
someone about to write move generation and a search.

## 1. Coordinates

Use **axial hex coordinates**: a cell is `(q, r)` and the six neighbours are

```
(+1, 0) (+1, -1) (0, -1) (-1, 0) (-1, +1) (0, +1)
```

The board is unbounded, so either:

- **Dictionary** `(q, r) -> cell` — simplest, fine for a first version and for
  Python; slow in the inner loop because of hashing.
- **Fixed array with wraparound** — what Nokamute does: a 32×32 byte grid in
  which the three axes wrap, so every neighbour computation is an index
  arithmetic with no bounds check. Requires the hive to never exceed the
  array, which is guaranteed in practice (22 tiles) if you bound the array
  generously, and the wrap prevents "walking off" the edge from crashing.
- **Bitboards** — tempting, but a Hive position is at most 22 pieces and
  stacks break the one-bit-per-cell model. Most implementations stop at flat
  arrays of bytes; that is the pragmatic choice.

Store each cell as a small **stack**: bottom-to-top list of pieces (usually
0 or 1 entry, up to 5 with four Beetles). Height is the stack length; the *top*
piece's colour, not the base colour, is what matters for placement adjacency and
for covering.

## 2. One-hive legality = articulation points

The One-Hive Rule says: after lifting the moving piece, the remaining tiles must
still form **one connected group**. That is exactly the definition of an
**articulation point** (cut vertex) of the hive's adjacency graph. So:

- brute force: remove the piece, flood-fill from any remaining tile, compare
  counts — 22 tiles makes this trivially fast and almost impossible to get
  wrong; start here;
- one pass: Tarjan's biconnected-components algorithm gives **all** pinned
  pieces at once. Nokamute uses a *linear* biconnected-components variant
  specifically because this is the move generator's hot path.

A tile whose removal disconnects the hive is commonly called **pinned** and
cannot move this turn. Note this is necessary but not sufficient: a piece can be
unpinned and still be unable to slide, because of geometry (a gate) or because
its destination is unreachable.

## 3. Sliding: gates subsume "freedom to move"

For ground-level moves, take the origin `A` and an adjacent empty destination
`B`. Those two hexes share exactly **two** common neighbours. **Exactly one** of
them must be occupied:

```
can_slide(A, B) = B is empty and A is not covered
                  and exactly one shared neighbour of A and B is occupied
```

- **Both occupied** — a one-tile gate; nothing can squeeze through.
- **Neither occupied** — the tile would arrive hanging off the edge of the hive.
  Legal-looking, and the usual bug: a tile that is not a cut vertex can still
  step into empty space beside the hive and strand itself, splitting the hive
  after all.

Mzinga writes this as `HasPieceAt(left) != HasPieceAt(right)` with the mover
temporarily off the board, and it is why no separate "does the destination touch
the hive" test is needed: one comparison covers both halves. The gate half also
reproduces the **Freedom to Move** rule — a fully surrounded hex has both shared
neighbours occupied, so every ground move in or out is rejected. The Beetle
bypasses it by climbing; the Ladybug ignores it while aloft. The Grasshopper
ignores gates entirely but **not** the One-Hive Rule: a hopper that is the hive's
only bridge may not jump away. Verify the equivalence against Mzinga on random
positions — it is the one rule most people implement twice by accident, and then
get wrong.

## 4. Move generation per bug

Given the current player, for each of their pieces (`A`):

| Bug | Generation |
|---|---|
| Queen | For each of 6 neighbours `B`: empty, `can_slide`, and `A` not a cut vertex after removal. |
| Beetle (ground) | Same as Queen, **plus** every adjacent occupied cell is a legal destination (climb). |
| Beetle (on top, height `h`) | The six neighbours at height `h` (empty → move across; occupied → climb/stack), plus step down to any adjacent ground cell, including surrounded ones. Apply the vertical-gate restriction when moving between two ground cells. |
| Spider | Depth-3 search around the perimeter from `A` (A removed), never revisiting, no immediate backtrack; each step must satisfy `can_slide`; endpoint must differ from start. |
| Soldier Ant | Same perimeter walk, but BFS/DFS to any depth; every reachable empty cell is a destination. |
| Grasshopper | For each of 6 directions: skip the contiguous run of occupied cells (must be ≥1), land on the first empty cell beyond. Occupancy at *any* height blocks. `A` must not be pinned — the jump may not split the hive. |
| Ladybug | First step: any occupied adjacent cell (climb). Second: any occupied cell at that level, or continue over. Third: step down to an empty ground cell adjacent to the second position. Exactly 3 steps, may not end on top. |
| Mosquito | At move time, union the move sets of all adjacent non-Mosquito bugs (plus Queen movement if adjacent to Queen, etc.). If it stands on top: Beetle moves only. Two adjacent Mosquitoes copy only their other neighbours. |
| Pillbug | Queen moves, **or** carry: for each adjacent piece `P` standing alone on the ground (`stack.length === 1`: a piece with something on top of it is in a tower and cannot be lifted; neither can the piece on top), neither covered, `P` not moved last turn, Pillbug not moved last turn, for each empty cell `C` adjacent to the Pillbug and ≠ `P`'s cell: legal if lifting `P` leaves the hive connected and the placement does not violate placement adjacency of the carried piece (Pillbug's carry ignores the placement-adjacency rule, but the destination must be empty and the arrival may not split the hive). |
| Placement (from reserve) | Every empty cell adjacent to ≥1 own top-colour piece and adjacent to **no** enemy top-colour piece. First move of the game: any cell. Queen: forbidden after turn 4; forbidden on turn 1 under the tournament rule. |

Note the asymmetry between **placement** (no enemy contact) and **movement**
(contact is fine, only connectivity and geometry matter). Mixing these two
checks up is the most common source of "why does the engine think this is
legal" bugs.

## 5. Search and evaluation

The search is ordinary game-tree search; nothing Hive-specific is required.
Mzinga caps the width (`MaxBranchingFactor`, 256 by default) rather than the
depth, and that is the right instinct: a midgame position offers 60–140 moves.
What `js/ai.js` does:

- **Iterative deepening** alpha-beta (negamax, fail-soft) with an aspiration
  window of ±60 around the previous iteration's score.
- **No move list is ever truncated.** An earlier version kept only the top
  `6 + 7d` root moves, ordered by a one-ply static eval, and only the top 18/14/
  11/… at interior nodes. That is unsound in a way that cannot be detected from
  inside: when the unique saving move sits below the cut, nothing fails high,
  nothing gets re-searched, and the search reports "every move loses" while
  holding a truncated list. Measured over self-play, 5 of 8 blunders at depth 4
  were exactly that — the only non-losing move ranked 22–159 by static eval.
  Now every root move is searched on every iteration (the tail shallower and
  re-searched on a fail-high), and interior nodes skip only *quiet* moves past
  the width allowance — never a move that touches either Queen.
- **Ordering**: a static move value (is it taking a side of the enemy Queen)
  plus killers per ply plus a history table indexed by bug and move kind.
- **PVS** (null-window re-search), **LMR** (4th move onwards searched a ply or
  two shallower and re-searched at full depth if it beats alpha), **null move**
  at depth ≥ 4 guarded by `evaluate >= beta` and by a Queen-danger test.
- **Queen danger is the "in check" analogue**: while either Queen is two sides
  from being surrounded, the node takes no short cuts. Stockfish skips every
  reduction when in check; this is the same rule.
- **Mate in one** is checked at every node before any pruning, and it verifies
  both that the mover does not open another side on the way in and that the move
  does not close its own Queen's last side. Without those checks the engine
  announced forced wins ("score 1000000") for moves that changed nothing, or
  that drew the game by surrounding both Queens at once.
- **Exact scores before choosing**: the root re-searches its ~8 contenders with
  an open window. Sampling a temperature window over null-window *bounds* is
  how the old bot could pick a move hundreds of centipawns worse than its best.
- **Sampling**: root moves within 15 cp of the best are chosen among at random,
  which stops the bot from replaying one game forever.
- **Transposition table** on a 64-bit Zobrist hash: 953 813 → 434 612 nodes at
  depth 7. The key has to carry the piece that moved last (the Pillbug may not
  carry it), so a plain swapped-order pair is *not* a transposition, and the hit
  rate is lower than a chess engine's. What it did expose is that the root's
  finalists are chosen from fail-soft bounds, which makes the reported score
  more order-dependent than the node counts suggest.

A trick specific to Hive: identical bugs are interchangeable. `wS1` and `wS2` on
the same cell are the same position to an evaluator that only looks at bug type
and cell, so one of the ten legal opening placements collapses to four.

Early in the game a second kind of equivalence appears: the board itself is
symmetric, so moves that are rotations or reflections of each other are the same
position. The hex grid's symmetry group is D6 — twelve elements, six rotations
and six reflections — and the search collapses each orbit to one representative
while the hive has at most two tiles (`js/sym.js`). That is worth a lot: Black's
first reply has six legal cells but one position (42 moves become 7 in the
expansions game), and White's second move has three legal cells but two shapes
(24 become 16: straight on behind White's first tile, or off to one side, the two
sides being mirror images). The check is deliberately limited to the opening: it
costs twelve position keys per node, and past two tiles a symmetric hive is rare
enough that it would only be overhead. Which member of a collapsed orbit is
actually played is chosen at random, so the bot still uses all six cells and the
distribution over the board is unchanged.

The horizon problem is the Queen, not captures. A one-ply search happily walks
into "five sides closed, mate next move", so the evaluation weights the Queen
heavily and the search checks for a mate in one at every node instead of relying
on a quiescence search.

Evaluation features that show up across implementations, and the weights used
here (centipawns, symmetric by construction):

- number of tiles adjacent to the enemy Queen, and how many of those are
  *friendly* (a Queen surrounded mostly by its own tiles is safe-ish; by enemy
  tiles it is dying) — ±34 / ±46 per neighbour;
- a tile standing on the Queen (she is frozen) — −240;
- pinned pieces, and the Queen in particular (no escape square) — −55;
- the Queen still in hand at three tiles out (it must be played now) — −640;
- an Ant that cannot move is nearly a dead piece — −30, +7 when it can;
- Beetles on top of enemy tiles (a frozen enemy tile, for free) — +26;
- pieces still in reserve and the number of cells you may place on — +3 each;
- tempo (whose turn it is) is already in the negamax sign, so it is not a term.

Score conventions are the easiest thing in an engine like this to get backwards,
so they are stated once and never re-derived: every score is **centipawns from
the side to move** (a leaf returns `evaluate(g, g.turn)`, and nested negamax does
all the sign flipping), and `whiteCp` / `whiteScoreOfChild` in `ai.js` are the
only two places where "from White's side" exists at all. The HUD's eval bar uses
the second: the search returns the mover's score for the move it chose, which is
the *negated* value of the child, so the position on screen after that move is
worth `-score` to whoever is to move there. That is why the bar can quote the
last search instead of re-evaluating the board on every repaint, and why it
carries an explicit depth — a score is only as good as the depth behind it.

## 6. Testing strategy

1. **Perft.** Count leaf nodes at depth *n* from fixed positions and compare
   against Mzinga (`MzingaPerft`) or Nokamute. Divergence at depth 1–2 is a
   rule bug; divergence deeper is usually a stack or gate bug.
2. **UHP conformance.** Run `nokamute uhp-debug <your-engine>`; it exercises
   the protocol surface (bad commands, illegal moves, undo, options).
3. **Random playouts against a reference engine.** Thousands of games with a
   seeded RNG; any crash or illegal-move rejection is a found bug.
4. **Golden positions.** Encode the tricky cases as fixtures: a gate that must
   block, a ring that must be movable, a Beetle climb and descent, a Pillbug
   carry that would split the hive, a Mosquito adjacent to two bug types.

## 7. Performance checklist

- No allocation, no `dict`/`HashMap`, no exceptions in the move-generation loop.
- Flat arrays, indices not objects; keep the piece stack in a side array indexed
  by cell.
- Copy-on-make is fine at 22 tiles; "make/unmake" only if profiling says so.
- Precompute the 6 neighbour offsets per coordinate system; avoid trigonometry
  and cube/axial conversions inside the loop.
- Multithread the root (and pondering) before optimising the evaluator.

## 8. Things that bite

- **Queen deadline** counts *your* turns, and turn 1 is excluded under the
  tournament rule.
- **Second player's first move** must touch the first player's tile — the only
  time placement adjacency to an enemy is required.
- **Covered tiles are frozen** but still count for connectivity and for the
  Queen's six neighbours.
- **Beetle colour wins** for placement adjacency: a black Beetle sitting on a
  white tile makes that cell "black" for the no-enemy-contact rule.
- **Pillbug's "last turn"** memory must be per-game-history, not per-position,
  so undo and repetition handling need to keep the last move.
- **Draws**: simultaneous Queen surround and threefold repetition must both be
  represented in the GameState, or your `bestmove` will happily play into a
  loss. Repetition is a property of the *line*, not of the position, so the
  search needs a hash stack to see it.
- **Notation is relative and ambiguous**; canonicalise internally, print
  relative, and accept either direction form on input.
