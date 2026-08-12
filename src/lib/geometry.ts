import * as THREE from "three";
import type { FloorPlan } from "./floorplan";
import type { Rect } from "./morphology";
import type { Unit } from "./units";

/** Unit-cube corner offsets, one face at a time (4 verts + 2 tris each). */
const FACES: { normal: [number, number, number]; corners: [number, number, number][] }[] = [
  { normal: [0, 1, 0], corners: [[-1, 1, 1], [1, 1, 1], [1, 1, -1], [-1, 1, -1]] },
  { normal: [0, -1, 0], corners: [[-1, -1, -1], [1, -1, -1], [1, -1, 1], [-1, -1, 1]] },
  { normal: [0, 0, 1], corners: [[-1, -1, 1], [1, -1, 1], [1, 1, 1], [-1, 1, 1]] },
  { normal: [0, 0, -1], corners: [[1, -1, -1], [-1, -1, -1], [-1, 1, -1], [1, 1, -1]] },
  { normal: [1, 0, 0], corners: [[1, -1, 1], [1, -1, -1], [1, 1, -1], [1, 1, 1]] },
  { normal: [-1, 0, 0], corners: [[-1, -1, -1], [-1, -1, 1], [-1, 1, 1], [-1, 1, -1]] },
];

/**
 * Builds one merged, indexed geometry out of many axis-aligned boxes. Doing the
 * buffers by hand keeps a few thousand boxes to a single draw call without
 * allocating a BoxGeometry per rectangle.
 */
export function boxesToGeometry(
  rects: Rect[],
  plan: FloorPlan,
  baseY: number,
  height: number,
): THREE.BufferGeometry {
  const geometry = new THREE.BufferGeometry();
  if (rects.length === 0) return geometry;

  const { cell, cols, rows } = plan;
  const offsetX = (cols * cell) / 2;
  const offsetZ = (rows * cell) / 2;

  const vertexCount = rects.length * 24;
  const positions = new Float32Array(vertexCount * 3);
  const normals = new Float32Array(vertexCount * 3);
  const indices = new Uint32Array(rects.length * 36);

  let v = 0;
  let iOut = 0;

  for (const rect of rects) {
    const hx = (rect.w * cell) / 2;
    const hy = height / 2;
    const hz = (rect.h * cell) / 2;
    const cx = (rect.x + rect.w / 2) * cell - offsetX;
    const cy = baseY + hy;
    const cz = (rect.y + rect.h / 2) * cell - offsetZ;

    for (const face of FACES) {
      const first = v;
      for (const corner of face.corners) {
        const p = v * 3;
        positions[p] = cx + corner[0] * hx;
        positions[p + 1] = cy + corner[1] * hy;
        positions[p + 2] = cz + corner[2] * hz;
        normals[p] = face.normal[0];
        normals[p + 1] = face.normal[1];
        normals[p + 2] = face.normal[2];
        v++;
      }
      indices[iOut++] = first;
      indices[iOut++] = first + 1;
      indices[iOut++] = first + 2;
      indices[iOut++] = first;
      indices[iOut++] = first + 2;
      indices[iOut++] = first + 3;
    }
  }

  geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new THREE.BufferAttribute(normals, 3));
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

export interface UnitGeometry {
  slab: THREE.BufferGeometry;
  walls: THREE.BufferGeometry;
}

export interface FloorGeometry {
  /** one entry per selectable unit, in the same order as the units array */
  units: UnitGeometry[];
  /** slab thickness + wall height: the pitch between stacked floors */
  pitch: number;
  slabThickness: number;
  wallHeight: number;
  dispose(): void;
}

/**
 * One geometry pair per unit. A floor is the whole set drawn together, and
 * every floor in the stack reuses the same buffers.
 */
export function buildFloorGeometry(
  plan: FloorPlan,
  units: Unit[],
  wallHeight: number,
): FloorGeometry {
  const slabThickness = Math.max(0.08, wallHeight * 0.06);
  const built = units.map((unit) => ({
    slab: boxesToGeometry(unit.slabRects, plan, 0, slabThickness),
    walls: boxesToGeometry(unit.wallRects, plan, slabThickness, wallHeight),
  }));

  return {
    units: built,
    pitch: slabThickness + wallHeight,
    slabThickness,
    wallHeight,
    dispose() {
      for (const unit of built) {
        unit.slab.dispose();
        unit.walls.dispose();
      }
    },
  };
}
