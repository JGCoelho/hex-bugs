// The opponent's search, off the main thread.
//
// A search is not interruptible from the outside: it is plain recursion with a
// deadline it only looks at every 256 nodes. Slicing it into chunks on the main
// thread would mean rewriting negamax as a resumable generator and paying for
// that in every node. Running it here costs one message each way and leaves the
// page completely free -- the board keeps animating and clicks keep landing
// while it thinks. `worker.terminate()` cancels it dead, so a new game or an
// undo does not have to wait for the budget to run out.
//
// The one thing a worker cannot fix by itself is the silence: a level-7 search
// is allowed twenty seconds, and twenty seconds of unchanging screen looks
// exactly like a hung page. So each finished iteration is posted back as
// progress, which is also where the caller's "thinking" line comes from.
//
// The board travels as a snapshot (plain arrays), so the worker owns its own
// Hive and the live game in the page is never touched by the search.
import { Hive } from './rules.js';
import { search } from './ai.js';

self.onmessage = (ev) => {
  const msg = ev.data;
  if (!msg || msg.kind !== 'think') return;
  const game = new Hive(msg.rules);
  game.restore(msg.snapshot);
  const r = search(game, {
    depth: msg.depth,
    timeMs: msg.timeMs,
    onDepth: (p) => self.postMessage({
      kind: 'progress',
      id: msg.id,
      depth: p.depth,
      maxDepth: p.maxDepth,
      nodes: p.nodes,
      ms: p.ms,
    }),
  });
  self.postMessage({
    kind: 'move',
    id: msg.id,
    move: r.move,
    score: r.score,
    depth: r.depth,
    maxDepth: r.maxDepth,
    reason: r.reason,
    nodes: r.nodes,
    ms: r.ms,
  });
};
