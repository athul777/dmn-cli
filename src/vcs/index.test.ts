import { describe, expect, test } from "bun:test";
import { createVcsProvider } from "./index.ts";
import { GitHubVcsProvider } from "./github.ts";

describe("createVcsProvider", () => {
    test("dispatches type='github' to GitHubVcsProvider", () => {
        const provider = createVcsProvider({ type: "github" }, { cwd: "/repo" });
        expect(provider).toBeInstanceOf(GitHubVcsProvider);
    });

    test("throws a 'not yet implemented' error for type='gitlab'", () => {
        expect(() =>
            createVcsProvider({ type: "gitlab" } as never, { cwd: "/repo" }),
        ).toThrow(/gitlab.*not yet implemented/i);
    });

    test("throws a 'not yet implemented' error for type='gitea'", () => {
        expect(() =>
            createVcsProvider({ type: "gitea" } as never, { cwd: "/repo" }),
        ).toThrow(/gitea.*not yet implemented/i);
    });

    test("forwards the spawn injection through to the provider", async () => {
        let saw: string[] | undefined;
        const spawn = async (cmd: string[]) => {
            saw = cmd;
            return { exitCode: 0, stdout: "null\n" };
        };
        const provider = createVcsProvider(
            { type: "github" },
            { cwd: "/repo", spawn },
        );
        await provider.findPrForBranch("foo");
        expect(saw).toBeDefined();
        expect(saw![0]).toBe("gh");
    });
});
