// tools/list: the tools one agent may use, in a fixed order.
//
// For each connection that is granted to the agent and connected (by name),
// each catalogue tool (in catalogue order) that the connection's cached tool
// list has and whose rule for this agent is not deny. Then check_call.
// Our own input schema and description are shown, never the tool server's,
// and no output schema: a held call answers with a receipt, which no output
// schema of the tool server would describe.

import { catalogueKind, exposedToolName } from '../core/catalogue.ts'
import { cachedToolHash } from '../core/hash.ts'
import { type Rule, resolveRule } from '../core/rules.ts'
import type { Deps, RuleAction } from '../core/types.ts'
import { REQUEST_STATEMENT_TIMEOUT_MS, queryWithin } from '../db.ts'
import { CHECK_CALL, CHECK_CALL_ID_DESCRIPTION, checkCallDescription, holdSentence } from './answers.ts'
import type { Agent } from './auth.ts'

export interface ListedTool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** The input schema of check_call: exactly one string, `id`. */
export const CHECK_CALL_INPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  properties: { id: { type: 'string', description: CHECK_CALL_ID_DESCRIPTION } },
  required: ['id'],
  additionalProperties: false,
}

export async function listTools(deps: Deps, agent: Agent): Promise<ListedTool[]> {
  const connections = await queryWithin<{ id: string; name: string; kind: string; tools: unknown }>(
    deps.pool,
    REQUEST_STATEMENT_TIMEOUT_MS,
    `SELECT c.id, c.name, c.kind, c.tools
       FROM connections c
       JOIN grants g ON g.connection_id = c.id AND g.profile = c.profile
      WHERE c.profile = $1 AND g.agent_id = $2 AND c.status = 'connected' AND c.account_sub IS NOT NULL
      ORDER BY c.name`,
    [agent.profile, agent.id],
  )
  // All the rules that can match this agent, read once and resolved here
  // with the same function the call store uses. A list has no request, so
  // rules with patterns say nothing about it.
  const ruleRows = await queryWithin<{ agent_id: string | null; connection_id: string | null; tool: string | null; action: RuleAction }>(
    deps.pool,
    REQUEST_STATEMENT_TIMEOUT_MS,
    'SELECT agent_id, connection_id, tool, action FROM rules WHERE profile = $1 AND (agent_id IS NULL OR agent_id = $2) AND match IS NULL',
    [agent.profile, agent.id],
  )
  const rules: Rule[] = ruleRows.rows.map((row) => ({
    agentId: row.agent_id,
    connectionId: row.connection_id,
    tool: row.tool,
    match: null,
    action: row.action,
  }))

  const listed: ListedTool[] = []
  for (const connection of connections.rows) {
    const kind = catalogueKind(connection.kind, deps.config)
    if (kind === null) continue
    for (const tool of kind.tools) {
      if (cachedToolHash(connection.tools, tool.name) === null) continue
      if (resolveRule(rules, { agentId: agent.id, connectionId: connection.id, tool: tool.name }) === 'deny') continue
      listed.push({
        name: exposedToolName(connection.name, tool.name),
        description: `${tool.description} ${holdSentence(deps.config.holdSeconds, tool.card)}`,
        inputSchema: tool.inputSchema,
      })
    }
  }
  listed.push({ name: CHECK_CALL, description: checkCallDescription(deps.config.holdSeconds), inputSchema: CHECK_CALL_INPUT_SCHEMA })
  return listed
}
