// Provider dispatch. Reads the resolved `vcs:` field from DmnConfig and
// returns the matching VcsProvider instance. GitLab and Gitea are not yet
// implemented — they appear in the config union for forward-compat so the
// type narrows correctly once their providers land.

import type { VcsConfig } from "../config.ts";
import { GitHubVcsProvider } from "./github.ts";
import type { Spawn, VcsProvider } from "./types.ts";

export type CreateVcsProviderOpts = {
    /** Working directory passed to the provider — usually the repo root. */
    cwd: string;
    /** Test seam: inject a fake spawn function. */
    spawn?: Spawn;
};

/**
 * Resolve a VcsProvider from configuration. Throws for provider types that
 * appear in the config union but are not yet implemented — the caller hears
 * about the gap immediately instead of getting a silent no-op provider at
 * runtime.
 */
export function createVcsProvider(
    config: VcsConfig,
    opts: CreateVcsProviderOpts,
): VcsProvider {
    switch (config.type) {
        case "github":
            return new GitHubVcsProvider({ cwd: opts.cwd, spawn: opts.spawn });
        case "gitlab":
            throw new Error(
                "VCS provider 'gitlab' is declared in dmn.config.ts but not yet implemented. File a follow-up issue or use 'github' for now.",
            );
        case "gitea":
            throw new Error(
                "VCS provider 'gitea' is declared in dmn.config.ts but not yet implemented. File a follow-up issue or use 'github' for now.",
            );
    }
}

export type { VcsProvider } from "./types.ts";
export type {
    MergeMethod,
    OpenPrArgs,
    Pr,
    PrReview,
    ReviewComment,
    ReviewVerdict,
    Spawn,
} from "./types.ts";
