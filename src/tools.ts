import type { ToolSchema } from '@deepseek-ai/dsh-llm'

/** Ollama Cloud rejects a request whose `tools` array has more than 128 items. */
export const MAX_TOOLS = 128

/** Namespace prefix DSH gives every tool a connected MCP server contributes. */
const MCP_PREFIX = 'mcp__'

/** How many dropped names the one-time warning spells out. */
const OMITTED_NAMES_SHOWN = 10

/**
 * Harness tools that must survive the cap when a profile defines too many.
 *
 * Both shells are listed because the platform decides which one is registered:
 * the standard preset enables `tool-bash` off Windows and `tool-pwsh` on it.
 * `pwsh7_status`/`pwsh7_install` belong to the `dsh-win-pwsh7` diagnostics
 * plugin, which cannot restore a declaration that was never sent.
 */
const CORE_TOOLS: ReadonlySet<string> = new Set([
  'read', 'write', 'edit', 'apply_patch',
  'bash', 'pwsh', 'pwsh7_status', 'pwsh7_install',
  'glob', 'grep', 'todo_write',
  'web_search', 'web_fetch',
])

export interface ToolRules {
  readonly priorityPatterns?: readonly string[]
  readonly excludePatterns?: readonly string[]
}

export interface ToolBudgetResult {
  readonly tools: ToolSchema[] | undefined
  readonly total: number
  readonly sent: number
  readonly droppedCount: number
  readonly droppedSample: string[]
  readonly excludedCount: number
}

function compileGlob(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.')
  return new RegExp(`^${escaped}$`, 'i')
}

function dedupeTools(tools: readonly ToolSchema[]): ToolSchema[] {
  const seen = new Set<string>()
  const out: ToolSchema[] = []
  for (const tool of tools) {
    if (seen.has(tool.name)) continue
    seen.add(tool.name)
    out.push(tool)
  }
  return out
}

/**
 * Deduplicate tools by name, apply exclusions before the limit, then keep at
 * most `max`. Core harness tools survive broad exclusions and always precede
 * priority-pattern matches, other built-ins and MCP declarations.
 */
export function limitToolsDetailed(
  tools: readonly ToolSchema[] | undefined,
  options: ToolRules & { readonly max?: number } = {},
): ToolBudgetResult {
  if (tools === undefined) {
    return { tools: undefined, total: 0, sent: 0, droppedCount: 0, droppedSample: [], excludedCount: 0 }
  }
  const max = options.max ?? MAX_TOOLS
  const unique = dedupeTools(tools)
  const excludePatterns = options.excludePatterns ?? []
  const explicitExcludes = new Set(
    excludePatterns.filter((pattern) => !pattern.includes('*') && !pattern.includes('?')),
  )
  const excludeRegexes = excludePatterns.map(compileGlob)
  const kept = unique.filter((tool) => {
    if (!excludeRegexes.some((pattern) => pattern.test(tool.name))) return true
    if (CORE_TOOLS.has(tool.name) && !explicitExcludes.has(tool.name)) return true
    return false
  })

  let selected: ToolSchema[]
  if (kept.length <= max) {
    selected = kept
  } else {
    const priorityPatterns = options.priorityPatterns ?? []
    const priorityRegexes = priorityPatterns.map(compileGlob)
    const core: ToolSchema[] = []
    const priority: ToolSchema[][] = priorityPatterns.map(() => [])
    const builtin: ToolSchema[] = []
    const mcp: ToolSchema[] = []
    for (const tool of kept) {
      if (CORE_TOOLS.has(tool.name)) {
        core.push(tool)
        continue
      }
      const priorityIndex = priorityRegexes.findIndex((pattern) => pattern.test(tool.name))
      if (priorityIndex >= 0) {
        priority[priorityIndex]?.push(tool)
        continue
      }
      if (tool.name.startsWith(MCP_PREFIX)) mcp.push(tool)
      else builtin.push(tool)
    }
    selected = [...core, ...priority.flat(), ...builtin, ...mcp].slice(0, Math.max(0, max))
  }

  const keptNames = new Set(selected.map((tool) => tool.name))
  const dropped = unique.map((tool) => tool.name).filter((name) => !keptNames.has(name))
  return {
    tools: selected,
    total: unique.length,
    sent: selected.length,
    droppedCount: dropped.length,
    droppedSample: dropped.slice(0, OMITTED_NAMES_SHOWN),
    excludedCount: unique.length - kept.length,
  }
}

/**
 * Deduplicate tools by name and keep at most the provider's limit. Duplicate
 * names would be ambiguous to the model anyway; the first declaration wins.
 *
 * At the cap the survivors are picked in tiers: core harness tools, then
 * every other non-MCP declaration, then MCP declarations. DSH hands the list
 * over sorted by name and one MCP server can contribute hundreds of entries, so
 * without the tiers a large MCP set evicts the built-in tools that happen to
 * sort after `m` — on Windows that is `pwsh`, the only shell registered there.
 * MCP declarations are the ones that arrive in bulk, so they are truncated
 * first.
 */
export function limitTools(
  tools: readonly ToolSchema[] | undefined,
  max = MAX_TOOLS,
  rules: ToolRules = {},
): ToolSchema[] | undefined {
  return limitToolsDetailed(tools, { ...rules, max }).tools
}

/**
 * The one-time warning for a capped request, naming what was dropped.
 *
 * A bare count leaves an operator who lost a shell nothing to search for, so the
 * message lists the omitted declarations (deduplicated, capped at a readable
 * length). Returns `undefined` when the cap removed nothing.
 */
export function toolCapWarning(
  tools: readonly ToolSchema[],
  limited: readonly ToolSchema[],
  max = MAX_TOOLS,
): string | undefined {
  const kept = new Set(limited.map((tool) => tool.name))
  const seen = new Set<string>()
  const dropped: string[] = []
  for (const tool of tools) {
    if (kept.has(tool.name) || seen.has(tool.name)) continue
    seen.add(tool.name)
    dropped.push(tool.name)
  }
  if (dropped.length === 0) return undefined
  const shown = dropped.slice(0, OMITTED_NAMES_SHOWN)
  const rest = dropped.length - shown.length
  return `llm-ollama-cloud: provider accepts at most ${max} tools; `
    + `${dropped.length} omitted: ${shown.join(', ')}`
    + (rest > 0 ? `, +${rest} more` : '')
}
