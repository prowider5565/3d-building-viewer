import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Scene from "./components/Scene";
import type { Selection } from "./components/Building";
import { analyzePlan, createSamplePlan, loadImageFile, type FloorPlan } from "./lib/floorplan";
import { defaultCloseRadius, segmentUnits } from "./lib/units";
import "./App.css";

const MIN_FLOORS = 1;
const MAX_FLOORS = 30;

function App() {
  const [plan, setPlan] = useState<FloorPlan | null>(null);
  const [floors, setFloors] = useState(4);
  const [wallHeight, setWallHeight] = useState(2.8);
  const [sliceGap, setSliceGap] = useState(2.4);
  const [splitRadius, setSplitRadius] = useState(4);
  const [collapsed, setCollapsed] = useState(false);
  const [autoRotate, setAutoRotate] = useState(true);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);

  const fileInput = useRef<HTMLInputElement>(null);

  const adopt = useCallback((next: FloorPlan) => {
    setPlan(next);
    setSplitRadius(defaultCloseRadius(next));
    setSelection(null);
    setCollapsed(false);
  }, []);

  useEffect(() => {
    try {
      adopt(createSamplePlan());
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [adopt]);

  const units = useMemo(
    () => (plan ? segmentUnits(plan, splitRadius) : []),
    [plan, splitRadius],
  );

  // A finer or coarser split renumbers the units, so any selection is stale.
  useEffect(() => setSelection(null), [units]);

  const pullDistance = useMemo(() => {
    if (!plan) return 6;
    return Math.max(3, Math.max(plan.worldWidth, plan.worldDepth) * 0.5);
  }, [plan]);

  const ingest = useCallback(
    async (file: File) => {
      setBusy(true);
      setError(null);
      try {
        const image = await loadImageFile(file);
        adopt(analyzePlan(image, image.naturalWidth, image.naturalHeight, file.name));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setBusy(false);
      }
    },
    [adopt],
  );

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      setDragging(false);
      const file = event.dataTransfer.files?.[0];
      if (file) void ingest(file);
    },
    [ingest],
  );

  const selected = selection ? units[selection.unit] : null;

  return (
    <main className="app">
      <header className="toolbar">
        <h1>3D Building Viewer</h1>
        <p>Drag to orbit · scroll to zoom · click a unit to pull it out</p>
      </header>

      <div className="body">
        <aside className="panel">
          <section className="group">
            <h2>Floor plan</h2>
            <label
              className={`dropzone${dragging ? " dropzone--active" : ""}`}
              onDragOver={(e) => {
                e.preventDefault();
                setDragging(true);
              }}
              onDragLeave={() => setDragging(false)}
              onDrop={onDrop}
            >
              <input
                ref={fileInput}
                type="file"
                accept="image/*,.png,.jpg,.jpeg,.webp,.gif,.bmp,.svg"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  if (file) void ingest(file);
                  e.target.value = "";
                }}
              />
              <strong>Upload a 2D draft</strong>
              <span>PNG, JPG, WEBP, GIF, BMP or SVG — drop it here or click to browse</span>
            </label>

            {busy && <p className="status">Tracing walls…</p>}
            {error && <p className="status status--error">{error}</p>}

            {plan && (
              <>
                <img
                  className="plan-preview"
                  src={plan.preview}
                  alt={`Classified ink in ${plan.name}`}
                />
                <ul className="legend">
                  <li>
                    <i style={{ background: "#7fb4ff" }} />
                    Walls <b>{plan.ink.wall}</b>
                  </li>
                  <li>
                    <i style={{ background: "#ff7a6b" }} />
                    Text <b>{plan.ink.text}</b>
                  </li>
                  <li>
                    <i style={{ background: "#ffc46b" }} />
                    Details <b>{plan.ink.detail}</b>
                  </li>
                  <li>
                    <i style={{ background: "#5a6274" }} />
                    Noise <b>{plan.ink.noise}</b>
                  </li>
                </ul>
                <dl className="plan-summary">
                  <dt>Source</dt>
                  <dd title={plan.name}>{plan.name}</dd>
                  <dt>Footprint</dt>
                  <dd>
                    {plan.worldWidth.toFixed(1)} × {plan.worldDepth.toFixed(1)} m
                  </dd>
                  <dt>Wall stroke</dt>
                  <dd>{plan.strokeWidth.toFixed(0)} px</dd>
                </dl>
              </>
            )}
          </section>

          <section className="group">
            <h2>Building</h2>

            <label className="field">
              <span>
                Floors <b>{floors}</b>
              </span>
              <input
                type="range"
                min={MIN_FLOORS}
                max={MAX_FLOORS}
                step={1}
                value={floors}
                onChange={(e) => setFloors(Number(e.target.value))}
              />
            </label>

            <label className="field">
              <span>
                Floor height <b>{wallHeight.toFixed(1)} m</b>
              </span>
              <input
                type="range"
                min={2}
                max={6}
                step={0.1}
                value={wallHeight}
                onChange={(e) => setWallHeight(Number(e.target.value))}
              />
            </label>
          </section>

          <section className="group">
            <h2>Slices</h2>

            <button
              type="button"
              className={`collapse-btn${collapsed ? " collapse-btn--on" : ""}`}
              onClick={() => setCollapsed((v) => !v)}
              disabled={!plan}
            >
              {collapsed ? "Rebuild" : "Collapse"}
            </button>

            <label className="field">
              <span>
                Slice gap <b>{sliceGap.toFixed(1)} m</b>
              </span>
              <input
                type="range"
                min={0.5}
                max={8}
                step={0.1}
                value={sliceGap}
                onChange={(e) => setSliceGap(Number(e.target.value))}
              />
            </label>

            <label className="check">
              <input
                type="checkbox"
                checked={autoRotate}
                onChange={(e) => setAutoRotate(e.target.checked)}
              />
              <span>Auto-rotate</span>
            </label>
          </section>

          <section className="group">
            <h2>Units</h2>

            <label className="field">
              <span>
                Split at doorways <b>{splitRadius}</b>
              </span>
              <input
                type="range"
                min={0}
                max={14}
                step={1}
                value={splitRadius}
                onChange={(e) => setSplitRadius(Number(e.target.value))}
              />
            </label>
            <p className="hint">
              Low keeps doorways open, so a whole apartment stays one unit. High seals them and
              every room separates.
            </p>

            <div className="unit-grid">
              {units.map((unit, index) => {
                const active = selection?.unit === index;
                return (
                  <button
                    key={unit.id}
                    type="button"
                    className={`unit-btn${active ? " unit-btn--on" : ""}`}
                    onClick={() =>
                      setSelection(
                        active ? null : { floor: selection?.floor ?? 0, unit: index },
                      )
                    }
                    title={`${unit.area.toFixed(1)} m²`}
                  >
                    {unit.label}
                  </button>
                );
              })}
            </div>

            {selected && selection ? (
              <div className="selection">
                <strong>
                  Level {selection.floor + 1} · Unit {selected.label}
                </strong>
                <span>{selected.area.toFixed(1)} m² enclosed</span>
                <button type="button" className="link" onClick={() => setSelection(null)}>
                  Clear selection
                </button>
              </div>
            ) : (
              <p className="hint">Click a unit in the model to slide it out of the stack.</p>
            )}
          </section>
        </aside>

        <div
          className="viewport"
          onDragOver={(e) => {
            e.preventDefault();
            setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={onDrop}
        >
          {plan ? (
            <Scene
              plan={plan}
              units={units}
              floors={floors}
              wallHeight={wallHeight}
              collapsed={collapsed}
              sliceGap={sliceGap}
              pullDistance={pullDistance}
              autoRotate={autoRotate}
              selection={selection}
              onSelect={setSelection}
            />
          ) : (
            <div className="empty">Upload a 2D building draft to generate a model.</div>
          )}
          {dragging && <div className="drop-overlay">Drop the draft to rebuild</div>}
        </div>
      </div>
    </main>
  );
}

export default App;
