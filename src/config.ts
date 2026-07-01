// Typed dmn configuration loaded from `dmn.config.ts` at the consumer's
// repo root. The orchestrator reads this once at CLI startup and exposes
// the resolved object through `getConfig()` for downstream modules.
//
// Historical note: the equivalent constants used to be hardcoded in the
// mandala-orch source tree under `MANDALA_*` / `.mandala-orch/` / similar.
// POR-163 generalised them so any Linear project (Plexx, Mandala, etc.)
// can ship its own dmn.config.ts without forking the orchestrator.

import { promises as fs } from "node:fs";
import { resolve } from "node:path";
import type { CanonicalStatus, StatusMap } from "./tracker/types.ts";

export type DevServerConfig = {
    /** Health-check URL the runner waits on before exercising the app. */
    url: string;
    /** Shell command the runner entrypoint runs to start the server. */
    startCmd: string;
    /**
     * In-container port the dev server binds to. When omitted, the
     * orchestrator derives it from `url` so the simple case
     * (`http://localhost:5173/`) needs no duplication.
     */
    port?: number;
    /**
     * Host-side port to publish (the left half of `-p HOST:CONTAINER`).
     * When omitted, defaults to `port` — preserving the historical
     * behaviour where host and container ports are equal.
     *
     * Set this to a project-unique value when more than one dmn consumer
     * runs on the same host: two projects defaulting to port 5173 will
     * collide on the host side, but each can publish its in-container
     * 5173 to a distinct host port (e.g. 25173 and 35173) and run in
     * parallel.
     */
    hostPort?: number;
};

export type BaseBranchConfig =
    | { source: "literal"; value: string }
    | { source: "claude-md-phase-branch" };

/** Tracker selection — picks which issue tracker the orchestrator reads
 *  from and writes to. Optional in DmnConfig; defaults to
 *  `{ type: "linear" }` so existing Linear-backed projects continue to
 *  work unchanged. `statusMap` is the canonical → provider-native
 *  translation table; when omitted, each provider supplies its own
 *  default (see `DEFAULT_LINEAR_STATUS_MAP` / `DEFAULT_LOCAL_STATUS_MAP`
 *  in `src/tracker/types.ts`). Provider-specific options (Linear team
 *  key, local tracker directory) live alongside the discriminant. */
export type TrackerConfig =
    | {
        type: "linear";
        statusMap?: StatusMap;
        /** Override the project's default Linear team key for tracker
         *  operations. Defaults to `DmnConfig.linearTeamKey` when unset. */
        teamKey?: string;
    }
    | {
        type: "local";
        statusMap?: StatusMap;
        /** Directory the local tracker reads issue files from. Resolved
         *  relative to the consumer's repo root. Defaults to `.dmn/issues`. */
        dir?: string;
    };

/** Executor selection — picks which agent CLI runs inside the container.
 *  Optional in DmnConfig; defaults to `{ type: "claude-code" }` so existing
 *  configs (and the dmn self-test config) continue to work unchanged.
 *  `codex` (POR-210) is the second concrete executor — added as a proof
 *  of concept so the abstraction stays honest. */
export type ExecutorConfig =
    | {
        type: "claude-code";
        /** Override the executor's default base image (e.g. when the project
         *  ships a custom-built variant of `dmn-runner-base-claude`). */
        imageName?: string;
        /** Forwarded to the agent CLI inside the container. For claude-code,
         *  this becomes `--model <id>`. */
        model?: string;
        /** Effort level forwarded to the agent CLI. For claude-code this
         *  becomes `--effort <level>`. Per-role defaults apply when unset:
         *  implement → "xhigh" (to match ultracode), review → "max". */
        effort?: string;
        /** Ultracode — Claude's xhigh-reasoning + autonomous-workflow
         *  orchestration mode, forwarded as `--settings '{"ultracode":true}'`.
         *  Defaults on for implement steps and off for review when unset;
         *  set explicitly to override (e.g. `false` to disable on implement). */
        ultracode?: boolean;
    }
    | {
        type: "codex";
        /** Override the executor's default base image (e.g. when the project
         *  ships a custom-built variant of `dmn-runner-base-codex`). */
        imageName?: string;
        /** Codex model id (e.g. `gpt-5`, whatever your account is entitled to). */
        model?: string;
        /** Effort/reasoning level forwarded to the Codex CLI. */
        effort?: string;
    };

/**
 * VCS provider selection. GitHub is the only implemented backend today;
 * `gitlab` and `gitea` are placeholders so a typo at config time fails fast
 * (instead of silently falling back to GitHub) and so consumer code can
 * narrow on `config.vcs.type` once the other providers land.
 */
export type VcsConfig =
    | { type: "github" }
    | { type: "gitlab" }
    | { type: "gitea" };

export type DmnConfig = {
    /** Stable slug used in the per-project state dir (~/.dmn/<projectName>/). */
    projectName: string;
    /** Linear team key, e.g. "POR", "MAN", "PLX". */
    linearTeamKey: string;
    /** Docker image tag the runner is built as for this project. */
    runnerImage: string;
    /** Namespace for orchestrator labels — yields "<prefix>/in-phase-run" etc. */
    labelPrefix: string;

    baseBranch: BaseBranchConfig;

    /** Commit-message format. `{{ID}}` placeholder is the Linear identifier. */
    commitFormat: string;
    /** PR-title format. `{{ID}}` placeholder is the Linear identifier. */
    prTitleFormat: string;
    /** Prefix prepended to PR bodies, e.g. "Closes {{ID}}". May be empty. */
    prBodyPrefix: string;

    testCmd: string;
    lintCmd: string;

    devServers: DevServerConfig[];

    /** Controls `dmn init` behaviour (consumed by a later issue). */
    template: "render" | "opt-out";
    /** Status filename written by the runner. Default `.dmn-status.json`. */
    statusFile?: string;
    /** Review verdict filename. Default `.dmn-review-verdict`. */
    verdictFile?: string;
    /** Selects which agent CLI runs inside the container. Optional —
     *  defaults to `{ type: "claude-code" }` when unset. */
    executor?: ExecutorConfig;
    /**
     * VCS provider behind PR / branch / review operations. Optional —
     * defaults to `{ type: "github" }` when omitted, preserving the
     * pre-POR-205 GitHub-hardcoded behaviour.
     */
    vcs?: VcsConfig;

    /** Selects which issue tracker backs this project. Optional —
     *  defaults to `{ type: "linear" }` when unset so existing
     *  Linear-backed projects continue to work without config changes. */
    tracker?: TrackerConfig;
};

let _loaded: DmnConfig | null = null;

/**
 * Dynamically import `dmn.config.ts` from `cwd`, validate it, and cache
 * the result. Subsequent `getConfig()` calls return the cached object.
 *
 * Throws a user-friendly error pointing at the example template when the
 * file is missing, malformed, or missing a required field.
 */
export async function loadConfig(
    cwd: string = process.cwd(),
): Promise<DmnConfig> {
    const configPath = resolve(cwd, "dmn.config.ts");
    try {
        await fs.access(configPath);
    } catch {
        throw new Error(
            `dmn.config.ts not found at ${configPath}. ` +
                `Copy templates/dmn.config.example.ts to your repo root and customise it.`,
        );
    }
    // Bun supports `.ts` modules natively, so a dynamic import works without
    // a transpile step. `?t=` busts Bun's module cache so repeated calls in
    // tests (with different file contents at the same path) see fresh code.
    const mod = await import(`${configPath}?t=${Date.now()}`) as {
        default?: unknown;
    };
    if (!mod.default || typeof mod.default !== "object") {
        throw new Error(
            `dmn.config.ts at ${configPath} must export a default DmnConfig object.`,
        );
    }
    const validated = validateConfig(
        mod.default as Record<string, unknown>,
        configPath,
    );
    _loaded = validated;
    return validated;
}

/**
 * Return the singleton config. Throws when `loadConfig()` has not run yet
 * — surfaces missing initialisation as a loud error instead of silently
 * defaulting to mandala-orch literals.
 */
export function getConfig(): DmnConfig {
    if (_loaded === null) {
        throw new Error(
            "dmn config has not been loaded; call loadConfig() before getConfig().",
        );
    }
    return _loaded;
}

/**
 * Test helper. Allows test files to inject a known config (or clear the
 * singleton) without forcing every consumer to thread an explicit config
 * parameter through their call site.
 */
export function _setConfigForTests(next: DmnConfig | null): void {
    _loaded = next;
}

function validateConfig(
    raw: Record<string, unknown>,
    configPath: string,
): DmnConfig {
    const requiredStringFields: Array<keyof DmnConfig> = [
        "projectName",
        "linearTeamKey",
        "runnerImage",
        "labelPrefix",
        "commitFormat",
        "prTitleFormat",
        "prBodyPrefix",
        "testCmd",
        "lintCmd",
        "template",
    ];
    for (const key of requiredStringFields) {
        const v = raw[key];
        if (typeof v !== "string") {
            throw new Error(
                `dmn.config.ts at ${configPath}: required field '${key}' must be a string (got ${typeOf(v)}).`,
            );
        }
    }
    if (raw.template !== "render" && raw.template !== "opt-out") {
        throw new Error(
            `dmn.config.ts at ${configPath}: template must be 'render' or 'opt-out' (got ${JSON.stringify(raw.template)}).`,
        );
    }
    if (!Array.isArray(raw.devServers)) {
        throw new Error(
            `dmn.config.ts at ${configPath}: required field 'devServers' must be an array.`,
        );
    }
    const baseBranch = raw.baseBranch as
        | { source?: string; value?: string }
        | undefined;
    if (!baseBranch || typeof baseBranch !== "object") {
        throw new Error(
            `dmn.config.ts at ${configPath}: required field 'baseBranch' must be an object.`,
        );
    }
    if (
        baseBranch.source !== "literal" &&
        baseBranch.source !== "claude-md-phase-branch"
    ) {
        throw new Error(
            `dmn.config.ts at ${configPath}: baseBranch.source must be 'literal' or 'claude-md-phase-branch' (got ${JSON.stringify(baseBranch.source)}).`,
        );
    }
    if (baseBranch.source === "literal") {
        if (typeof baseBranch.value !== "string" || baseBranch.value.length === 0) {
            throw new Error(
                `dmn.config.ts at ${configPath}: baseBranch.value must be a non-empty string when baseBranch.source is 'literal'.`,
            );
        }
    }
    if (raw.executor !== undefined) {
        const ex = raw.executor as { type?: unknown } | null;
        if (!ex || typeof ex !== "object") {
            throw new Error(
                `dmn.config.ts at ${configPath}: 'executor' must be an object when present.`,
            );
        }
        if (ex.type !== "claude-code" && ex.type !== "codex") {
            throw new Error(
                `dmn.config.ts at ${configPath}: executor.type must be 'claude-code' or 'codex' (got ${JSON.stringify(ex.type)}).`,
            );
        }
    }
    // Default `vcs` to GitHub when omitted so configs predating POR-205
    // continue to work unmodified.
    if (raw.vcs === undefined) {
        raw.vcs = { type: "github" };
    } else {
        const v = raw.vcs as { type?: unknown };
        if (!v || typeof v !== "object") {
            throw new Error(
                `dmn.config.ts at ${configPath}: 'vcs' must be an object with a 'type' field.`,
            );
        }
        if (v.type !== "github" && v.type !== "gitlab" && v.type !== "gitea") {
            throw new Error(
                `dmn.config.ts at ${configPath}: vcs.type must be one of 'github', 'gitlab', 'gitea' (got ${JSON.stringify(v.type)}).`,
            );
        }
    }
    if (raw.tracker !== undefined) {
        validateTracker(raw.tracker, configPath);
    }
    return raw as unknown as DmnConfig;
}

const CANONICAL_STATUSES: readonly CanonicalStatus[] = [
    "queued",
    "in_progress",
    "in_review",
    "done",
    "needs_human",
    "canceled",
];

function validateTracker(raw: unknown, configPath: string): void {
    if (!raw || typeof raw !== "object") {
        throw new Error(
            `dmn.config.ts at ${configPath}: 'tracker' must be an object when present.`,
        );
    }
    const t = raw as { type?: unknown; statusMap?: unknown };
    if (t.type !== "linear" && t.type !== "local") {
        throw new Error(
            `dmn.config.ts at ${configPath}: tracker.type must be 'linear' or 'local' (got ${JSON.stringify(t.type)}).`,
        );
    }
    if (t.statusMap !== undefined) {
        if (!t.statusMap || typeof t.statusMap !== "object") {
            throw new Error(
                `dmn.config.ts at ${configPath}: tracker.statusMap must be an object when present.`,
            );
        }
        const sm = t.statusMap as Record<string, unknown>;
        for (const key of CANONICAL_STATUSES) {
            if (typeof sm[key] !== "string" || (sm[key] as string).length === 0) {
                throw new Error(
                    `dmn.config.ts at ${configPath}: tracker.statusMap.${key} must be a non-empty string.`,
                );
            }
        }
    }
}

function typeOf(v: unknown): string {
    if (v === null) return "null";
    if (Array.isArray(v)) return "array";
    return typeof v;
}
