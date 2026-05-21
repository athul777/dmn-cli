// `dmn board` CLI entry point. Builds tracker + vcs from the loaded
// dmn.config.ts, mounts the Ink component, and wires the appropriate
// refresh source for the active tracker. Help / arg parsing lives here
// so cli.ts only owns the dispatch.

import { render } from "ink";
import { createElement } from "react";
import type { DmnConfig } from "../config.ts";
import { loadTracker } from "../tracker/index.ts";
import type { TrackerEnv } from "../tracker/index.ts";
import { createVcsProvider } from "../vcs/index.ts";
import { Board } from "./Board.tsx";
import { createBoardActions } from "./host.ts";
import { localWatchRefresh, pollingRefresh } from "./refresh.ts";

export const EXIT_OK = 0;
export const EXIT_VALIDATION = 3;

export type BoardIO = {
    out: (s: string) => void;
    err: (s: string) => void;
};

export type BoardCmdArgs = {
    project?: string;
    intervalMs?: number;
    help?: boolean;
};

const HELP_TEXT = `dmn board — kanban TUI for issues

Usage:
  dmn board [--project <id>] [--interval <ms>]

Flags:
  --project   Project ID (required for trackers without listAllIssues,
              i.e. the Linear provider). Omitted for the local tracker.
  --interval  Refresh interval in ms (Linear poll, local fallback).
              Default: 30000.

Keybindings:
  j/k/↑/↓     move cursor within a column
  h/l/←/→     switch column
  Enter       open issue detail
  e           edit current issue ($EDITOR)
  n           new issue ($EDITOR)
  t           transition status
  s           start orchestrator on current issue
  r           open PR review pane
  f           filter (project / label / assignee)
  ?           help
  q           quit
`;

export function parseArgs(argv: string[]): BoardCmdArgs | { error: string } {
    const out: BoardCmdArgs = {};
    for (let i = 0; i < argv.length; i++) {
        const a = argv[i];
        if (a === "--help" || a === "-h") {
            out.help = true;
            continue;
        }
        if (a === "--project") {
            const v = argv[i + 1];
            if (v === undefined) return { error: "--project requires a value" };
            out.project = v;
            i++;
            continue;
        }
        if (a.startsWith("--project=")) {
            out.project = a.slice("--project=".length);
            continue;
        }
        if (a === "--interval") {
            const v = argv[i + 1];
            if (v === undefined) return { error: "--interval requires a value" };
            const n = Number.parseInt(v, 10);
            if (!Number.isFinite(n) || n <= 0) {
                return { error: `--interval must be a positive integer (got ${v})` };
            }
            out.intervalMs = n;
            i++;
            continue;
        }
        if (a.startsWith("--interval=")) {
            const v = a.slice("--interval=".length);
            const n = Number.parseInt(v, 10);
            if (!Number.isFinite(n) || n <= 0) {
                return { error: `--interval must be a positive integer (got ${v})` };
            }
            out.intervalMs = n;
            continue;
        }
        return { error: `unknown argument '${a}'` };
    }
    return out;
}

export async function runBoard(
    argv: string[],
    config: DmnConfig,
    env: TrackerEnv,
    io: BoardIO,
    repoRoot: string,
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
    let tracker;
    try {
        tracker = loadTracker(config, env);
    } catch (e) {
        io.err(`error: ${(e as Error).message}`);
        return EXIT_VALIDATION;
    }
    const vcs = createVcsProvider(config.vcs ?? { type: "github" }, {
        cwd: repoRoot,
    });
    const actions = createBoardActions({
        tracker,
        vcs,
        project: parsed.project,
        repoRoot,
    });
    const refresh = tracker.type === "local"
        ? localWatchRefresh(repoRoot)
        : pollingRefresh(parsed.intervalMs ?? 30_000);
    const { waitUntilExit } = render(
        createElement(Board, { actions, refresh }),
    );
    await waitUntilExit();
    return EXIT_OK;
}
