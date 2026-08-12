import { useEffect, useMemo, useRef } from "react";
import { useFrame, type ThreeEvent } from "@react-three/fiber";
import { Html } from "@react-three/drei";
import * as THREE from "three";
import type { FloorPlan } from "../lib/floorplan";
import type { Unit } from "../lib/units";
import { buildFloorGeometry } from "../lib/geometry";

export interface Selection {
  floor: number;
  unit: number;
}

export interface BuildingProps {
  plan: FloorPlan;
  units: Unit[];
  floors: number;
  wallHeight: number;
  /** true = slice the stack apart, false = solid building */
  collapsed: boolean;
  /** extra vertical gap between slices when fully collapsed, in world units */
  sliceGap: number;
  /** how far a selected unit slides out of the stack, in world units */
  pullDistance: number;
  selection: Selection | null;
  onSelect: (selection: Selection | null) => void;
  /** reports the current animated height so the camera can keep the stack framed */
  onHeightChange?: (height: number) => void;
}

/** Approach rate of the animations — higher is snappier. */
const SLICE_LAMBDA = 3.6;
const PULL_LAMBDA = 5;
/** Per-floor delay, as a fraction of the animation, so slices peel apart. */
const STAGGER = 0.55;

export default function Building({
  plan,
  units,
  floors,
  wallHeight,
  collapsed,
  sliceGap,
  pullDistance,
  selection,
  onSelect,
  onHeightChange,
}: BuildingProps) {
  const geometry = useMemo(
    () => buildFloorGeometry(plan, units, wallHeight),
    [plan, units, wallHeight],
  );
  useEffect(() => () => geometry.dispose(), [geometry]);

  const materials = useMemo(
    () => ({
      wall: new THREE.MeshStandardMaterial({ color: "#d6dae4", roughness: 0.78, metalness: 0.05 }),
      slab: new THREE.MeshStandardMaterial({ color: "#6d7789", roughness: 0.9, metalness: 0.05 }),
      wallHot: new THREE.MeshStandardMaterial({
        color: "#eaf1ff",
        roughness: 0.6,
        metalness: 0.05,
        emissive: "#2f5bd0",
        emissiveIntensity: 0.45,
      }),
      slabHot: new THREE.MeshStandardMaterial({
        color: "#7f93bd",
        roughness: 0.8,
        metalness: 0.05,
        emissive: "#2f5bd0",
        emissiveIntensity: 0.4,
      }),
    }),
    [],
  );
  useEffect(
    () => () => {
      for (const material of Object.values(materials)) material.dispose();
    },
    [materials],
  );

  const levelRefs = useRef<(THREE.Group | null)[]>([]);
  const unitRefs = useRef<(THREE.Group | null)[]>([]);
  const pull = useRef(new Float32Array(0));
  const slice = useRef(0);
  const reportedHeight = useRef(-1);

  const unitCount = units.length;
  const levels = useMemo(() => Array.from({ length: floors }, (_, i) => i), [floors]);

  useEffect(() => {
    pull.current = new Float32Array(floors * unitCount);
  }, [floors, unitCount]);

  useFrame((_, delta) => {
    const dt = Math.min(delta, 0.1);

    // One damped value drives the whole stack, so the slices stay in step even
    // when the button is toggled mid-animation.
    slice.current = THREE.MathUtils.damp(slice.current, collapsed ? 1 : 0, SLICE_LAMBDA, dt);
    const p = slice.current;
    const span = 1 + STAGGER;

    for (let floor = 0; floor < levels.length; floor++) {
      const level = levelRefs.current[floor];
      if (!level) continue;

      // Upper floors start moving slightly later, which reads as the stack
      // peeling apart from the ground up.
      const delay = floors > 1 ? (STAGGER * (floors - 1 - floor)) / (floors - 1) : 0;
      const local = THREE.MathUtils.clamp((p * span - delay) / (span - STAGGER), 0, 1);
      const eased = local * local * (3 - 2 * local);
      level.position.y = floor * geometry.pitch + eased * floor * sliceGap;
    }

    const state = pull.current;
    for (let floor = 0; floor < floors; floor++) {
      for (let u = 0; u < unitCount; u++) {
        const index = floor * unitCount + u;
        const group = unitRefs.current[index];
        if (!group || index >= state.length) continue;

        const target = selection && selection.floor === floor && selection.unit === u ? 1 : 0;
        state[index] = THREE.MathUtils.damp(state[index], target, PULL_LAMBDA, dt);
        const t = state[index];
        if (t < 0.0005 && group.position.lengthSq() === 0) continue;

        const [dx, dz] = units[u].pullDirection;
        const eased = t * t * (3 - 2 * t);
        group.position.set(dx * pullDistance * eased, 0, dz * pullDistance * eased);
      }
    }

    const height = (floors - 1) * (geometry.pitch + p * sliceGap) + geometry.pitch;
    if (Math.abs(height - reportedHeight.current) > 0.01) {
      reportedHeight.current = height;
      onHeightChange?.(height);
    }
  });

  const handleSelect = (floor: number, unit: number) => (event: ThreeEvent<MouseEvent>) => {
    event.stopPropagation();
    const same = selection?.floor === floor && selection?.unit === unit;
    onSelect(same ? null : { floor, unit });
  };

  const setCursor = (over: boolean) => (event: ThreeEvent<PointerEvent>) => {
    event.stopPropagation();
    document.body.style.cursor = over ? "pointer" : "";
  };

  useEffect(() => () => void (document.body.style.cursor = ""), []);

  return (
    <group>
      {levels.map((floor) => (
        <group
          key={floor}
          ref={(node) => {
            levelRefs.current[floor] = node;
          }}
          position={[0, floor * geometry.pitch, 0]}
        >
          {units.map((unit, u) => {
            const active = selection?.floor === floor && selection?.unit === u;
            return (
              <group
                key={unit.id}
                ref={(node) => {
                  unitRefs.current[floor * unitCount + u] = node;
                }}
                onClick={handleSelect(floor, u)}
                onPointerOver={setCursor(true)}
                onPointerOut={setCursor(false)}
              >
                <mesh
                  geometry={geometry.units[u].slab}
                  material={active ? materials.slabHot : materials.slab}
                  castShadow
                  receiveShadow
                />
                <mesh
                  geometry={geometry.units[u].walls}
                  material={active ? materials.wallHot : materials.wall}
                  castShadow
                  receiveShadow
                />
                {active && (
                  <Html
                    position={[unit.centroid[0], geometry.pitch + 0.35, unit.centroid[1]]}
                    center
                    zIndexRange={[8, 0]}
                    className="unit-tag-anchor"
                  >
                    <span className="unit-tag">
                      L{floor + 1} · Unit {unit.label} · {unit.area.toFixed(1)} m²
                    </span>
                  </Html>
                )}
              </group>
            );
          })}

          {collapsed && (
            <Html
              position={[-plan.worldWidth / 2 - 0.4, geometry.slabThickness, plan.worldDepth / 2 + 0.4]}
              center
              zIndexRange={[5, 0]}
              className="floor-tag-anchor"
            >
              <span className="floor-tag">L{floor + 1}</span>
            </Html>
          )}
        </group>
      ))}
    </group>
  );
}
