// Piece glyphs: game-icons.net silhouettes (CC BY 3.0) tinted per player.
// The same canvas feeds the 3D tile top (CanvasTexture) and the HTML tray.
import * as THREE from 'three';
import { ART } from './art.js';

const SIZE = 256;

// The glyph canvas covers the tile's top face: 1.6 R across (see glyphGeo in
// scene.js) where R is the hexagon's circumradius. So in canvas pixels the tile
// is R = SIZE / 1.6 across the vertices and R·√3/2 across the flats, and the
// glyph has to fit *that* hexagon — not the square canvas, whose corners stick out
// past the flats. FACE is the tile's face as a share of R: 0.965 for the hairline
// between tiles (SHRINK in scene.js) less the 0.09 the rounded top edge takes off
// it (RIM_OUT), which leaves the face narrower than the widest part of the body.
// The glyph is fitted to the face, so the ink never spills onto the curve.
const FACE = 0.875;
const TILE_R = (SIZE / 1.6) * FACE;           // vertex radius, in canvas px
const TILE_FLAT = TILE_R * Math.sqrt(3) / 2;  // flat-to-centre distance

export const THEME = {
  w: { body: 0xe9e1cd, side: 0xd8cfb8, ink: '#3b3126', css: '#e9e1cd', name: 'White' },
  b: { body: 0x272b33, side: 0x1c2027, ink: '#dbe3f2', css: '#272b33', name: 'Black' },
};

// Not a side: this is the ink of a reserve slot that has run out. It is painted
// into the glyph rather than faded over it, so an empty slot reads as spent at a
// glance instead of as a pale copy of a bug that is still there. `glyphURL(bug,
// 'dead')` is how the tray asks for it; the 3D tiles only ever use the two sides
// above.
export const DEAD_INK = '#e07a92';

function drawGlyph(ctx, bug, ink) {
  const art = ART[bug];
  if (!art) return;
  ctx.save();
  // Fit the glyph's own ink box into the hexagon, centred. Two constraints, both
  // linear in the scale: the box must stay inside the flats horizontally, and its
  // corners must stay inside the sloped top/bottom edges (`z = R − x/√3`). Fitting
  // the square canvas instead is what let tall glyphs poke out of the flats.
  const [bx, by, bw, bh] = art.box || [0, 0, 512, 512];
  const margin = 0.97;   // a hair of table showing keeps the tile readable
  // The stroke straddles the outline, so it adds a little to the ink box -- in
  // the artwork's own units, which are 512 for the silhouettes and 100 for the
  // pillbug, hence a share of the box rather than a fixed number of pixels.
  const pad = Math.max((art.lineWidth || 9) / 2, Math.min(bw, bh) * 0.012);
  const w = bw + pad * 2;
  const h = bh + pad * 2;
  const k = Math.min(
    (2 * TILE_FLAT * margin) / w,                       // inside the flats
    (2 * TILE_R * margin) / (h + w / Math.sqrt(3)),     // inside the slopes
  );
  ctx.translate(SIZE / 2 - (bx + bw / 2) * k, SIZE / 2 - (by + bh / 2) * k);
  ctx.scale(k, k);
  ctx.fillStyle = ink;
  ctx.strokeStyle = ink;
  ctx.lineJoin = 'round';
  ctx.lineCap = 'round';
  // In the artwork's units as well, so it scales with the glyph: 9 evens out the
  // icons that are drawn with thin strokes. The pillbug is line art, so it is
  // stroked and never filled -- filling it would flood the body with ink.
  ctx.lineWidth = art.lineWidth || 9;
  const path = new Path2D(art.d);
  if (art.strokeOnly) {
    ctx.stroke(path);
  } else {
    ctx.fill(path);
    ctx.stroke(path);
  }
  // Small solid details (eyes) that a line drawing cannot carry as a stroke.
  if (art.dots) ctx.fill(new Path2D(art.dots));
  ctx.restore();
}

function render(bug, color, background) {
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext('2d');
  if (background) {
    const theme = THEME[color];
    ctx.fillStyle = '#' + theme.body.toString(16).padStart(6, '0');
    ctx.fillRect(0, 0, SIZE, SIZE);
  }
  drawGlyph(ctx, bug, color === 'dead' ? DEAD_INK : THEME[color].ink);
  return canvas;
}

const textureCache = new Map();
const urlCache = new Map();

export function glyphTexture(bug, color) {
  const k = bug + color;
  if (!textureCache.has(k)) {
    // Transparent: the glyph rides on a plane above the tile body.
    const canvas = render(bug, color, false);
    const tex = new THREE.CanvasTexture(canvas);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.anisotropy = 8;
    textureCache.set(k, tex);
  }
  return textureCache.get(k);
}

export function glyphURL(bug, color) {
  const k = bug + color;
  if (!urlCache.has(k)) urlCache.set(k, render(bug, color, false).toDataURL('image/png'));
  return urlCache.get(k);
}
