// `dmn doctor` — one-shot pre-flight diagnostic that catches the
// half-dozen ways a host can be misconfigured (no runner image, missing
// Linear token, unwritable state dir, …) before the operator has invested
// minutes into a `dmn run` that fails late. Reports one line per check;
// exits 0 on all-green, 1 on any failure. Warnings (e.g. missing executor
// auth fallback paths) do not influence the exit code — they're informational.

import { promises as fs } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { type DmnConfig, loadConfig } from "./config.ts";
import { createExecutor } from "./executor/index.ts";

export type CheckStatus = "pass" | "fail" | "warn";

export type DoctorCheck = {
    name: string;
    status: CheckStatus;
    message: string;
};

export type CheckOutcome<T = void> =
    | ({ ok: true } & (T extends void ? object : { value: T }))
    | { ok: false; error: string };

/**
 * Injectable side effects. Every check the doctor runs ultimately touches
 * something external (config file, docker daemon, filesystem, Linear API,
 * gh CLI). Splitting them out keeps `runChecks` pure for tests.
 */
export type DoctorDeps = {
    loadConfig: () => Promise<DmnConfig>;
    /** Lists docker image *repository* strings (no tag). Returns either
     *  `{ images }` or `{ images: [], error }` when the daemon is
     *  unreachable. */
    listDockerImages: () => Promise<{ images: string[]; error?: string }>;
    /** Creates `path` if missing and verifies it accepts writes. */
    ensureWritable: (path: string) => Promise<CheckOutcome>;
    /** Asks Linear whether a team with `key` exists for this token. */
    verifyLinearTeam: (token: string, teamKey: string) => Promise<CheckOutcome>;
    /** Returns the resolved gh token, or null if unavailable. */
    resolveGhToken: () => Promise<string | null>;
    /** True when `path` exists and can be read by the current process. */
    fileExists: (path: string) => Promise<boolean>;
    env: NodeJS.ProcessEnv;
    home: string;
};

const CHECK_NAMES_AFTER_CONFIG = [
    "runnerImage built",
    "base image built",
    "state directory writable",
    "Linear token resolves and team key is real",
    "GH token resolves",
    "executor auth",
] as const;

/**
 * Execute every doctor check sequentially and return a uniform list of
 * `DoctorCheck` rows. The first check (config parsing) is special: if it
 * fails, every downstream check is reported as `skipped` so the operator
 * sees the full row layout instead of an abrupt cutoff.
 */
export async function runChecks(deps: DoctorDeps): Promise<DoctorCheck[]> {
    const checks: DoctorCheck[] = [];

    let config: DmnConfig;
    try {
        config = await deps.loadConfig();
        checks.push({
            name: "dmn.config.ts parses",
            status: "pass",
            message: `loaded (projectName: ${config.projectName})`,
        });
    } catch (e) {
        checks.push({
            name: "dmn.config.ts parses",
            status: "fail",
            message: (e as Error).message,
        });
        for (const name of CHECK_NAMES_AFTER_CONFIG) {
            checks.push({
                name,
                status: "fail",
                message: "skipped: dmn.config.ts did not parse",
            });
        }
        return checks;
    }

    const dockerResult = await deps.listDockerImages();
    const runnerImage = config.runnerImage;
    const baseImage = createExecutor(config).imageName;
    if (dockerResult.error !== undefined) {
        const msg = `cannot list docker images: ${dockerResult.error}`;
        checks.push({
            name: "runnerImage built",
            status: "fail",
            message: `'${runnerImage}': ${msg}`,
        });
        checks.push({
            name: "base image built",
            status: "fail",
            message: `'${baseImage}': ${msg}`,
        });
    } else {
        // Index both `repo:tag` and bare `repo` so a tag-pinned config
        // (runnerImage: "x:v1.0.8") and a bare one ("x") both match,
        // regardless of whether the lister emitted tags.
        const images = new Set<string>();
        for (const entry of dockerResult.images) {
            images.add(entry);
            const colon = entry.lastIndexOf(":");
            if (colon > 0) images.add(entry.slice(0, colon));
        }
        checks.push(imagePresenceCheck(runnerImage, images, "runnerImage"));
        checks.push(imagePresenceCheck(baseImage, images, "base image"));
    }

    const stateDir = join(deps.home, ".dmn", config.projectName);
    const writable = await deps.ensureWritable(stateDir);
    checks.push({
        name: "state directory writable",
        status: writable.ok ? "pass" : "fail",
        message: writable.ok ? stateDir : `${stateDir}: ${writable.error}`,
    });

    const linearToken = deps.env.LINEAR_API_TOKEN ?? deps.env.LINEAR_API_KEY;
    if (!linearToken) {
        checks.push({
            name: "Linear token resolves and team key is real",
            status: "fail",
            message: "neither LINEAR_API_TOKEN nor LINEAR_API_KEY is set",
        });
    } else {
        const teamResult = await deps.verifyLinearTeam(
            linearToken,
            config.linearTeamKey,
        );
        checks.push({
            name: "Linear token resolves and team key is real",
            status: teamResult.ok ? "pass" : "fail",
            message: teamResult.ok
                ? `token accepted; team '${config.linearTeamKey}' exists`
                : teamResult.error,
        });
    }

    const ghToken = await deps.resolveGhToken();
    checks.push({
        name: "GH token resolves",
        status: ghToken ? "pass" : "fail",
        message: ghToken
            ? `${deps.env.GH_TOKEN ? "from GH_TOKEN" : "from `gh auth token`"}`
            : "neither GH_TOKEN nor `gh auth token` produced a token",
    });

    checks.push(await executorAuthCheck(config, deps));

    return checks;
}

async function executorAuthCheck(
    config: DmnConfig,
    deps: DoctorDeps,
): Promise<DoctorCheck> {
    const executorType = config.executor?.type ?? "claude-code";
    if (executorType === "codex") {
        return await codexAuthCheck(deps);
    }
    return claudeAuthCheck(deps.env);
}

function claudeAuthCheck(env: NodeJS.ProcessEnv): DoctorCheck {
    if (env.CLAUDE_CODE_OAUTH_TOKEN) {
        return {
            name: "CLAUDE_CODE_OAUTH_TOKEN",
            status: "pass",
            message: "set",
        };
    }
    return {
        name: "CLAUDE_CODE_OAUTH_TOKEN",
        status: "warn",
        message:
            "not set — live runs that rely on interactive Claude auth will hang inside the container",
    };
}

async function codexAuthCheck(deps: DoctorDeps): Promise<DoctorCheck> {
    const openaiApiKey = deps.env.OPENAI_API_KEY;
    const explicitAuthFile = deps.env.CODEX_AUTH_FILE;
    if (explicitAuthFile && explicitAuthFile.length > 0) {
        if (await deps.fileExists(explicitAuthFile)) {
            return {
                name: "Codex auth",
                status: "pass",
                message: "CODEX_AUTH_FILE points to a readable ChatGPT auth file",
            };
        }
        if (openaiApiKey) {
            return {
                name: "Codex auth",
                status: "pass",
                message:
                    "OPENAI_API_KEY is set; CODEX_AUTH_FILE points to a missing file",
            };
        }
        return {
            name: "Codex auth",
            status: "warn",
            message:
                "CODEX_AUTH_FILE points to a missing file; run `codex login`, then export CODEX_AUTH_FILE=\"$HOME/.codex/auth.json\", or set OPENAI_API_KEY for API billing",
        };
    }

    const defaultAuthFile = join(deps.home, ".codex", "auth.json");
    if (await deps.fileExists(defaultAuthFile)) {
        return {
            name: "Codex auth",
            status: "pass",
            message: "$HOME/.codex/auth.json exists from `codex login`",
        };
    }
    if (openaiApiKey) {
        return {
            name: "Codex auth",
            status: "pass",
            message: "OPENAI_API_KEY is set for API-billing fallback",
        };
    }
    return {
        name: "Codex auth",
        status: "warn",
        message:
            "no ChatGPT auth file or OPENAI_API_KEY found; run `codex login`, export CODEX_AUTH_FILE=\"$HOME/.codex/auth.json\", or set OPENAI_API_KEY for API billing",
    };
}

function imagePresenceCheck(
    name: string,
    images: Set<string>,
    label: string,
): DoctorCheck {
    return images.has(name)
        ? {
            name: `${label} built`,
            status: "pass",
            message: `'${name}' found in \`docker images\``,
        }
        : {
            name: `${label} built`,
            status: "fail",
            message:
                `'${name}' not found in \`docker images\` — build it before running dmn`,
        };
}

const STATUS_TAGS: Record<CheckStatus, string> = {
    pass: "[PASS]",
    fail: "[FAIL]",
    warn: "[WARN]",
};

export function formatChecks(checks: DoctorCheck[]): string {
    return checks
        .map((c) => `${STATUS_TAGS[c.status]} ${c.name} — ${c.message}`)
        .join("\n");
}

export function exitCode(checks: DoctorCheck[]): number {
    return checks.some((c) => c.status === "fail") ? 1 : 0;
}

/** Default docker-images lister. Empty list with `error` populated when
 *  the daemon is unreachable so the caller can surface a single failure
 *  message instead of two opaque misses. */
export async function defaultListDockerImages(): Promise<
    { images: string[]; error?: string }
> {
    try {
        const proc = Bun.spawn(
            ["docker", "images", "--format", "{{.Repository}}:{{.Tag}}"],
            { stdout: "pipe", stderr: "pipe" },
        );
        const [outText, errText] = await Promise.all([
            new Response(proc.stdout).text(),
            new Response(proc.stderr).text(),
        ]);
        const code = await proc.exited;
        if (code !== 0) {
            return {
                images: [],
                error: errText.trim() || `docker exited with code ${code}`,
            };
        }
        const images = outText
            .split("\n")
            .map((s) => s.trim())
            .filter((s) => s.length > 0 && !s.startsWith("<none>"));
        return { images };
    } catch (e) {
        return { images: [], error: (e as Error).message };
    }
}

/** Default writable-dir probe. Creates the directory tree if missing and
 *  round-trips a probe file so we exercise the actual write path rather
 *  than trusting a stat() of an existing dir. */
export async function defaultEnsureWritable(path: string): Promise<CheckOutcome> {
    try {
        await fs.mkdir(path, { recursive: true });
        const probe = join(path, ".dmn-doctor-probe");
        await fs.writeFile(probe, "");
        await fs.unlink(probe);
        return { ok: true };
    } catch (e) {
        return { ok: false, error: (e as Error).message };
    }
}

export async function defaultFileExists(path: string): Promise<boolean> {
    try {
        await fs.access(path);
        return true;
    } catch {
        return false;
    }
}

const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

/** Default Linear team verifier. One small GraphQL query; the API call
 *  doubles as a token-validity check (a bad token returns an authentication
 *  error before any team lookup). */
export async function defaultVerifyLinearTeam(
    token: string,
    teamKey: string,
): Promise<CheckOutcome> {
    try {
        const res = await fetch(LINEAR_GRAPHQL_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                "Authorization": token,
            },
            body: JSON.stringify({
                query:
                    `query TeamByKey($key: String!) { teams(filter: { key: { eq: $key } }) { nodes { id key } } }`,
                variables: { key: teamKey },
            }),
        });
        if (!res.ok) {
            return {
                ok: false,
                error: `Linear API HTTP ${res.status}: ${await res.text()}`,
            };
        }
        const json = await res.json() as {
            data?: { teams: { nodes: Array<{ key: string }> } };
            errors?: Array<{ message: string }>;
        };
        if (json.errors && json.errors.length > 0) {
            return {
                ok: false,
                error: `Linear GraphQL errors: ${
                    json.errors.map((e) => e.message).join("; ")
                }`,
            };
        }
        const nodes = json.data?.teams.nodes ?? [];
        if (nodes.length === 0) {
            return {
                ok: false,
                error:
                    `Linear team '${teamKey}' not found — check linearTeamKey and that the token has access`,
            };
        }
        return { ok: true };
    } catch (e) {
        return { ok: false, error: (e as Error).message };
    }
}

/** Default gh-token resolver. Prefers the env var (cheap) and falls back
 *  to shelling out to `gh auth token`. */
export async function defaultResolveGhToken(): Promise<string | null> {
    if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
    try {
        const proc = Bun.spawn(["gh", "auth", "token"], {
            stdout: "pipe",
            stderr: "ignore",
        });
        const out = (await new Response(proc.stdout).text()).trim();
        const code = await proc.exited;
        if (code !== 0 || !out) return null;
        return out;
    } catch {
        return null;
    }
}

/** Top-level CLI entry point. Wires the default side-effecting deps,
 *  prints one line per check, and returns the appropriate exit code. */
export async function doctor(): Promise<number> {
    const checks = await runChecks({
        loadConfig: () => loadConfig(),
        listDockerImages: defaultListDockerImages,
        ensureWritable: defaultEnsureWritable,
        verifyLinearTeam: defaultVerifyLinearTeam,
        resolveGhToken: defaultResolveGhToken,
        fileExists: defaultFileExists,
        env: process.env,
        home: homedir(),
    });
    console.log(formatChecks(checks));
    return exitCode(checks);
}
