// `dmn watch` CLI entry point. Builds the host adapter from the loaded
// `dmn.config.ts` + state dirs, mounts the Watch Ink component, and
// wires the appropriate refresh sources. Arg parsing lives here so
// cli.ts only owns the dispatch.

import { render } from "ink";
import { createElement } from "react";
import { join } from "node:path";
import { homedir } from "node:os";
import { getConfig } from "../config.ts";
import { getDefaultStateDirs, type StateDirs } from "../state.ts";
import { FsRunStore, defaultMcpRunsRoot } from "../mcp/run-store.ts";
import { getDefaultLogsRoot } from "../notifier.ts";
import { DEFAULT_EXECUTOR_TYPE } from "../executor/index.ts";
import { Watch } from "./Watch.tsx";
import { buildLoadOpts, createWatchActions } from "./host.ts";
import { watchDirs, watchFile, type RefreshSource } from "./refresh.ts";
import type { WatchRun } from "./types.ts";

export const EXIT_OK = 0;
export const EXIT_VALIDATION = 3;

export type WatchIO = {
    out: (s: string) => void;
    err: (s: string) => void;
};

export type WatchCmdArgs = {
    recent?: boolean;
    help?: boolean;
};

const HELP_TEXT = `dmn watch — live multi-agent run dashboard

Usage:
  dmn watch [--recent]

Flags:
  --recent  Include archived runs whose ended_at falls within the last
            24h. Default: only currently-active runs.

Keybindings:
  j/k/↓/↑   switch active run
  Enter     open the issue (dmn issue show)
  d         show the diff for the issue (dmn diff)
  f         toggle log follow (auto-scroll)
  p         pause / halt the run
  K         kill the container (shift+k — distinct from cursor 'k')
  s         show verdict / status file
  ?         help
  q         quit
`;

export function parseArgs(argv: string[]): WatchCmdArgs | { error: string } {
    const out: WatchCmdArgs = {};
    for (const a of argv) {
        if (a === "--help" || a === "-h") {
            out.help = true;
            continue;
        }
        if (a === "--recent") {
            out.recent = true;
            continue;
        }
        return { error: `unknown argument '${a}'` };
    }
    return out;
}

export type RunWatchDeps = {
    /** Test seam — defaults to `getDefaultStateDirs()`. */
    stateDirs?: StateDirs;
    /** Test seam — defaults to `defaultMcpRunsRoot()`. */
    mcpRunsRoot?: string;
    /** Test seam — defaults to `getDefaultLogsRoot()`. */
    logsRoot?: string;
    /** Repo root for resolving `.worktrees/<slug>`. */
    repoRoot: string;
    /** Mounted render — tests inject a no-op so the function returns
     *  immediately. */
    mount?: typeof render;
};

export async function runWatch(
    argv: string[],
    io: WatchIO,
    deps: RunWatchDeps,
): Promise<number> {
    const parsed = parseArgs(argv);
    if ("error" in parsed) {
        io.err(`error: ${parsed.error}`);
        io.err(HELP_TEXT);
        return EXIT_VALIDATION;
    }
    if (parsed.help) {
        io.out(HELP_TEXT);
        return EXIT_OK;
    }

    const config = getConfig();
    const stateDirs = deps.stateDirs ?? getDefaultStateDirs();
    const mcpRunsRoot = deps.mcpRunsRoot ?? defaultMcpRunsRoot();
    const logsRoot = deps.logsRoot ?? getDefaultLogsRoot();
    const executorLabel = config.executor?.type ?? DEFAULT_EXECUTOR_TYPE;
    const projectStateDir = join(homedir(), ".dmn", config.projectName);
    const mount = deps.mount ?? render;

    const mcpRunStore = new FsRunStore(mcpRunsRoot);
    const loadOpts = buildLoadOpts({
        stateDirs,
        mcpRunsRoot,
        logsRoot,
        repoRoot: deps.repoRoot,
        executorLabel,
        includeRecent: parsed.recent === true,
    });

    const actions = createWatchActions({
        loadOpts,
        mcpRunStore,
        stateDirs,
        statusFile: config.statusFile,
        verdictFile: config.verdictFile,
    });

    const runsRefresh = watchDirs([projectStateDir, mcpRunsRoot]);
    const logRefresh = (run: WatchRun): RefreshSource => {
        if (run.logPath === null) return { subscribe: () => () => {} };
        return watchFile(run.logPath);
    };

    const { waitUntilExit } = mount(
        createElement(Watch, { actions, runsRefresh, logRefresh }),
    );
    await waitUntilExit();
    return EXIT_OK;
}
