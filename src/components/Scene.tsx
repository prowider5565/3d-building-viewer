import { useEffect, useRef, useState } from "react";
import { Canvas, useFrame, useThree } from "@react-three/fiber";
import { OrbitControls, Grid, ContactShadows } from "@react-three/drei";
import * as THREE from "three";
import type { FloorPlan } from "../lib/floorplan";
import type { Unit } from "../lib/units";
import Building, { type Selection } from "./Building";

export interface SceneProps {
  plan: FloorPlan;
  units: Unit[];
  floors: number;
  wallHeight: number;
  collapsed: boolean;
  sliceGap: number;
  pullDistance: number;
  autoRotate: boolean;
  selection: Selection | null;
  onSelect: (selection: Selection | null) => void;
}

interface RigProps {
  /** current animated height of the stack */
  height: number;
  /** half-diagonal of the footprint */
  radius: number;
  /** changes whenever the framing should be recomputed */
  fitKey: string;
}

type Controls = { target: THREE.Vector3; update: () => void } | null;

/**
 * Keeps the whole stack in frame. Re-fits only when the plan or floor count
 * changes, so manual orbiting and zooming are never fought over.
 */
function CameraRig({ height, radius, fitKey }: RigProps) {
  const camera = useThree((state) => state.camera);
  const controls = useThree((state) => state.controls) as unknown as Controls;
  const fitting = useRef(true);

  useEffect(() => {
    fitting.current = true;
  }, [fitKey]);

  useFrame((_, delta) => {
    if (!controls) return;
    const dt = Math.min(delta, 0.1);
    const centerY = height * 0.45;

    controls.target.y = THREE.MathUtils.damp(controls.target.y, centerY, 3, dt);

    if (fitting.current) {
      const wanted = THREE.MathUtils.clamp(radius * 2.4 + height * 1.1, 8, 400);
      const current = camera.position.distanceTo(controls.target);
      const next = THREE.MathUtils.damp(current, wanted, 3, dt);
      camera.position.sub(controls.target).setLength(next).add(controls.target);
      if (Math.abs(next - wanted) < 0.05) fitting.current = false;
    }

    controls.update();
  });

  return null;
}

export default function Scene({
  plan,
  units,
  floors,
  wallHeight,
  collapsed,
  sliceGap,
  pullDistance,
  autoRotate,
  selection,
  onSelect,
}: SceneProps) {
  const [height, setHeight] = useState(wallHeight * floors);
  const radius = Math.hypot(plan.worldWidth, plan.worldDepth) / 2;

  // Fit the shadow frustum to the stack: a frustum much larger than the model
  // spreads the shadow map too thin and the slabs pick up acne.
  const shadowExtent = Math.max(radius + height * 0.6, 8);
  const lightDistance = shadowExtent * 2.2;

  return (
    <Canvas
      shadows
      camera={{ position: [18, 14, 18], fov: 45 }}
      dpr={[1, 2]}
      onPointerMissed={() => onSelect(null)}
    >
      <color attach="background" args={["#1a1d24"]} />
      <fog attach="fog" args={["#1a1d24", 60, 260]} />

      <hemisphereLight args={["#cfe0ff", "#20242e", 0.7]} />
      <directionalLight
        position={[lightDistance * 0.55, lightDistance, lightDistance * 0.4]}
        intensity={1.4}
        castShadow
        shadow-mapSize={[2048, 2048]}
        shadow-bias={-0.0004}
        shadow-normalBias={0.06}
        shadow-camera-left={-shadowExtent}
        shadow-camera-right={shadowExtent}
        shadow-camera-top={shadowExtent}
        shadow-camera-bottom={-shadowExtent}
        shadow-camera-near={0.5}
        shadow-camera-far={lightDistance * 3}
      />
      <directionalLight position={[-18, 14, -12]} intensity={0.3} />

      <Building
        plan={plan}
        units={units}
        floors={floors}
        wallHeight={wallHeight}
        collapsed={collapsed}
        sliceGap={sliceGap}
        pullDistance={pullDistance}
        selection={selection}
        onSelect={onSelect}
        onHeightChange={setHeight}
      />

      <ContactShadows
        position={[0, 0.01, 0]}
        scale={radius * 4}
        blur={2.4}
        opacity={0.45}
        far={12}
      />

      <Grid
        position={[0, -0.01, 0]}
        args={[80, 80]}
        cellSize={1}
        cellColor="#2a2e38"
        sectionSize={5}
        sectionColor="#3d4352"
        fadeDistance={120}
        fadeStrength={1.5}
        infiniteGrid
      />

      <OrbitControls
        makeDefault
        autoRotate={autoRotate}
        autoRotateSpeed={0.9}
        enableDamping
        minDistance={2}
        maxDistance={400}
        maxPolarAngle={Math.PI / 2 - 0.02}
      />

      <CameraRig height={height} radius={radius} fitKey={`${plan.name}:${plan.cols}x${plan.rows}:${floors}`} />
    </Canvas>
  );
}
