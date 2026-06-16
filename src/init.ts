// `dmn init` — render the bundled agent prompt templates into the consumer's
// repo, with `{{PLACEHOLDER}}` substitutions sourced from the consumer's
// `dmn.config.ts`. Claude Code templates land under `.claude/commands/`;
// Codex templates land under `.dmn/prompts/`. Local file operation only; no
// network, no docker, no shared-state lock.

import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { type DmnConfig, type ExecutorConfig, loadConfig } from "./config.ts";
import { createExecutor } from "./executor/index.ts";

type Argv = {
    subcommand: string | undefined;
    positional: string[];
    flags: Set<string>;
};

function templatePackDir(templatePack: string): string {
    // Per-executor template packs ship inside the dmn package at
    // <package>/templates/agents/<templatePack>/. import.meta.dir resolves
    // to <package>/src regardless of the caller's cwd.
    return join(import.meta.dir, "..", "templates", "agents", templatePack);
}

const TEMPLATE_EXECUTOR_TYPES: readonly ExecutorConfig["type"][] = [
    "claude-code",
    "codex",
];

/**
 * Substitute every `{{PLACEHOLDER}}` in `template` using values derived from
 * `config`.
 *
 * Throws when any `{{…}}` survives the substitution pass. That indicates a
 * placeholder in the template the substitution table does not know about —
 * a drift between template authoring and renderer wiring that needs human
 * review, not silent passthrough.
 */
export function renderTemplate(template: string, config: DmnConfig): string {
    const idPlaceholder = `${config.linearTeamKey}-XX`;
    const replacements: Record<string, string> = {
        "{{TEAM_KEY}}": config.linearTeamKey,
        "{{TEST_CMD}}": config.testCmd,
        "{{LINT_CMD}}": config.lintCmd,
        "{{BASE_BRANCH_DESC}}": config.baseBranch.source === "literal"
            ? config.baseBranch.value
            : "PHASE_BRANCH (read from CLAUDE.md)",
        "{{BASE_BRANCH_NAME}}": config.baseBranch.source === "literal"
            ? config.baseBranch.value
            : "${PHASE_BRANCH}",
        "{{COMMIT_FORMAT}}": config.commitFormat.replace(
            "{{ID}}",
            idPlaceholder,
        ),
        "{{PR_TITLE_FORMAT}}": config.prTitleFormat.replace(
            "{{ID}}",
            idPlaceholder,
        ),
        "{{PR_BODY_PREFIX}}": config.prBodyPrefix.replace(
            "{{ID}}",
            idPlaceholder,
        ),
        "{{DEV_SERVER_URL}}": config.devServers[0]?.url ??
            "http://localhost:5173/",
    };

    let out = template;
    for (const [placeholder, replacement] of Object.entries(replacements)) {
        out = out.replaceAll(placeholder, replacement);
    }

    if (out.includes("{{")) {
        const orphans = Array.from(
            new Set(out.match(/\{\{[A-Z_]+\}\}/g) ?? []),
        );
        throw new Error(
            `renderTemplate: unresolved placeholder${
                orphans.length === 1 ? "" : "s"
            } after substitution: ${orphans.join(", ")}`,
        );
    }
    return out;
}

/**
 * Render the dmn prompt templates into the consumer repo.
 *
 *   - opt-out (`config.template === 'opt-out'`): skip rendering entirely.
 *   - fresh: write each rendered file under .claude/commands/.
 *   - re-render with no drift: file already matches expected output, skip
 *     writing and log "is up to date".
 *   - drift (file has been hand-edited) without --force: warn and refuse to
 *     overwrite; exits 0 so the wider command still succeeds.
 *   - drift with --force: overwrite and announce.
 */
export async function init(
    argv: Argv,
    cwd: string = process.cwd(),
): Promise<number> {
    let config: DmnConfig;
    try {
        config = await loadConfig(cwd);
    } catch (e) {
        console.error(`error: ${(e as Error).message}`);
        return 1;
    }

    if (config.template === "opt-out") {
        console.log(
            "[dmn init] template: 'opt-out' — skipping prompt render. Author your own executor prompt files.",
        );
        return 0;
    }

    const force = argv.flags.has("--force");

    // Render every bundled executor pack so a single repo can run mixed
    // workflows, e.g. Codex for implementation and Claude Code for review.
    // The manifest is executor-owned because per-CLI output paths differ.
    const items = TEMPLATE_EXECUTOR_TYPES.flatMap((type) => {
        const executor = createExecutor({
            ...config,
            executor: { type },
        });
        const tDir = templatePackDir(executor.templatePack);
        return executor.templateManifest().map((m) => ({
            src: join(tDir, m.src),
            out: join(cwd, m.out),
        }));
    });

    for (const { src, out } of items) {
        const template = await fs.readFile(src, "utf-8");
        const rendered = renderTemplate(template, config);
        const existing = await readIfExists(out);
        if (existing === null) {
            await fs.mkdir(dirname(out), { recursive: true });
            await fs.writeFile(out, rendered, "utf-8");
            console.log(`[dmn init] wrote ${out}`);
            continue;
        }
        if (existing === rendered) {
            console.log(`[dmn init] ${out} is up to date`);
            continue;
        }
        if (!force) {
            console.warn(
                `warning: ${out} has been hand-edited since last render; pass --force to overwrite (your edits will be lost).`,
            );
            continue;
        }
        await fs.mkdir(dirname(out), { recursive: true });
        await fs.writeFile(out, rendered, "utf-8");
        console.log(`[dmn init] overwrote ${out} (--force)`);
    }
    return 0;
}

async function readIfExists(path: string): Promise<string | null> {
    try {
        return await fs.readFile(path, "utf-8");
    } catch {
        return null;
    }
}
