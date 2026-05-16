// Issue linter for the canonical Linear-issue template at
// .claude/templates/linear-issue.md. Pure function over a markdown body
// plus an injected fileExists callback — the CLI wires the real I/O so
// tests can exercise rule logic without touching the filesystem or
// Linear's API.

export type LintSeverity = "error" | "warning";

export type LintFinding = {
    severity: LintSeverity;
    rule: string;
    message: string;
};

export type LintReport = {
    ok: boolean;
    findings: LintFinding[];
};

export type LintOptions = {
    fileExists?: (relPath: string) => boolean | Promise<boolean>;
};

const REQUIRED_TOP_SECTIONS = [
    "## Overview",
    "## Rationale",
    "## Requirements",
    "## Acceptance Criteria",
    "## Estimated Effort",
    "## Agent Context",
];

const REQUIRED_AGENT_CONTEXT_SUBSECTIONS = [
    "### Key Files to Read First",
    "### Files to Modify",
    "### Architecture Constraints",
    "### What NOT to Implement",
    "### Test Requirements",
];

const COMMAND_PREFIXES = new Set([
    "bun",
    "bunx",
    "npm",
    "npx",
    "node",
    "gh",
    "pnpm",
    "yarn",
    "deno",
]);

export async function lintIssue(
    content: string,
    opts: LintOptions = {},
): Promise<LintReport> {
    const findings: LintFinding[] = [];

    for (const section of REQUIRED_TOP_SECTIONS) {
        if (!hasHeading(content, section)) {
            findings.push({
                severity: "error",
                rule: "missing-section",
                message: `Required section missing: \`${section}\`.`,
            });
        }
    }
    for (const sub of REQUIRED_AGENT_CONTEXT_SUBSECTIONS) {
        if (!hasHeading(content, sub)) {
            findings.push({
                severity: "error",
                rule: "missing-subsection",
                message: `Required Agent Context subsection missing: \`${sub}\`.`,
            });
        }
    }

    const ac = extractSection(content, "## Acceptance Criteria");
    if (ac !== null) {
        const checkboxes = ac.match(/^[\-*]\s+\[[xX ]\]\s+\S/gm) ?? [];
        if (checkboxes.length === 0) {
            findings.push({
                severity: "error",
                rule: "ac-no-checkboxes",
                message:
                    "`## Acceptance Criteria` must contain at least one `- [ ]` checkbox; found 0.",
            });
        }
    }

    const notImpl = extractSection(content, "### What NOT to Implement");
    if (notImpl !== null) {
        const bullets = notImpl.match(/^[\-*]\s+\S/gm) ?? [];
        if (bullets.length === 0) {
            findings.push({
                severity: "error",
                rule: "what-not-empty",
                message:
                    "`### What NOT to Implement` must contain at least one bullet entry.",
            });
        }
    }

    const filesMod = extractSection(content, "### Files to Modify");
    if (filesMod !== null) {
        for (const p of extractBulletLeadPaths(filesMod)) {
            if (p.includes("*") || p.includes("?")) {
                findings.push({
                    severity: "error",
                    rule: "files-to-modify-glob",
                    message:
                        `\`### Files to Modify\` contains a glob path (must be specific): \`${p}\`.`,
                });
            }
        }
    }

    const testReq = extractSection(content, "### Test Requirements");
    if (testReq !== null) {
        const commands = extractBacktickedTokens(testReq).filter(isCommandLike);
        if (commands.length === 0) {
            findings.push({
                severity: "error",
                rule: "test-requirements-no-command",
                message:
                    "`### Test Requirements` must include at least one runnable backticked command (e.g., `bun test path/to/file.test.ts`).",
            });
        }
    }

    const readFiles = extractSection(content, "### Key Files to Read First");
    if (readFiles !== null && opts.fileExists) {
        for (const p of extractBulletLeadPaths(readFiles)) {
            if (!isPathLike(p)) continue;
            const exists = await opts.fileExists(p);
            if (!exists) {
                findings.push({
                    severity: "error",
                    rule: "files-to-read-missing",
                    message:
                        `\`### Key Files to Read First\` references a path that does not exist: \`${p}\`.`,
                });
            }
        }
    }

    return {
        ok: !findings.some((f) => f.severity === "error"),
        findings,
    };
}

export function formatLintReport(report: LintReport, label: string): string {
    if (report.ok && report.findings.length === 0) {
        return `lint pass: ${label}`;
    }
    const header = report.ok
        ? `lint pass with warnings: ${label}`
        : `lint FAIL: ${label}`;
    const lines = [header];
    for (const f of report.findings) {
        lines.push(`  [${f.severity.toUpperCase()}] ${f.rule}: ${f.message}`);
    }
    return lines.join("\n");
}

export function extractFilesToModify(content: string): string[] {
    const section = extractSection(content, "### Files to Modify");
    if (section === null) return [];
    return extractBulletLeadPaths(section);
}

function normalizeHeading(s: string): string {
    return s.replace(/\s+/g, " ").trim();
}

function findHeadingLineIndex(lines: string[], heading: string): number {
    const target = normalizeHeading(heading);
    for (let i = 0; i < lines.length; i++) {
        if (normalizeHeading(lines[i]) === target) return i;
    }
    return -1;
}

function hasHeading(content: string, heading: string): boolean {
    return findHeadingLineIndex(content.split(/\r?\n/), heading) >= 0;
}

function extractSection(content: string, heading: string): string | null {
    const lines = content.split(/\r?\n/);
    const idx = findHeadingLineIndex(lines, heading);
    if (idx < 0) return null;
    const levelMatch = heading.match(/^(#+)/);
    const level = levelMatch ? levelMatch[1].length : 0;
    const stopRe = new RegExp(`^#{1,${level}}\\s+\\S`);
    let end = lines.length;
    for (let i = idx + 1; i < lines.length; i++) {
        if (stopRe.test(lines[i])) {
            end = i;
            break;
        }
    }
    return lines.slice(idx + 1, end).join("\n");
}

function extractBacktickedTokens(content: string): string[] {
    const re = /`([^`\n]+)`/g;
    const out: string[] = [];
    let m: RegExpExecArray | null;
    while ((m = re.exec(content)) !== null) {
        out.push(m[1]);
    }
    return out;
}

function extractBulletLeadPaths(content: string): string[] {
    const out: string[] = [];
    for (const line of content.split(/\r?\n/)) {
        const m = line.match(/^[\-*]\s+`([^`\n]+)`/);
        if (m) out.push(m[1]);
    }
    return out;
}

function isPathLike(s: string): boolean {
    if (s.includes(" ")) return false;
    return /[\\/]/.test(s) || /\.[a-zA-Z0-9]+$/.test(s);
}

function isCommandLike(token: string): boolean {
    const first = token.trim().split(/\s+/)[0];
    return COMMAND_PREFIXES.has(first);
}
