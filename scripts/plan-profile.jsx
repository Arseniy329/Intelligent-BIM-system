"use client";

// Temporary development fixture only. See docs/sprint-6-audit/08-performance-results.md.
import { Profiler, useState } from "react";
import { DrawingViewer } from "@/components/drawing/drawing-viewer";
import { INITIAL_PLAN_LAYERS, PlanLayersPanel } from "@/components/drawing/plan-layers";
import { AppShell } from "@/components/layout/app-shell";

function recordCommit(_, phase, duration) {
  window.profile.commits++;
  window.profile.reactMs += duration;
}

export default function ProfilePlan() {
  const [data, setData] = useState(null);
  const [layers, setLayers] = useState(INITIAL_PLAN_LAYERS);
  if (process.env.NODE_ENV !== "development") return null;

  async function toggle() {
    if (data) return setData(null);
    window.profile = { start: performance.now(), commits: 0, reactMs: 0 };
    const response = await fetch("/perf.json");
    if (!response.ok) throw new Error("Missing synthetic fixture");
    setData(await response.json());
  }

  return <AppShell>
    <button id="open" onClick={toggle}>{data ? "Закрити" : "Відкрити"}</button>
    {data && <Profiler id="plan" onRender={recordCommit}>
      <DrawingViewer url="/perf.dxf" {...data} layers={layers} onReady={camera => { window.camera = camera; }} />
      <PlanLayersPanel {...data} value={layers} onChange={setLayers} />
    </Profiler>}
  </AppShell>;
}
