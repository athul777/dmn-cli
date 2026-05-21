// `dmn init` — render the implement-container and review-container slash-
// command templates from the dmn package into the consumer's `.claude/commands/`
// directory, with `{{PLACEHOLDER}}` substitutions sourced from the consumer's
// `dmn.config.ts`. Local file operation only; no network, no docker, no shared-
// state lock.

import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { type DmnConfig, loadConfig } from "./config.ts";
import { createExecutor } from "./executor/index.ts";

type Argv = {
    subcommand: string | undefined;
    positional: string[];
    flags: Set<string>;
};

const IMPLEMENT_TEMPLATE_FILE = "implement-container.template.md";
const REVIEW_TEMPLATE_FILE = "review-container.template.md";
const IMPLEMENT_OUTPUT_REL = ".claude/commands/implement-container.md";
const REVIEW_OUTPUT_REL = ".claude/commands/review-container.md";

function templatePackDir(templatePack: string): string {
    // Per-executor template packs ship inside the dmn package at
    // <package>/templates/agents/<templatePack>/. import.meta.dir resolves
    // to <package>/src regardless of the caller's cwd.
    return join(import.meta.dir, "..", "templates", "agents", templatePack);
}

/**
 * Substitute every `{{PLACEHOLDER}}` in `template` using values derived from
 * `config`. The conditional browser-verification block — delimited by
 * `<!-- BEGIN BROWSER_VERIFICATION -->` / `<!-- END BROWSER_VERIFICATION -->`
 * — is kept (delimiters stripped) when `config.browserVerification?.enabled`
 * is true, and dropped entirely (block + delimiters + the preceding blank
 * line) otherwise.
 *
 * Throws when any `{{…}}` survives the substitution pass. That indicates a
 * placeholder in the template the substitution table does not know about —
 * a drift between template authoring and renderer wiring that needs human
 * review, not silent passthrough.
 */
export function renderTemplate(template: string, config: DmnConfig): string {
    const browserVerificationEnabled =
        config.browserVerification?.enabled === true;
    let out = template;
    if (browserVerificationEnabled) {
        out = out
            .replace(/<!-- BEGIN BROWSER_VERIFICATION -->\n/g, "")
            .replace(/<!-- END BROWSER_VERIFICATION -->\n?/g, "");
    } else {
        out = out.replace(
            /\n<!-- BEGIN BROWSER_VERIFICATION -->\n[\s\S]*?<!-- END BROWSER_VERIFICATION -->\n?/g,
            "",
        );
    }

    const idPlaceholder = `${config.linearTeamKey}-XX`;
    const triggerGlobs = (config.browserVerification?.triggerGlobs ?? [])
        .map((g) => `- ${g}`)
        .join("\n");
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
        "{{BROWSER_VERIFICATION_TRIGGER_GLOBS}}": triggerGlobs,
    };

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
 * Render the dmn slash-command templates into the consumer's
 * `.claude/commands/` directory.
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
            "[dmn init] template: 'opt-out' — skipping .claude/commands/ render. Author your own implement-container.md and review-container.md.",
        );
        return 0;
    }

    const force = argv.flags.has("--force");
    const executor = createExecutor(config);
    const tDir = templatePackDir(executor.templatePack);

    const items: Array<{ src: string; out: string }> = [
        {
            src: join(tDir, IMPLEMENT_TEMPLATE_FILE),
            out: join(cwd, IMPLEMENT_OUTPUT_REL),
        },
        {
            src: join(tDir, REVIEW_TEMPLATE_FILE),
            out: join(cwd, REVIEW_OUTPUT_REL),
        },
    ];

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
