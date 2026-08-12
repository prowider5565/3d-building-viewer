/**
 * Splits a floor plate into individually selectable units.
 *
 * Doorways make every room on a floor one connected space, so a plain flood
 * fill returns a single blob. The standard fix is a morphological close: grow
 * the walls until openings narrower than the chosen door width seal shut, label
 * what is left, then hand the sealed-off band back to the nearest label with a
 * multi-source BFS. Wall cells are handed out the same way, so each unit owns
 * its share of the partitions and pulling one out leaves a clean cavity.
 *
 * The close radius is the granularity dial: small keeps doorways open and a
 * whole apartment stays one unit; large seals them and every room separates.
 */

import { distanceTransform, toRects, type Rect } from "./morphology";
import type { FloorPlan } from "./floorplan";

export interface Unit {
  id: number;
  /** "A", "B", … in reading order */
  label: string;
  wallRects: Rect[];
  slabRects: Rect[];
  /** enclosed floor area in square world units */
  area: number;
  /** world-space centre of the unit, on the floor plane */
  centroid: [number, number];
  /** outward direction to slide the unit when it is pulled out */
  pullDirection: [number, number];
}

/** Door openings are about 0.9 world units (metres) wide. */
export function defaultCloseRadius(plan: FloorPlan): number {
  return Math.min(14, Math.max(2, Math.round(0.9 / (2 * plan.cell))));
}

export function segmentUnits(plan: FloorPlan, closeRadius: number): Unit[] {
  const { cols, rows, wall, solid, cell } = plan;
  const size = cols * rows;

  const interior = new Uint8Array(size);
  let interiorCells = 0;
  for (let i = 0; i < size; i++) {
    if (solid[i] && !wall[i]) {
      interior[i] = 1;
      interiorCells++;
    }
  }

  const owner = new Int32Array(size).fill(-1);
  let unitCount = 0;

  if (interiorCells > 0) {
    // Distance from open floor to the nearest wall or outside edge.
    const clearance = distanceTransform(interior, cols, rows);
    const core = new Uint8Array(size);
    for (let i = 0; i < size; i++) if (interior[i] && clearance[i] > closeRadius) core[i] = 1;

    const seeds = labelCores(core, cols, rows, Math.max(4, interiorCells * 0.004));
    unitCount = seeds.count;
    if (unitCount > 0) expand(seeds.owner, owner, solid, cols, rows);
  }

  if (unitCount === 0) {
    // Nothing enclosed, or the close radius swallowed the plan: one unit.
    for (let i = 0; i < size; i++) if (solid[i]) owner[i] = 0;
    unitCount = 1;
  }

  unitCount = mergeSlivers(owner, interior, cols, rows, unitCount, interiorCells * 0.02);

  return buildUnits(owner, interior, wall, solid, cols, rows, cell, unitCount);
}

/** Connected cores, keeping only those big enough to be a room. */
function labelCores(
  core: Uint8Array,
  cols: number,
  rows: number,
  minArea: number,
): { owner: Int32Array; count: number } {
  const owner = new Int32Array(core.length).fill(-1);
  const stack = new Int32Array(core.length);
  const seen = new Int32Array(core.length).fill(-1);
  let count = 0;

  for (let seed = 0; seed < core.length; seed++) {
    if (!core[seed] || seen[seed] >= 0) continue;

    const cells: number[] = [];
    let top = 0;
    seen[seed] = count;
    stack[top++] = seed;

    while (top > 0) {
      const i = stack[--top];
      cells.push(i);
      const x = i % cols;
      const y = (i - x) / cols;
      const push = (n: number) => {
        if (!core[n] || seen[n] >= 0) return;
        seen[n] = count;
        stack[top++] = n;
      };
      if (x > 0) push(i - 1);
      if (x < cols - 1) push(i + 1);
      if (y > 0) push(i - cols);
      if (y < rows - 1) push(i + cols);
    }

    if (cells.length >= minArea) {
      for (const i of cells) owner[i] = count;
      count++;
    }
  }

  return { owner, count };
}

/** Multi-source BFS: every footprint cell joins its nearest core. */
function expand(
  seedOwner: Int32Array,
  owner: Int32Array,
  solid: Uint8Array,
  cols: number,
  rows: number,
): void {
  const queue = new Int32Array(owner.length);
  let head = 0;
  let tail = 0;

  for (let i = 0; i < owner.length; i++) {
    if (seedOwner[i] >= 0 && solid[i]) {
      owner[i] = seedOwner[i];
      queue[tail++] = i;
    }
  }

  while (head < tail) {
    const i = queue[head++];
    const x = i % cols;
    const y = (i - x) / cols;
    const id = owner[i];
    const visit = (n: number) => {
      if (!solid[n] || owner[n] >= 0) return;
      owner[n] = id;
      queue[tail++] = n;
    };
    if (x > 0) visit(i - 1);
    if (x < cols - 1) visit(i + 1);
    if (y > 0) visit(i - cols);
    if (y < rows - 1) visit(i + cols);
  }
}

/**
 * Folds units too small to be worth selecting into whichever neighbour they
 * share the most boundary with, then renumbers.
 */
function mergeSlivers(
  owner: Int32Array,
  interior: Uint8Array,
  cols: number,
  rows: number,
  count: number,
  minArea: number,
): number {
  if (count <= 1) return count;

  for (let pass = 0; pass < count; pass++) {
    const areas = new Int32Array(count);
    for (let i = 0; i < owner.length; i++) {
      if (owner[i] >= 0 && interior[i]) areas[owner[i]]++;
    }

    let victim = -1;
    for (let u = 0; u < count; u++) {
      if (areas[u] === 0) continue;
      if (areas[u] >= minArea) continue;
      if (victim < 0 || areas[u] < areas[victim]) victim = u;
    }
    if (victim < 0) break;

    const shared = new Int32Array(count);
    for (let i = 0; i < owner.length; i++) {
      if (owner[i] !== victim) continue;
      const x = i % cols;
      const y = (i - x) / cols;
      const tally = (n: number) => {
        if (owner[n] >= 0 && owner[n] !== victim) shared[owner[n]]++;
      };
      if (x > 0) tally(i - 1);
      if (x < cols - 1) tally(i + 1);
      if (y > 0) tally(i - cols);
      if (y < rows - 1) tally(i + cols);
    }

    let best = -1;
    for (let u = 0; u < count; u++) {
      if (u === victim || shared[u] === 0) continue;
      if (best < 0 || shared[u] > shared[best]) best = u;
    }
    if (best < 0) break;

    for (let i = 0; i < owner.length; i++) if (owner[i] === victim) owner[i] = best;
  }

  // Renumber so ids are contiguous again.
  const remap = new Map<number, number>();
  for (let i = 0; i < owner.length; i++) {
    if (owner[i] < 0) continue;
    if (!remap.has(owner[i])) remap.set(owner[i], remap.size);
    owner[i] = remap.get(owner[i])!;
  }
  return remap.size;
}

function buildUnits(
  owner: Int32Array,
  interior: Uint8Array,
  wall: Uint8Array,
  solid: Uint8Array,
  cols: number,
  rows: number,
  cell: number,
  count: number,
): Unit[] {
  const halfW = (cols * cell) / 2;
  const halfD = (rows * cell) / 2;

  const raw = Array.from({ length: count }, () => ({
    wallGrid: new Uint8Array(cols * rows),
    slabGrid: new Uint8Array(cols * rows),
    cells: 0,
    sumX: 0,
    sumY: 0,
    weight: 0,
  }));

  for (let i = 0; i < owner.length; i++) {
    const id = owner[i];
    if (id < 0) continue;
    const unit = raw[id];
    if (solid[i]) unit.slabGrid[i] = 1;
    if (wall[i]) unit.wallGrid[i] = 1;
    if (interior[i]) {
      unit.cells++;
      const x = i % cols;
      unit.sumX += x;
      unit.sumY += (i - x) / cols;
      unit.weight++;
    }
  }

  const units = raw
    .map((u, id) => {
      const w = Math.max(1, u.weight);
      const cx = (u.sumX / w + 0.5) * cell - halfW;
      const cz = (u.sumY / w + 0.5) * cell - halfD;
      return {
        id,
        cx,
        cz,
        area: u.cells * cell * cell,
        wallRects: toRects(u.wallGrid, cols, rows),
        slabRects: toRects(u.slabGrid, cols, rows),
      };
    })
    .filter((u) => u.slabRects.length > 0);

  // Name in reading order: top row of the plan first, then left to right.
  const band = Math.max(cell * 2, (rows * cell) / 6);
  units.sort((a, b) => {
    const rowA = Math.round((a.cz + halfD) / band);
    const rowB = Math.round((b.cz + halfD) / band);
    return rowA !== rowB ? rowA - rowB : a.cx - b.cx;
  });

  return units.map((u, index) => {
    const length = Math.hypot(u.cx, u.cz);
    const direction: [number, number] =
      length < cell ? [1, 0] : [u.cx / length, u.cz / length];
    return {
      id: index,
      label: nameFor(index),
      wallRects: u.wallRects,
      slabRects: u.slabRects,
      area: u.area,
      centroid: [u.cx, u.cz],
      pullDirection: direction,
    };
  });
}

function nameFor(index: number): string {
  const letter = String.fromCharCode(65 + (index % 26));
  const cycle = Math.floor(index / 26);
  return cycle === 0 ? letter : `${letter}${cycle + 1}`;
}
