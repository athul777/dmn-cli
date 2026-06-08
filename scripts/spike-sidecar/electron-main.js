// DMN-3 spike — throwaway. Minimal Electron main that supervises the compiled
// daemon binary the same way the supervisor.ts stand-in does — but inside a
// real Electron process, to confirm window-process ↔ child-process integration.
//
// Electron is intentionally NOT a project dependency. Run manually:
//   cd scripts/spike-sidecar && bunx electron@latest electron-main.js ../../dist/health-server
// macOS: the app has no window, so quit with Cmd-Q (or `kill <electron pid>`)
// to exercise the before-quit teardown.
const { app } = require("electron");
const { spawn } = require("node:child_process");

const BIN = process.argv[2] || "dist/health-server";
const PORT = 7802;
let child = null;
let quitting = false;
let restarts = 0;

function start() {
  child = spawn(BIN, [String(PORT)], { stdio: "inherit" });
  console.log(`[electron] spawned ${BIN} pid=${child.pid}`);
  child.on("exit", (code, signal) => {
    console.log(`[electron] daemon exited code=${code} signal=${signal}`);
    if (!quitting) {
      restarts++;
      console.log(`[electron] restart #${restarts} in 250ms`);
      setTimeout(start, 250);
    }
  });
}

app.whenReady().then(async () => {
  start();
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`http://localhost:${PORT}/health`);
      if (r.ok) { console.log(`[electron] daemon HEALTHY → ${await r.text()}`); break; }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  console.log("[electron] daemon supervised & healthy. Cmd-Q to test teardown; curl /crash to test restart.");
});

app.on("before-quit", () => {
  quitting = true;
  if (child) {
    console.log("[electron] before-quit → SIGTERM daemon");
    child.kill("SIGTERM");
  }
});
