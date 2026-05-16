// Thin Linear GraphQL wrapper for the orchestrator's needs:
//   - resolve issue identifier (e.g. POR-XXX) to internal UUID + team key
//   - flip workflow state by name (Queued → In Progress, * → Todo)
//   - apply / remove orchestrator labels (e.g. <prefix>/needs-human)
//   - post comments
//
// We deliberately do NOT depend on the Linear MCP server: the host
// orchestrator runs outside any container and needs a path that does not
// require a live MCP connection. The skills inside containers continue to
// use MCP — this is only for the host's status flips and escalations.
//
// All exports take an explicit `client` so tests can inject a fake fetch.

const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";

export type LinearClient = {
    token: string;
    fetch?: typeof fetch;
};

export type IssueRef = {
    /** Internal Linear UUID (used by all mutations). */
    uuid: string;
    /** Public identifier, e.g. "POR-233". */
    identifier: string;
    /** Issue title, used to derive worktree slugs. */
    title: string;
    /** Team UUID (needed to scope label/state lookups). */
    teamId: string;
    /** Team key, e.g. "POR". */
    teamKey: string;
    /** Current workflow state name, e.g. "Queued". */
    stateName: string;
    /** Currently-attached label UUIDs (preserved on label updates). */
    labelIds: string[];
};

type GraphqlError = { message: string };

async function gql<T>(
    client: LinearClient,
    query: string,
    variables: Record<string, unknown>,
): Promise<T> {
    const fetchImpl = client.fetch ?? fetch;
    const res = await fetchImpl(LINEAR_GRAPHQL_URL, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            "Authorization": client.token,
        },
        body: JSON.stringify({ query, variables }),
    });
    if (!res.ok) {
        throw new Error(`Linear API HTTP ${res.status}: ${await res.text()}`);
    }
    const json = await res.json() as {
        data?: T;
        errors?: GraphqlError[];
    };
    if (json.errors && json.errors.length > 0) {
        throw new Error(
            `Linear GraphQL errors: ${
                json.errors.map((e) => e.message).join("; ")
            }`,
        );
    }
    if (json.data === undefined) {
        throw new Error("Linear GraphQL response missing data");
    }
    return json.data;
}

export async function getIssueByIdentifier(
    client: LinearClient,
    identifier: string,
): Promise<IssueRef> {
    const m = identifier.match(/^([A-Z]+)-(\d+)$/);
    if (!m) {
        throw new Error(`Invalid Linear identifier: ${identifier}`);
    }
    const teamKey = m[1];
    const number = parseInt(m[2], 10);
    const query = `
        query Issue($number: Float!, $teamKey: String!) {
            issues(filter: { number: { eq: $number }, team: { key: { eq: $teamKey } } }) {
                nodes {
                    id
                    identifier
                    title
                    state { name }
                    team { id key }
                    labels { nodes { id } }
                }
            }
        }
    `;
    type Response = {
        issues: {
            nodes: Array<{
                id: string;
                identifier: string;
                title: string;
                state: { name: string };
                team: { id: string; key: string };
                labels: { nodes: Array<{ id: string }> };
            }>;
        };
    };
    const data = await gql<Response>(client, query, { number, teamKey });
    const node = data.issues.nodes[0];
    if (!node) {
        throw new Error(`Issue ${identifier} not found in Linear`);
    }
    return {
        uuid: node.id,
        identifier: node.identifier,
        title: node.title,
        teamId: node.team.id,
        teamKey: node.team.key,
        stateName: node.state.name,
        labelIds: node.labels.nodes.map((n) => n.id),
    };
}

export async function flipStatus(
    client: LinearClient,
    issue: IssueRef,
    targetStateName: string,
): Promise<void> {
    const stateId = await findStateIdByName(
        client,
        issue.teamId,
        targetStateName,
    );
    const mutation = `
        mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
            issueUpdate(id: $id, input: $input) { success }
        }
    `;
    await gql(client, mutation, {
        id: issue.uuid,
        input: { stateId },
    });
}

async function findStateIdByName(
    client: LinearClient,
    teamId: string,
    name: string,
): Promise<string> {
    const query = `
        query TeamStates($teamId: String!) {
            team(id: $teamId) {
                states { nodes { id name } }
            }
        }
    `;
    type Response = {
        team: { states: { nodes: Array<{ id: string; name: string }> } };
    };
    const data = await gql<Response>(client, query, { teamId });
    const match = data.team.states.nodes.find((n) => n.name === name);
    if (!match) {
        throw new Error(
            `Linear workflow state not found: '${name}' (team ${teamId})`,
        );
    }
    return match.id;
}

export async function applyLabel(
    client: LinearClient,
    issue: IssueRef,
    labelName: string,
): Promise<void> {
    const labelId = await findOrCreateLabel(client, issue.teamId, labelName);
    if (issue.labelIds.includes(labelId)) return;
    const nextLabelIds = [...issue.labelIds, labelId];
    const mutation = `
        mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
            issueUpdate(id: $id, input: $input) { success }
        }
    `;
    await gql(client, mutation, {
        id: issue.uuid,
        input: { labelIds: nextLabelIds },
    });
    issue.labelIds = nextLabelIds;
}

async function findOrCreateLabel(
    client: LinearClient,
    teamId: string,
    name: string,
): Promise<string> {
    const query = `
        query LabelByName($teamId: ID!, $name: String!) {
            issueLabels(filter: { team: { id: { eq: $teamId } }, name: { eq: $name } }) {
                nodes { id }
            }
        }
    `;
    type Response = { issueLabels: { nodes: Array<{ id: string }> } };
    const data = await gql<Response>(client, query, { teamId, name });
    const existing = data.issueLabels.nodes[0];
    if (existing) return existing.id;
    const mutation = `
        mutation IssueLabelCreate($input: IssueLabelCreateInput!) {
            issueLabelCreate(input: $input) {
                success
                issueLabel { id }
            }
        }
    `;
    type CreateResponse = {
        issueLabelCreate: { success: boolean; issueLabel: { id: string } };
    };
    const created = await gql<CreateResponse>(client, mutation, {
        input: { name, teamId },
    });
    return created.issueLabelCreate.issueLabel.id;
}

export async function postComment(
    client: LinearClient,
    issue: IssueRef,
    body: string,
): Promise<void> {
    const mutation = `
        mutation CommentCreate($input: CommentCreateInput!) {
            commentCreate(input: $input) { success }
        }
    `;
    await gql(client, mutation, {
        input: { issueId: issue.uuid, body },
    });
}

/**
 * Idempotently ensure each named label exists on the team. The team won't
 * surface duplicates, so this is safe to call at every orchestrator
 * startup. Returns the resolved label IDs in input order.
 */
export async function ensureLabels(
    client: LinearClient,
    teamId: string,
    names: string[],
): Promise<string[]> {
    const ids: string[] = [];
    for (const name of names) {
        ids.push(await findOrCreateLabel(client, teamId, name));
    }
    return ids;
}

/**
 * Detach a named label from an issue. No-op if not currently attached.
 * Mutates `issue.labelIds` in place to reflect the new state so subsequent
 * applyLabel calls remain consistent.
 */
export async function removeLabel(
    client: LinearClient,
    issue: IssueRef,
    labelName: string,
): Promise<void> {
    const labelId = await findLabelId(client, issue.teamId, labelName);
    if (labelId === null) return;
    if (!issue.labelIds.includes(labelId)) return;
    const nextLabelIds = issue.labelIds.filter((id) => id !== labelId);
    const mutation = `
        mutation IssueUpdate($id: String!, $input: IssueUpdateInput!) {
            issueUpdate(id: $id, input: $input) { success }
        }
    `;
    await gql(client, mutation, {
        id: issue.uuid,
        input: { labelIds: nextLabelIds },
    });
    issue.labelIds = nextLabelIds;
}

async function findLabelId(
    client: LinearClient,
    teamId: string,
    name: string,
): Promise<string | null> {
    const query = `
        query LabelByName($teamId: ID!, $name: String!) {
            issueLabels(filter: { team: { id: { eq: $teamId } }, name: { eq: $name } }) {
                nodes { id }
            }
        }
    `;
    type Response = { issueLabels: { nodes: Array<{ id: string }> } };
    const data = await gql<Response>(client, query, { teamId, name });
    return data.issueLabels.nodes[0]?.id ?? null;
}

/**
 * Post a Linear project update with the given markdown body. Project
 * updates are the canonical channel for "phase complete, here are the
 * stats" — they appear in the project's update feed and trigger the
 * standard Linear notifications without spamming each issue's comment
 * thread.
 */
export async function postProjectUpdate(
    client: LinearClient,
    projectId: string,
    body: string,
): Promise<void> {
    const mutation = `
        mutation ProjectUpdateCreate($input: ProjectUpdateCreateInput!) {
            projectUpdateCreate(input: $input) { success }
        }
    `;
    await gql(client, mutation, {
        input: { projectId, body },
    });
}
