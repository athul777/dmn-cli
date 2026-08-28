// DMN-3 spike — throwaway. Proves the HEADLESS engine core (no Ink TUIs)
// compiles into a single standalone binary — the shape the real `dmn serve`
// sidecar will take. Imports the engine modules to force them into the bundle,
// then prints their export surface so we can see nothing failed to resolve.
import * as scheduler from "../../src/scheduler.ts";
import * as config from "../../src/config.ts";
import * as state from "../../src/state.ts";
import * as snapshot from "../../src/snapshot.ts";
import * as tracker from "../../src/tracker/index.ts";
import * as vcs from "../../src/vcs/index.ts";
import * as executor from "../../src/executor/index.ts";
import * as workflows from "../../src/workflows/executor.ts";

const mods = { scheduler, config, state, snapshot, tracker, vcs, executor, workflows };
for (const [name, m] of Object.entries(mods)) {
  const keys = Object.keys(m);
  console.log(`[headless] ${name}: ${keys.length} export(s)${keys.length ? " — " + keys.join(", ") : ""}`);
}
console.log("[headless] engine core bundled + booted OK");
