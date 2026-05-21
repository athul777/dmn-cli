// Workflow discovery + loading. Resolves a workflow by name from two
// search paths, in order:
//
//   1. `<cwd>/.dmn/workflows/` — user-defined workflows specific to the
//      consumer project. Takes precedence over bundled.
//   2. `<dmn-package>/templates/workflows/` — workflows shipped with dmn
//      (e.g., the standard `implement-review`).
//
// The two-path search means a project can override the bundled
// `implement-review` workflow by dropping a same-named file under
// `.dmn/workflows/` without forking dmn.

import { promises as fs } from "node:fs";
import { join } from "node:path";
import { formatValidationErrors, parseWorkflowFile } from "./parser.ts";
import type { Workflow } from "./types.ts";

export const DEFAULT_WORKFLOW_NAME = "implement-review";
export const USER_WORKFLOWS_REL = ".dmn/workflows";

export type WorkflowSource = "user" | "bundled";

export type WorkflowEntry = {
    name: string;
    source: WorkflowSource;
    path: string;
};

/** Where the bundled workflows live inside the dmn package. */
export function bundledWorkflowsDir(): string {
    // `import.meta.dir` resolves to `<package>/src/workflows`.
    return join(import.meta.dir, "..", "..", "templates", "workflows");
}

/** List every discoverable workflow, user-defined first, then bundled.
 *  When a name appears in both, the user copy wins and the bundled copy
 *  is omitted from the result. */
export async function listWorkflows(
    cwd: string = process.cwd(),
): Promise<WorkflowEntry[]> {
    const seen = new Set<string>();
    const entries: WorkflowEntry[] = [];

    for (const e of await readWorkflowDir(join(cwd, USER_WORKFLOWS_REL))) {
        seen.add(e.name);
        entries.push({ ...e, source: "user" });
    }
    for (const e of await readWorkflowDir(bundledWorkflowsDir())) {
        if (seen.has(e.name)) continue;
        entries.push({ ...e, source: "bundled" });
    }

    entries.sort((a, b) => a.name.localeCompare(b.name));
    return entries;
}

/** Resolve and parse a single workflow by name. Throws when the workflow
 *  is missing in both search paths or fails validation. */
export async function loadWorkflow(
    name: string,
    cwd: string = process.cwd(),
): Promise<Workflow> {
    const candidates = [
        join(cwd, USER_WORKFLOWS_REL, `${name}.yml`),
        join(cwd, USER_WORKFLOWS_REL, `${name}.yaml`),
        join(bundledWorkflowsDir(), `${name}.yml`),
        join(bundledWorkflowsDir(), `${name}.yaml`),
    ];
    for (const p of candidates) {
        let stat;
        try {
            stat = await fs.stat(p);
        } catch (err) {
            if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
            throw err;
        }
        if (!stat.isFile()) continue;
        const res = await parseWorkflowFile(p);
        if (!res.ok) {
            throw new Error(
                `workflow '${name}' at ${p} failed validation:\n${formatValidationErrors(res.errors)}`,
            );
        }
        return res.workflow;
    }
    throw new Error(
        `workflow '${name}' not found in ${USER_WORKFLOWS_REL}/ or bundled templates`,
    );
}

async function readWorkflowDir(
    dir: string,
): Promise<Array<{ name: string; path: string }>> {
    let names: string[];
    try {
        names = await fs.readdir(dir);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
        throw err;
    }
    const out: Array<{ name: string; path: string }> = [];
    for (const f of names) {
        const m = /^(.+)\.ya?ml$/.exec(f);
        if (!m) continue;
        out.push({ name: m[1], path: join(dir, f) });
    }
    return out;
}
