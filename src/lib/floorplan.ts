/**
 * Turns a 2D building draft (any raster image the browser can decode) into an
 * occupancy grid, then into a compact set of rectangles that can be extruded
 * into walls and floor slabs.
 *
 * Pipeline:
 *   image -> luminance -> Otsu threshold -> ink
 *         -> classifier (walls vs text / details / noise, see ./classify)
 *         -> downsampled grid -> despeckle -> crop -> enclosed footprint
 *         -> greedy rectangles
 */

import { classifyInk, CLASS_COLORS, type InkSummary } from "./classify";
import { labelComponents, toRects, type Rect } from "./morphology";

export type { Rect };

export interface FloorPlan {
  name: string;
  /** grid columns (maps to world X) */
  cols: number;
  /** grid rows (maps to world Z) */
  rows: number;
  /** world units per grid cell */
  cell: number;
  /** 1 where a wall stands */
  wall: Uint8Array;
  /** 1 for the building footprint: walls plus everything they enclose */
  solid: Uint8Array;
  /** extruded wall rectangles */
  wallRects: Rect[];
  /** footprint rectangles */
  slabRects: Rect[];
  wallCells: number;
  solidCells: number;
  /** what the classifier made of the drawing */
  ink: InkSummary;
  /** detected wall stroke width in source pixels */
  strokeWidth: number;
  /** data URL of the classified drawing, for the UI thumbnail */
  preview: string;
  worldWidth: number;
  worldDepth: number;
}

export interface AnalyzeOptions {
  /** grid cells along the longest side */
  resolution?: number;
  /** world units along the longest side */
  worldSize?: number;
  /** fraction of wall pixels needed before a cell counts as wall */
  coverage?: number;
}

/** Longest side the source image is sampled at before thresholding. */
const MAX_SAMPLE = 1000;

export function loadImageFile(file: File): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error(`"${file.name}" could not be decoded as an image.`));
    };
    img.src = url;
  });
}

function otsuThreshold(hist: Uint32Array, total: number): number {
  let sum = 0;
  for (let i = 0; i < 256; i++) sum += i * hist[i];

  let sumB = 0;
  let weightB = 0;
  let best = -1;
  let threshold = 127;

  for (let t = 0; t < 256; t++) {
    weightB += hist[t];
    if (weightB === 0) continue;
    const weightF = total - weightB;
    if (weightF === 0) break;

    sumB += t * hist[t];
    const meanB = sumB / weightB;
    const meanF = (sum - sumB) / weightF;
    const between = weightB * weightF * (meanB - meanF) * (meanB - meanF);
    if (between > best) {
      best = between;
      threshold = t;
    }
  }
  return threshold;
}

/**
 * Drops lone specks left over by JPEG artefacts and dithering, without eating
 * single-cell-wide walls (a wall cell always has at least two neighbours).
 */
function despeckle(grid: Uint8Array, cols: number, rows: number): Uint8Array {
  const out = new Uint8Array(grid);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const i = y * cols + x;
      if (!grid[i]) continue;
      let neighbours = 0;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= cols || ny >= rows) continue;
          if (grid[ny * cols + nx]) neighbours++;
        }
      }
      if (neighbours < 2) out[i] = 0;
    }
  }
  return out;
}

/**
 * A second, coarser pass of the classifier's connectivity rule, applied after
 * downsampling: keep the shell, anything comparably large, and anything inside
 * the shell's bounds.
 */
function keepStructure(grid: Uint8Array, cols: number, rows: number): Uint8Array {
  const { labels, components } = labelComponents(grid, cols, rows, 8);
  if (components.length === 0) return grid;

  let main = 0;
  for (let i = 1; i < components.length; i++) {
    if (components[i].area > components[main].area) main = i;
  }
  const shell = components[main];
  const minExtent = Math.max(3, Math.round(0.06 * Math.max(cols, rows)));

  const keep = components.map((c, i) => {
    if (i === main) return true;
    const extent = Math.max(c.x1 - c.x0 + 1, c.y1 - c.y0 + 1);
    if (extent < minExtent) return false;
    if (c.area >= 0.15 * shell.area) return true;
    return c.x0 >= shell.x0 && c.x1 <= shell.x1 && c.y0 >= shell.y0 && c.y1 <= shell.y1;
  });

  const out = new Uint8Array(grid.length);
  for (let i = 0; i < grid.length; i++) if (grid[i] && keep[labels[i]]) out[i] = 1;
  return out;
}

/** Marks every cell not reachable from the border, i.e. enclosed by walls. */
function fillEnclosed(wall: Uint8Array, cols: number, rows: number): Uint8Array {
  const outside = new Uint8Array(cols * rows);
  const stack = new Int32Array(cols * rows);
  let top = 0;

  const push = (i: number) => {
    if (wall[i] || outside[i]) return;
    outside[i] = 1;
    stack[top++] = i;
  };

  for (let x = 0; x < cols; x++) {
    push(x);
    push((rows - 1) * cols + x);
  }
  for (let y = 0; y < rows; y++) {
    push(y * cols);
    push(y * cols + cols - 1);
  }

  while (top > 0) {
    const i = stack[--top];
    const x = i % cols;
    const y = (i - x) / cols;
    if (x > 0) push(i - 1);
    if (x < cols - 1) push(i + 1);
    if (y > 0) push(i - cols);
    if (y < rows - 1) push(i + cols);
  }

  const solid = new Uint8Array(cols * rows);
  for (let i = 0; i < solid.length; i++) solid[i] = wall[i] || !outside[i] ? 1 : 0;
  return solid;
}

/**
 * Footprint fallback for drafts whose outline is not watertight (dashed walls,
 * doorways cut through the shell): the intersection of the per-row and
 * per-column spans between the outermost wall cells.
 */
function spanFill(wall: Uint8Array, cols: number, rows: number): Uint8Array {
  const rowMask = new Uint8Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    let first = -1;
    let last = -1;
    for (let x = 0; x < cols; x++) {
      if (wall[y * cols + x]) {
        if (first < 0) first = x;
        last = x;
      }
    }
    if (first < 0) continue;
    for (let x = first; x <= last; x++) rowMask[y * cols + x] = 1;
  }

  const solid = new Uint8Array(cols * rows);
  for (let x = 0; x < cols; x++) {
    let first = -1;
    let last = -1;
    for (let y = 0; y < rows; y++) {
      if (wall[y * cols + x]) {
        if (first < 0) first = y;
        last = y;
      }
    }
    if (first < 0) continue;
    for (let y = first; y <= last; y++) {
      const i = y * cols + x;
      if (rowMask[i]) solid[i] = 1;
    }
  }

  for (let i = 0; i < solid.length; i++) if (wall[i]) solid[i] = 1;
  return solid;
}

/** Renders the classified drawing, colour-coded by class, as a thumbnail. */
function makePreview(classMap: Uint8Array, w: number, h: number): string {
  const source = document.createElement("canvas");
  source.width = w;
  source.height = h;
  const sctx = source.getContext("2d");
  if (!sctx) return "";

  const image = sctx.createImageData(w, h);
  const palette = [
    [18, 20, 26],
    CLASS_COLORS.wall,
    CLASS_COLORS.text,
    CLASS_COLORS.detail,
    CLASS_COLORS.noise,
  ];
  for (let i = 0, p = 0; i < classMap.length; i++, p += 4) {
    const [r, g, b] = palette[classMap[i]] ?? palette[0];
    image.data[p] = r;
    image.data[p + 1] = g;
    image.data[p + 2] = b;
    image.data[p + 3] = 255;
  }
  sctx.putImageData(image, 0, 0);

  const scale = Math.min(1, 240 / Math.max(w, h));
  const out = document.createElement("canvas");
  out.width = Math.max(1, Math.round(w * scale));
  out.height = Math.max(1, Math.round(h * scale));
  const octx = out.getContext("2d");
  if (!octx) return source.toDataURL("image/png");
  octx.fillStyle = "#12141a";
  octx.fillRect(0, 0, out.width, out.height);
  octx.drawImage(source, 0, 0, out.width, out.height);
  return out.toDataURL("image/png");
}

export function analyzePlan(
  source: CanvasImageSource,
  sourceWidth: number,
  sourceHeight: number,
  name: string,
  options: AnalyzeOptions = {},
): FloorPlan {
  const resolution = options.resolution ?? 150;
  const worldSize = options.worldSize ?? 16;
  const coverage = options.coverage ?? 0.14;

  const srcW = sourceWidth || 1024;
  const srcH = sourceHeight || 1024;
  const scale = Math.min(1, MAX_SAMPLE / Math.max(srcW, srcH));
  const w = Math.max(2, Math.round(srcW * scale));
  const h = Math.max(2, Math.round(srcH * scale));

  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("This browser blocked 2D canvas access, so the draft cannot be read.");

  // Flatten transparency onto white so line-art PNGs behave like scans.
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(source, 0, 0, w, h);

  const pixels = ctx.getImageData(0, 0, w, h).data;
  const lum = new Uint8Array(w * h);
  const hist = new Uint32Array(256);
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    const v = (pixels[p] * 299 + pixels[p + 1] * 587 + pixels[p + 2] * 114) / 1000;
    const q = v > 255 ? 255 : v < 0 ? 0 : v | 0;
    lum[i] = q;
    hist[q]++;
  }

  const threshold = otsuThreshold(hist, lum.length);
  let darkCount = 0;
  for (let i = 0; i < lum.length; i++) if (lum[i] <= threshold) darkCount++;

  // Walls are the ink, i.e. whichever class covers less of the sheet. This
  // handles both dark-on-white drafts and inverted/blueprint styles.
  const wallsAreDark = darkCount <= lum.length / 2;
  const ink = new Uint8Array(lum.length);
  for (let i = 0; i < lum.length; i++) {
    const dark = lum[i] <= threshold;
    ink[i] = dark === wallsAreDark ? 1 : 0;
  }

  const classified = classifyInk(ink, w, h);
  const mask = classified.structure;

  // Downsample by wall coverage per block so hairline walls survive.
  const pxPerCell = Math.max(w, h) / resolution;
  const cols0 = Math.max(3, Math.round(w / pxPerCell));
  const rows0 = Math.max(3, Math.round(h / pxPerCell));
  let grid = new Uint8Array(cols0 * rows0);

  for (let cy = 0; cy < rows0; cy++) {
    const y0 = Math.floor((cy * h) / rows0);
    const y1 = Math.max(y0 + 1, Math.floor(((cy + 1) * h) / rows0));
    for (let cx = 0; cx < cols0; cx++) {
      const x0 = Math.floor((cx * w) / cols0);
      const x1 = Math.max(x0 + 1, Math.floor(((cx + 1) * w) / cols0));
      let hits = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) hits += mask[row + x];
      }
      if (hits / ((x1 - x0) * (y1 - y0)) >= coverage) grid[cy * cols0 + cx] = 1;
    }
  }

  grid = despeckle(grid, cols0, rows0);
  grid = keepStructure(grid, cols0, rows0);

  // Crop to the drawing, leaving a one-cell margin.
  let minX = cols0;
  let minY = rows0;
  let maxX = -1;
  let maxY = -1;
  for (let y = 0; y < rows0; y++) {
    for (let x = 0; x < cols0; x++) {
      if (!grid[y * cols0 + x]) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) {
    throw new Error("No walls found in that draft — try a cleaner line drawing with more contrast.");
  }

  minX = Math.max(0, minX - 1);
  minY = Math.max(0, minY - 1);
  maxX = Math.min(cols0 - 1, maxX + 1);
  maxY = Math.min(rows0 - 1, maxY + 1);

  const cols = maxX - minX + 1;
  const rows = maxY - minY + 1;
  const wall = new Uint8Array(cols * rows);
  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      wall[y * cols + x] = grid[(y + minY) * cols0 + (x + minX)];
    }
  }

  let solid = fillEnclosed(wall, cols, rows);
  let solidCells = 0;
  for (let i = 0; i < solid.length; i++) solidCells += solid[i];

  // A leaky outline floods the whole plan, leaving the slab equal to the walls.
  if (solidCells < 0.2 * cols * rows) {
    solid = spanFill(wall, cols, rows);
    solidCells = 0;
    for (let i = 0; i < solid.length; i++) solidCells += solid[i];
  }

  let wallCells = 0;
  for (let i = 0; i < wall.length; i++) wallCells += wall[i];

  const cell = worldSize / Math.max(cols, rows);

  return {
    name,
    cols,
    rows,
    cell,
    wall,
    solid,
    wallRects: toRects(wall, cols, rows),
    slabRects: toRects(solid, cols, rows),
    wallCells,
    solidCells,
    ink: classified.summary,
    strokeWidth: classified.strokeWidth,
    preview: makePreview(classified.classMap, w, h),
    worldWidth: cols * cell,
    worldDepth: rows * cell,
  };
}

/** A small built-in draft so the viewer has something to show on first run. */
export function createSamplePlan(): FloorPlan {
  const w = 1000;
  const h = 720;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("This browser blocked 2D canvas access.");

  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, w, h);
  ctx.strokeStyle = "#111111";

  // Shell and party walls, drawn heavy.
  ctx.lineWidth = 14;
  ctx.strokeRect(90, 80, 820, 560);
  ctx.beginPath();
  ctx.moveTo(500, 80);
  ctx.lineTo(500, 640);
  ctx.stroke();

  // Partitions inside each unit, with door gaps.
  ctx.lineWidth = 9;
  ctx.beginPath();
  ctx.moveTo(90, 380);
  ctx.lineTo(250, 380);
  ctx.moveTo(330, 380);
  ctx.lineTo(500, 380);
  ctx.moveTo(300, 380);
  ctx.lineTo(300, 640);
  ctx.moveTo(500, 300);
  ctx.lineTo(700, 300);
  ctx.moveTo(780, 300);
  ctx.lineTo(910, 300);
  ctx.moveTo(700, 300);
  ctx.lineTo(700, 640);
  ctx.stroke();

  // Annotation the classifier is expected to reject.
  ctx.lineWidth = 2;
  ctx.strokeRect(130, 130, 150, 90);
  ctx.beginPath();
  ctx.arc(300, 380, 70, -Math.PI / 2, 0);
  ctx.moveTo(90, 40);
  ctx.lineTo(910, 40);
  ctx.stroke();
  ctx.fillStyle = "#111111";
  ctx.font = "24px sans-serif";
  ctx.fillText("UNIT A", 150, 300);
  ctx.fillText("UNIT B", 560, 500);
  ctx.fillText("8.20 m", 460, 30);

  return analyzePlan(canvas, w, h, "Sample plan");
}
