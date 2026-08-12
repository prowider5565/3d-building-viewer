/** Shared raster helpers used by both the ink classifier and room segmentation. */

export interface Rect {
  /** column of the top-left cell */
  x: number;
  /** row of the top-left cell */
  y: number;
  /** width in cells */
  w: number;
  /** height in cells */
  h: number;
}

/**
 * Chebyshev distance from every set pixel to the nearest clear pixel — for ink,
 * that is half the local stroke thickness. Two sweeps; out-of-bounds neighbours
 * are skipped so ink running along the sheet edge is not read as a hairline.
 */
export function distanceTransform(set: Uint8Array, w: number, h: number): Uint16Array {
  const INF = 65535;
  const d = new Uint16Array(w * h);
  for (let i = 0; i < d.length; i++) d[i] = set[i] ? INF : 0;

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (d[i] === 0) continue;
      let best = d[i];
      if (y > 0) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const v = d[(y - 1) * w + nx] + 1;
          if (v < best) best = v;
        }
      }
      if (x > 0) {
        const v = d[i - 1] + 1;
        if (v < best) best = v;
      }
      d[i] = best;
    }
  }

  for (let y = h - 1; y >= 0; y--) {
    for (let x = w - 1; x >= 0; x--) {
      const i = y * w + x;
      if (d[i] === 0) continue;
      let best = d[i];
      if (y < h - 1) {
        for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx;
          if (nx < 0 || nx >= w) continue;
          const v = d[(y + 1) * w + nx] + 1;
          if (v < best) best = v;
        }
      }
      if (x < w - 1) {
        const v = d[i + 1] + 1;
        if (v < best) best = v;
      }
      d[i] = best;
    }
  }

  return d;
}

export interface Component {
  area: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** longest uninterrupted horizontal run of set pixels */
  runH: number;
  /** longest uninterrupted vertical run of set pixels */
  runV: number;
  sumX: number;
  sumY: number;
}

export interface Labelling {
  labels: Int32Array;
  components: Component[];
}

export function labelComponents(
  mask: Uint8Array,
  w: number,
  h: number,
  connectivity: 4 | 8 = 8,
): Labelling {
  const labels = new Int32Array(w * h).fill(-1);
  const stack = new Int32Array(w * h);
  const components: Component[] = [];

  for (let seed = 0; seed < mask.length; seed++) {
    if (!mask[seed] || labels[seed] >= 0) continue;

    const id = components.length;
    const c: Component = {
      area: 0,
      x0: w,
      y0: h,
      x1: -1,
      y1: -1,
      runH: 0,
      runV: 0,
      sumX: 0,
      sumY: 0,
    };
    let top = 0;
    labels[seed] = id;
    stack[top++] = seed;

    while (top > 0) {
      const i = stack[--top];
      const x = i % w;
      const y = (i - x) / w;
      c.area++;
      c.sumX += x;
      c.sumY += y;
      if (x < c.x0) c.x0 = x;
      if (x > c.x1) c.x1 = x;
      if (y < c.y0) c.y0 = y;
      if (y > c.y1) c.y1 = y;

      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          if (connectivity === 4 && dx !== 0 && dy !== 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const n = ny * w + nx;
          if (!mask[n] || labels[n] >= 0) continue;
          labels[n] = id;
          stack[top++] = n;
        }
      }
    }

    components.push(c);
  }

  measureRuns(mask, labels, w, h, components);
  return { labels, components };
}

/** Longest straight runs per component — walls are long and straight, glyphs are not. */
function measureRuns(
  mask: Uint8Array,
  labels: Int32Array,
  w: number,
  h: number,
  components: Component[],
): void {
  for (let y = 0; y < h; y++) {
    let run = 0;
    let id = -1;
    for (let x = 0; x <= w; x++) {
      const i = y * w + x;
      const here = x < w && mask[i] ? labels[i] : -1;
      if (here >= 0 && here === id) {
        run++;
      } else {
        if (id >= 0 && run > components[id].runH) components[id].runH = run;
        id = here;
        run = here >= 0 ? 1 : 0;
      }
    }
    if (id >= 0 && run > components[id].runH) components[id].runH = run;
  }

  for (let x = 0; x < w; x++) {
    let run = 0;
    let id = -1;
    for (let y = 0; y <= h; y++) {
      const i = y * w + x;
      const here = y < h && mask[i] ? labels[i] : -1;
      if (here >= 0 && here === id) {
        run++;
      } else {
        if (id >= 0 && run > components[id].runV) components[id].runV = run;
        id = here;
        run = here >= 0 ? 1 : 0;
      }
    }
    if (id >= 0 && run > components[id].runV) components[id].runV = run;
  }
}

/** Greedy rectangle cover: far fewer boxes than one per cell. */
export function toRects(grid: Uint8Array, cols: number, rows: number): Rect[] {
  const used = new Uint8Array(cols * rows);
  const rects: Rect[] = [];

  for (let y = 0; y < rows; y++) {
    for (let x = 0; x < cols; x++) {
      const start = y * cols + x;
      if (!grid[start] || used[start]) continue;

      let maxX = x;
      while (maxX + 1 < cols) {
        const i = y * cols + maxX + 1;
        if (!grid[i] || used[i]) break;
        maxX++;
      }

      let maxY = y;
      grow: for (let yy = y + 1; yy < rows; yy++) {
        for (let xx = x; xx <= maxX; xx++) {
          const i = yy * cols + xx;
          if (!grid[i] || used[i]) break grow;
        }
        maxY = yy;
      }

      for (let yy = y; yy <= maxY; yy++) {
        for (let xx = x; xx <= maxX; xx++) used[yy * cols + xx] = 1;
      }
      rects.push({ x, y, w: maxX - x + 1, h: maxY - y + 1 });
    }
  }
  return rects;
}
