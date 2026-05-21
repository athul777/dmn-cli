// Skill type definitions. A Skill is a declarative capability a workflow
// step can attach to its container — most commonly an MCP server, but
// the schema is built to accept other capability types (CLI tooling,
// env-var bundles) as the orchestrator grows. POR-208 promotes the
// runtime MCP server set from a hardcoded `entrypoint.sh` block to
// first-class records under `.dmn/skills/` (user) and
// `templates/skills/` (bundled), referenced by name from each workflow
// step's `skills:` list.

/**
 * The kinds of capability a Skill can represent. Today the only kind is
 * `mcp` (an MCP server config the entrypoint will pass to `claude
 * --mcp-config`); the union exists so future skill types (CLI tooling,
 * env-var bundles) plug in without breaking existing records.
 */
export type SkillType = "mcp";

/**
 * Inline MCP server config — matches the shape of one entry in a Claude
 * Code `mcp-config.json` under the `mcpServers` map. We keep this loose
 * (`Record<string, unknown>`) on purpose: the MCP protocol evolves, and
 * dmn does not want to be in the business of validating individual
 * provider config keys (`command`/`args`/`url`/`type`/`headers`/…).
 * Validation is reduced to "must be a non-empty object".
 */
export type McpServerConfig = Record<string, unknown>;

export type Skill = {
    name: string;
    description: string;
    type: SkillType;
    /** MCP server config block. For `type: mcp` this becomes the value
     *  under `mcpServers[name]` in the generated `mcp-config.json`. */
    config: McpServerConfig;
    /** Env vars that must be present in the container for this skill to
     *  function (e.g. `LINEAR_API_KEY` for the linear-server MCP). When
     *  a required var is missing, the orchestrator drops the skill from
     *  the step's MCP config with a warning instead of forwarding a
     *  half-broken server that 401s on first call. */
    env_required: string[];
};
