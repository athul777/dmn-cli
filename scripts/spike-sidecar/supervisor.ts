// DMN-3 spike — throwaway. Verifies the SUPERVISION mechanics (spawn,
// health-poll, restart-on-crash, kill-on-quit) that Electron's main process
// will use. Uses node:child_process — the identical API available in Electron
// main — so the verified logic transfers directly to DMN-11.
// Run: bun run scripts/spike-sidecar/supervisor.ts dist/health-server
import { spawn, type ChildProcess } from "node:child_process";

const BIN = process.argv[2] ?? "dist/health-server";
const PORT = 7801;
const BASE = `http://localhost:${PORT}`;

let child: ChildProcess | null = null;
let restarts = 0;
let quitting = false;

function start() {
  child = spawn(BIN, [String(PORT)], { stdio: "inherit" });
  console.log(`[supervisor] spawned ${BIN} pid=${child.pid}`);
  child.on("exit", (code, signal) => {
    console.log(`[supervisor] child exited code=${code} signal=${signal}`);
    if (!quitting) {
      restarts++;
      console.log(`[supervisor] crash detected → restart #${restarts} in 250ms`);
      setTimeout(start, 250); // let the port free before rebinding
    }
  });
}

async function waitHealthy(label: string): Promise<boolean> {
  for (let i = 0; i < 50; i++) {
    try {
      const r = await fetch(`${BASE}/health`);
      if (r.ok) { console.log(`[supervisor] ${label}: HEALTHY → ${await r.text()}`); return true; }
    } catch { /* not up yet */ }
    await Bun.sleep(100);
  }
  console.log(`[supervisor] ${label}: NEVER became healthy`);
  return false;
}

start();
const ok1 = await waitHealthy("initial boot");

console.log("[supervisor] → triggering /crash to test restart-on-crash");
try { await fetch(`${BASE}/crash`); } catch { /* connection drops as it exits */ }
await Bun.sleep(600);
const ok2 = await waitHealthy("after crash + auto-restart");

console.log("[supervisor] → simulating app quit (kill child)");
quitting = true;
child?.kill("SIGTERM");
await Bun.sleep(400);
const terminated = !!child && (child.exitCode !== null || child.signalCode !== null);
console.log(`[supervisor] child after quit: ${terminated ? "TERMINATED ✓" : "STILL ALIVE ✗"}`);

console.log(
  `\n[supervisor] RESULT: boot=${ok1 ? "✓" : "✗"} restart-on-crash=${ok2 && restarts > 0 ? "✓" : "✗"} ` +
    `kill-on-quit=${terminated ? "✓" : "✗"} (restarts=${restarts})`,
);
process.exit(ok1 && ok2 && terminated ? 0 : 1);
