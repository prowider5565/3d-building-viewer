/**
 * Separates structural walls from everything else a draft carries: room
 * labels and dimension strings, furniture, door swings, hatching, scanner
 * speckle and the sheet border.
 *
 * The split is made on three independent signals, because no single one is
 * reliable across drafting styles:
 *
 *   1. Stroke weight — walls are drawn heavy or filled solid; annotation is
 *      hairline. Measured with a distance transform at full pixel resolution.
 *   2. Shape — walls are long straight runs; glyphs are small and squat;
 *      door swings and furniture are short, thin or curved.
 *   3. Layout — glyphs sit in horizontally aligned rows (that is what makes
 *      text text), and structure is connected to, or enclosed by, the shell.
 */

import { distanceTransform, labelComponents, type Component } from "./morphology";

export type InkClass = "wall" | "text" | "detail" | "noise";

export interface InkSummary {
  wall: number;
  text: number;
  detail: number;
  noise: number;
}

export interface Classification {
  /** pixel mask of the ink accepted as structure */
  structure: Uint8Array;
  /** per-pixel class: 0 blank, 1 wall, 2 text, 3 detail, 4 noise */
  classMap: Uint8Array;
  summary: InkSummary;
  /** detected wall stroke width, in source pixels */
  strokeWidth: number;
}

const CLASS_CODE: Record<InkClass, number> = { wall: 1, text: 2, detail: 3, noise: 4 };

const extentOf = (c: Component) => Math.max(c.x1 - c.x0 + 1, c.y1 - c.y0 + 1);
const shortSideOf = (c: Component) => Math.min(c.x1 - c.x0 + 1, c.y1 - c.y0 + 1);
const fillOf = (c: Component) => c.area / ((c.x1 - c.x0 + 1) * (c.y1 - c.y0 + 1));

export function classifyInk(ink: Uint8Array, w: number, h: number): Classification {
  const classMap = new Uint8Array(ink.length);
  const summary: InkSummary = { wall: 0, text: 0, detail: 0, noise: 0 };

  let inkCount = 0;
  for (let i = 0; i < ink.length; i++) if (ink[i]) inkCount++;
  if (inkCount === 0) {
    return { structure: new Uint8Array(ink.length), classMap, summary, strokeWidth: 0 };
  }

  // ---- 1. stroke weight -------------------------------------------------
  const dist = distanceTransform(ink, w, h);
  const hist = new Uint32Array(128);
  for (let i = 0; i < ink.length; i++) if (ink[i]) hist[Math.min(127, dist[i])]++;

  const percentile = (frac: number) => {
    let seen = 0;
    const target = inkCount * frac;
    for (let v = 0; v < hist.length; v++) {
      seen += hist[v];
      if (seen >= target) return v;
    }
    return 1;
  };
  const heavy = percentile(0.95);

  const { heavyMask, thin } = splitByWeight(ink, dist, w, h, heavy, inkCount);

  // ---- 2 & 3. shape and layout ------------------------------------------
  const heavyParts = labelComponents(heavyMask, w, h, 8);
  const thinParts = labelComponents(thin, w, h, 8);

  const heavyClass = classifyStructural(heavyParts.components, w, h);
  const thinClass = classifyAnnotation(thinParts.components, w, h);

  const structure = new Uint8Array(ink.length);
  paint(heavyParts.labels, heavyMask, heavyClass, classMap, structure, summary);
  paint(thinParts.labels, thin, thinClass, classMap, null, summary);

  return { structure, classMap, summary, strokeWidth: Math.max(1, heavy * 2) };
}

/**
 * Splits ink into heavy strokes and hairlines. Wall centrelines are found by
 * eroding, then grown back to exactly their own width so hairlines that merely
 * touch a wall are not dragged along with it. Uniformly thin drawings — hand
 * sketches, single-line CAD exports — have no split to make and pass through.
 */
function splitByWeight(
  ink: Uint8Array,
  dist: Uint16Array,
  w: number,
  h: number,
  heavy: number,
  inkCount: number,
): { heavyMask: Uint8Array; thin: Uint8Array } {
  const all = () => ({ heavyMask: Uint8Array.from(ink), thin: new Uint8Array(ink.length) });
  if (heavy < 2) return all();

  const coreLevel = Math.max(2, heavy * 0.6);
  const inverted = new Uint8Array(ink.length);
  let coreCount = 0;
  for (let i = 0; i < ink.length; i++) {
    const isCore = ink[i] === 1 && dist[i] >= coreLevel;
    inverted[i] = isCore ? 0 : 1;
    if (isCore) coreCount++;
  }
  if (coreCount === 0) return all();

  const spread = distanceTransform(inverted, w, h);
  const radius = Math.ceil(heavy) + 1;

  const heavyMask = new Uint8Array(ink.length);
  const thin = new Uint8Array(ink.length);
  let heavyCount = 0;
  for (let i = 0; i < ink.length; i++) {
    if (!ink[i]) continue;
    if (spread[i] <= radius) {
      heavyMask[i] = 1;
      heavyCount++;
    } else {
      thin[i] = 1;
    }
  }

  // If the "heavy" ink is a small minority the weight split was meaningless.
  return heavyCount >= inkCount * 0.2 ? { heavyMask, thin } : all();
}

/**
 * Heavy ink is wall until proven otherwise: the sheet border, stamps and
 * oversized headings are heavy too, and detached marks far outside the shell
 * are not structure.
 */
function classifyStructural(components: Component[], w: number, h: number): InkClass[] {
  const verdict: InkClass[] = components.map(() => "wall");
  if (components.length === 0) return verdict;

  const maxDim = Math.max(w, h);
  const minExtent = Math.max(4, 0.05 * maxDim);

  // A frame hugging all four edges of the sheet, with something substantial
  // drawn inside it, is a border — not the outline of the building.
  const marginX = w * 0.025;
  const marginY = h * 0.025;
  const largest = components.reduce((a, b) => (b.area > a.area ? b : a));
  components.forEach((c, i) => {
    const hugsSheet =
      c.x0 <= marginX && c.y0 <= marginY && c.x1 >= w - 1 - marginX && c.y1 >= h - 1 - marginY;
    if (!hugsSheet || fillOf(c) > 0.25) return;
    const hasContent = components.some((o, j) => j !== i && o.area >= 0.15 * c.area);
    if (hasContent) verdict[i] = "noise";
  });

  // Too small, or squat and blobby, to be a wall run.
  components.forEach((c, i) => {
    if (verdict[i] !== "wall") return;
    const extent = extentOf(c);
    const straight = Math.max(c.runH, c.runV);
    if (extent < minExtent) verdict[i] = extent < Math.max(3, 0.012 * maxDim) ? "noise" : "detail";
    else if (straight < 0.25 * extent && fillOf(c) > 0.5) verdict[i] = "detail";
  });

  // Structure hangs together: keep the shell, anything comparably large, and
  // anything drawn inside the shell. Drop stray heavy marks outside it.
  const shellIndex = verdict.indexOf("wall") >= 0 ? largestWall(components, verdict) : -1;
  if (shellIndex >= 0) {
    const shell = components[shellIndex];
    components.forEach((c, i) => {
      if (verdict[i] !== "wall" || i === shellIndex) return;
      if (c.area >= 0.15 * shell.area) return;
      const inside = c.x0 >= shell.x0 && c.x1 <= shell.x1 && c.y0 >= shell.y0 && c.y1 <= shell.y1;
      if (!inside) verdict[i] = "detail";
    });
  }

  // Never classify the drawing out of existence.
  if (!verdict.includes("wall") && largest.area > 0) {
    verdict[components.indexOf(largest)] = "wall";
  }
  return verdict;
}

function largestWall(components: Component[], verdict: InkClass[]): number {
  let best = -1;
  for (let i = 0; i < components.length; i++) {
    if (verdict[i] !== "wall") continue;
    if (best < 0 || components[i].area > components[best].area) best = i;
  }
  return best;
}

/**
 * Hairline ink is annotation. Text is picked out of it by the one property
 * that defines a line of text: several similarly-sized compact marks sitting
 * on a shared baseline. Everything else — door swings, furniture outlines,
 * dimension lines, hatching — is a detail; single specks are noise.
 */
function classifyAnnotation(components: Component[], w: number, h: number): InkClass[] {
  const maxDim = Math.max(w, h);
  const specks = Math.max(4, 0.000004 * w * h);
  const glyphMax = Math.max(10, 0.045 * maxDim);

  const verdict: InkClass[] = components.map((c) => {
    const extent = extentOf(c);
    if (c.area < specks || extent < 3) return "noise";
    return "detail";
  });

  const candidates: number[] = [];
  components.forEach((c, i) => {
    if (verdict[i] === "noise") return;
    const boxW = c.x1 - c.x0 + 1;
    const boxH = c.y1 - c.y0 + 1;
    const extent = Math.max(boxW, boxH);
    const aspect = extent / Math.max(1, shortSideOf(c));
    const fill = fillOf(c);
    // A glyph is small, not needle-thin, and covers a fair share of its box.
    if (extent <= glyphMax && aspect <= 6 && fill >= 0.1) candidates.push(i);
  });

  // Group candidates that share a baseline and sit next to each other.
  const parent = new Map<number, number>(candidates.map((i) => [i, i]));
  const find = (i: number): number => {
    let root = i;
    while (parent.get(root) !== root) root = parent.get(root)!;
    while (parent.get(i) !== root) {
      const next = parent.get(i)!;
      parent.set(i, root);
      i = next;
    }
    return root;
  };
  const union = (a: number, b: number) => parent.set(find(a), find(b));

  for (let a = 0; a < candidates.length; a++) {
    const ca = components[candidates[a]];
    const ha = ca.y1 - ca.y0 + 1;
    const midA = (ca.y0 + ca.y1) / 2;
    for (let b = a + 1; b < candidates.length; b++) {
      const cb = components[candidates[b]];
      const hb = cb.y1 - cb.y0 + 1;
      const midB = (cb.y0 + cb.y1) / 2;
      const scale = Math.max(ha, hb);
      if (Math.abs(midA - midB) > 0.55 * scale) continue; // different baseline
      if (scale / Math.max(1, Math.min(ha, hb)) > 3) continue; // wildly different size
      const gap = Math.max(ca.x0, cb.x0) - Math.min(ca.x1, cb.x1);
      if (gap > 1.4 * scale) continue; // too far apart to be one word
      union(candidates[a], candidates[b]);
    }
  }

  const runLength = new Map<number, number>();
  for (const i of candidates) {
    const root = find(i);
    runLength.set(root, (runLength.get(root) ?? 0) + 1);
  }
  for (const i of candidates) {
    if ((runLength.get(find(i)) ?? 0) >= 2) verdict[i] = "text";
  }

  return verdict;
}

function paint(
  labels: Int32Array,
  mask: Uint8Array,
  verdict: InkClass[],
  classMap: Uint8Array,
  structure: Uint8Array | null,
  summary: InkSummary,
): void {
  for (const kind of verdict) summary[kind]++;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    const kind = verdict[labels[i]];
    classMap[i] = CLASS_CODE[kind];
    if (structure && kind === "wall") structure[i] = 1;
  }
}

export const CLASS_COLORS: Record<InkClass, [number, number, number]> = {
  wall: [127, 180, 255],
  text: [255, 122, 107],
  detail: [255, 196, 107],
  noise: [90, 98, 116],
};
