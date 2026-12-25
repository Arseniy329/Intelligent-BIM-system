// Run against the temporary local development fixture only. No session or remote API.
const { chromium } = require("playwright");
const fs = require("node:fs");

async function measure(page, cache) {
  let timing;
  async function capture(message) {
    if (message.text().startsWith("[DrawingViewer load]")) {
      timing = await message.args()[1].jsonValue();
    }
  }
  page.on("console", capture);
  try {
    await page.click("#open");
    await page.waitForFunction(() => !!window.camera);
    const metrics = await page.evaluate(async () => {
      const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
      await frame();
      await frame();
      const ready = performance.now() - window.profile.start;
      const frames = [];
      let last = await frame();
      for (let n = 0; n < 18; n++) {
        if (n % 3 === 0) window.camera.zoomBy(n < 9 ? 1.25 : 0.8);
        else window.camera.focusPoint({ x: 40000 + n * 280, y: 22000 });
        const now = await frame();
        frames.push(now - last);
        last = now;
      }
      await frame();
      await frame();
      const net = ext => performance.getEntriesByName(location.origin + "/perf." + ext).at(-1);
      return {
        ready, frames, commits: window.profile.commits, cpu: window.profile.reactMs,
        heap: performance.memory.usedJSHeapSize / 1048576,
        api: net("json").duration, bytes: net("json").decodedBodySize,
        dxf: net("dxf").duration, transfer: net("dxf").transferSize,
        tasks: window.tasks.filter(t => t[0] >= window.profile.start).map(t => t[1]),
      };
    });
    if (timing?.outcome !== "ready") throw new Error("Missing DXF load timing");
    await page.click("#open");
    await page.waitForFunction(() => !window.camera);
    await page.waitForTimeout(300);
    return { cache, ...metrics, timing };
  } finally {
    page.off("console", capture);
  }
}

async function main() {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_EXECUTABLE || undefined,
    args: ["--enable-precise-memory-info"],
  });
  const rows = [];
  try {
    for (let i = 0; i < 3; i++) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 950 } });
      await page.goto("http://127.0.0.1:3117/sprint6-lab");
      await page.waitForTimeout(1200);
      await page.evaluate(() => {
        window.tasks = [];
        new PerformanceObserver(list => {
          for (const entry of list.getEntries()) window.tasks.push([entry.startTime, entry.duration]);
        }).observe({ type: "longtask" });
      });
      for (const cache of ["cold", "warm"]) rows.push({ i, ...await measure(page, cache) });
      await page.close();
    }
    fs.writeFileSync("tmp/sprint6/profile-" + Date.now() + ".json", JSON.stringify(rows, null, 2));
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
