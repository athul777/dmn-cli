# Spike: Bun-as-sidecar packaging in Electron (DMN-3)

**Verdict: 🟢 GREEN — de-risked.** The Bun engine can ship as a single compiled binary, be supervised by a parent (Electron) process, and be hardened-runtime signed for notarization. One real sharp edge was found and resolved at the architectural level.

Time-boxed spike. Output is this doc + a throwaway harness under `scripts/spike-sidecar/` (git-ignored binaries land in `dist/`). None of it is wired into CI or the real build.

---

## TL;DR for the dependent issues

- **DMN-6 (`dmn serve`):** give the daemon its **own headless entry point** that imports the engine core but **never imports the Ink TUIs** (`src/watch/*`, `src/board/*`). That is the only thing that blocks `--compile`. See finding #2.
- **DMN-11 (Electron shell):** supervise the binary with `child_process.spawn` (verified mechanics below); sign the nested binary with **hardened runtime + the JIT entitlements** in `scripts/spike-sidecar/entitlements.plist` or notarization will reject/crash it. See finding #4.
- **Frozen-builder pin (roadmap decision #6):** `bun build --compile` is the mechanism. Same command produces both the pinned builder binary and the Electron sidecar.

---

## What was tested

| Harness file | Proves |
|---|---|
| `health-server.ts` | trivial `Bun.serve` daemon stand-in (`/health`, `/crash`, graceful SIGTERM) |
| `headless-entry.ts` | the **engine core** (no Ink) compiles into one binary and boots |
| `supervisor.ts` | spawn → health-poll → restart-on-crash → kill-on-quit, via `node:child_process` |
| `electron-main.js` | the same supervision inside a real Electron main (manual run) |
| `entitlements.plist` | hardened-runtime + JIT entitlements for notarization |

Environment: Bun 1.3.6, macOS arm64.

## Findings

### 1. `bun build --compile` works; ~55 MB, instant startup
A single self-contained binary, no external runtime needed. Build ~110–190 ms; cold start to a served `/health` was **~40 ms**. Size is **~55 MB regardless of entry** (Bun embeds its whole runtime) — 55 MB for the 22-module headless engine, 57 MB for the 814-module TUI cli. Size is Bun-runtime-bound, not code-bound. 55 MB nested in an Electron app (already 100 MB+) is acceptable.

### 2. ⚠️ The Ink TUIs block `--compile` — the daemon must be headless (key finding)
`bun build --compile src/cli.ts` **fails**:
```
error: Could not resolve: "react-devtools-core"  (from node_modules/ink/build/devtools.js)
```
`ink` imports `react-devtools-core` (a dev-only dep) at module load. Two paths evaluated:
- **`--external react-devtools-core`** → compiles, but **crashes at runtime**: `Cannot find package 'react-devtools-core' from '/$bunfs/root'`. Ink loads devtools eagerly, so even `--help` dies. **Not viable** for a shippable binary.
- **Headless entry** (`headless-entry.ts`, imports `scheduler`/`config`/`state`/`snapshot`/`tracker`/`vcs`/`executor`/`workflows` but **no Ink**) → **compiles in 192 ms, boots, loads the entire engine core**. ✅

This aligns with the architecture: the daemon is headless and the TUIs become **daemon clients** (DMN-34). The `dmn serve` entry (DMN-6) must not pull in `src/watch`/`src/board`. The 814→22 module collapse confirms React/Ink is the entire dependency-weight problem, and the daemon sheds all of it.

### 3. Supervision (restart-on-crash, kill-on-quit) — verified ✅
`supervisor.ts` against the compiled `health-server`, using the same `node:child_process` API available in Electron's main:
```
boot=✓  restart-on-crash=✓ (pid 15746 died on /crash → auto-respawned 15761, healthy)  kill-on-quit=✓ (SIGTERM → graceful exit 0)
```
`electron-main.js` wraps the identical logic in `app.whenReady()` / `app.on('before-quit')` for manual confirmation (Electron isn't a project dep; run with `bunx electron@latest`).

### 4. macOS arm64 signing / notarization — path is clear ✅
Concrete results on the compiled binary:
- As produced by `bun --compile`: `flags=0x20002 (adhoc, linker-signed)`, `TeamIdentifier=not set` — i.e. ad-hoc signed, fine for local dev, **not** for distribution.
- Re-signed `codesign --options runtime --entitlements entitlements.plist -s - dmn-headless` → `flags=0x10002 (adhoc, runtime)`, `allow-jit` embedded, **and the binary still boots**.
- **The trap:** Bun embeds **JavaScriptCore**, which JITs. Under the hardened runtime (required for notarization) a JIT binary crashes unless it carries `com.apple.security.cs.allow-jit` + `allow-unsigned-executable-memory`. Those entitlements are in `entitlements.plist` and are confirmed to embed + run.
- **For distribution (DMN-11):** swap the ad-hoc `-s -` for a **Developer ID Application** identity, sign the nested binary as part of the Electron app's signing pass (electron-builder `extraResources` + the binary signed before notarize), then `xcrun notarytool submit` + staple. Cannot exercise end-to-end here (needs an Apple Developer cert), but every mechanical step short of the cert is verified.

### 5. Cross-platform (noted, not solved — per spike scope)
Bun supports cross-target compilation: `bun build --compile --target=bun-darwin-arm64 | bun-darwin-x64 | bun-linux-x64 | bun-windows-x64`, so a CI matrix can emit all platforms from one runner. Signing differs per OS: macOS as above; **Windows** needs Authenticode (EV/OV cert) or SmartScreen warns; **Linux** needs no signing. Validate the Windows/Linux builds when those platforms are targeted.

## 🚩 Forward risk for DMN-6 (untested here — validate first)
The current `loadConfig()` does a **runtime dynamic `import(userConfigPath + '?t=' + Date.now())`** of the user's `dmn.config.ts`. A compiled binary must load that TS file from the user's repo **at runtime, from disk** (it can't be bundled). Two unknowns DMN-6 should test immediately: (a) does a standalone Bun binary execute a runtime `import()` of an on-disk `.ts` file, and (b) does the `?t=` cache-bust query work in that runtime? If not, switch to a config-loading strategy that the compiled runtime supports (e.g. read + `Bun.Transpiler`, or a documented file URL form).

## Recommended build pipeline
```bash
# headless daemon / pinned builder (DMN-6, decision #6)
bun build --compile src/serve/main.ts --outfile dist/dmn          # NB: headless entry, no Ink
# distribution signing (DMN-11)
codesign --force --options runtime --entitlements entitlements.plist \
  -s "Developer ID Application: <TEAM>" dist/dmn
xcrun notarytool submit ... && xcrun stapler staple ...
```

## Reproduce
```bash
bun install
bun build --compile scripts/spike-sidecar/health-server.ts --outfile dist/health-server
bun run scripts/spike-sidecar/supervisor.ts dist/health-server
bun build --compile scripts/spike-sidecar/headless-entry.ts --outfile dist/dmn-headless && ./dist/dmn-headless
# the failing case, for the record:
bun build --compile src/cli.ts --outfile dist/dmn-spike   # ❌ react-devtools-core
```
