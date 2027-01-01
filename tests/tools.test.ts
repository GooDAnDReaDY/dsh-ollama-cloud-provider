import assert from 'node:assert/strict'
import test from 'node:test'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'

import { limitTools, limitToolsDetailed, toolCapWarning } from '../src/tools.ts'

function tool(name: string): ToolSchema {
  return {
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
  } as ToolSchema
}

test('caps tools at the Ollama Cloud limit', () => {
  const tools = Array.from({ length: 140 }, (_, index) => tool(`tool-${index}`))
  const limited = limitTools(tools)
  assert.equal(limited?.length, 128)
  assert.equal(limited?.[0]?.name, 'tool-0')
  assert.equal(limited?.[127]?.name, 'tool-127')
})

test('deduplicates tools by name before capping', () => {
  const tools = [tool('read'), tool('read'), tool('write'), tool('read')]
  const limited = limitTools(tools)
  assert.deepEqual(limited?.map((entry) => entry.name), ['read', 'write'])
})

test('leaves a small unique list in order', () => {
  const tools = [tool('read'), tool('write')]
  assert.deepEqual(limitTools(tools)?.map((entry) => entry.name), ['read', 'write'])
  assert.equal(limitTools(undefined), undefined)
  assert.deepEqual(limitTools([]), [])
})

test('keeps core tools when a large MCP set hits the cap', () => {
  const tools = Array.from({ length: 130 }, (_, index) => tool(`mcp-${index}`))
  tools.push(tool('read'))
  const limited = limitTools(tools)
  assert.equal(limited?.length, 128)
  assert.equal(limited?.[0]?.name, 'read')
})

test('keeps the Windows shell tool when a large MCP set hits the cap', () => {
  const tools = Array.from({ length: 130 }, (_, index) => tool(`mcp-${index}`))
  tools.push(tool('pwsh'))
  const limited = limitTools(tools)
  assert.equal(limited?.length, 128)
  assert.equal(limited?.[0]?.name, 'pwsh')
})

test('keeps the pwsh7 diagnostics tools alongside both shells', () => {
  const tools = Array.from({ length: 200 }, (_, index) => tool(`mcp-${index}`))
  tools.push(tool('pwsh'), tool('pwsh7_status'), tool('pwsh7_install'), tool('bash'))
  const names = limitTools(tools)?.map((entry) => entry.name) ?? []
  for (const name of ['bash', 'pwsh', 'pwsh7_status', 'pwsh7_install']) {
    assert.ok(names.includes(name), `${name} must survive the cap`)
  }
})

test('keeps the real DSH todo tool, not a name DSH never registers', () => {
  const tools = Array.from({ length: 200 }, (_, index) => tool(`mcp-${index}`))
  tools.push(tool('todo_write'))
  const names = limitTools(tools)?.map((entry) => entry.name) ?? []
  assert.ok(names.includes('todo_write'))
})

test('truncates MCP declarations before non-MCP built-ins', () => {
  // Alphabetical order puts the whole MCP namespace ahead of `pwsh`, which is
  // exactly what DSH hands the adapter after orderTools() sorts by name.
  const tools = [
    ...Array.from({ length: 200 }, (_, index) => tool(`mcp__server__tool${index}`)),
    tool('pwsh'),
    tool('terminal_open'),
  ]
  const names = limitTools(tools)?.map((entry) => entry.name) ?? []
  assert.equal(names.length, 128)
  assert.ok(names.includes('pwsh'))
  assert.ok(names.includes('terminal_open'))
  // Built-ins keep their order and the MCP entries follow, still in order.
  assert.equal(names[0], 'pwsh')
  assert.equal(names[1], 'terminal_open')
  assert.equal(names[2], 'mcp__server__tool0')
})

test('a profile with only MCP declarations still fills the cap', () => {
  const tools = Array.from({ length: 200 }, (_, index) => tool(`mcp__server__tool${index}`))
  const names = limitTools(tools)?.map((entry) => entry.name) ?? []
  assert.equal(names.length, 128)
  assert.equal(names[0], 'mcp__server__tool0')
  assert.equal(names[127], 'mcp__server__tool127')
})

test('the cap warning names the dropped tools', () => {
  const tools = [
    ...Array.from({ length: 130 }, (_, index) => tool(`mcp__rea__t${index}`)),
    tool('pwsh'),
    tool('bash'),
  ]
  const limited = limitTools(tools) ?? []
  const warning = toolCapWarning(tools, limited)
  assert.ok(warning !== undefined)
  assert.match(warning, /at most 128 tools/)
  assert.match(warning, /4 omitted/)
  // Core tools survived, so the warning must not claim they were dropped.
  assert.doesNotMatch(warning, /pwsh|bash/)
  assert.match(warning, /mcp__rea__t/)
})

test('the cap warning truncates a long dropped list', () => {
  const tools = Array.from({ length: 140 }, (_, index) => tool(`tool-${index}`))
  const warning = toolCapWarning(tools, limitTools(tools) ?? [])
  assert.ok(warning !== undefined)
  assert.match(warning, /12 omitted/)
  assert.match(warning, /\+2 more$/)
})

test('the cap warning is absent when nothing was dropped', () => {
  const tools = [tool('read'), tool('pwsh')]
  assert.equal(toolCapWarning(tools, limitTools(tools) ?? []), undefined)
})

test('tool priority patterns keep critical MCP tools inside the 128 cap (#195 AC-1)', () => {
  const tools = [
    tool('read'), tool('bash'), tool('pwsh'), tool('todo_write'),
    ...Array.from({ length: 20 }, (_, index) => tool(`mcp__critical__tool${index}`)),
    ...Array.from({ length: 120 }, (_, index) => tool(`mcp__other__tool${index}`)),
    ...Array.from({ length: 6 }, (_, index) => tool(`builtin-${index}`)),
  ]
  const result = limitToolsDetailed(tools, { priorityPatterns: ['mcp__critical__*'] })
  const names = result.tools?.map((entry) => entry.name) ?? []
  assert.equal(names.length, 128)
  assert.equal(result.total, 150)
  assert.equal(result.sent, 128)
  assert.equal(result.droppedCount, 22)
  for (const name of ['read', 'bash', 'pwsh', 'todo_write', 'mcp__critical__tool0', 'mcp__critical__tool19', 'builtin-0']) {
    assert.ok(names.includes(name), `${name} must survive`)
  }
  assert.equal(names.includes('mcp__other__tool119'), false)
})

test('tool exclude patterns drop noisy tools before the cap (#195 AC-2)', () => {
  const tools = [
    ...Array.from({ length: 30 }, (_, index) => tool(`mcp__noisy__tool${index}`)),
    ...Array.from({ length: 100 }, (_, index) => tool(`mcp__useful__tool${index}`)),
    ...Array.from({ length: 10 }, (_, index) => tool(`builtin-${index}`)),
  ]
  const result = limitToolsDetailed(tools, { excludePatterns: ['mcp__noisy__*'] })
  const names = result.tools?.map((entry) => entry.name) ?? []
  assert.equal(result.total, 140)
  assert.equal(result.excludedCount, 30)
  assert.equal(result.sent, 110)
  assert.equal(names.length, 110)
  assert.equal(result.droppedCount, 30)
  assert.ok(names.includes('mcp__useful__tool0'))
  assert.ok(names.includes('mcp__useful__tool99'))
  assert.equal(names.some((name) => name.startsWith('mcp__noisy__')), false)
})

test('broad tool exclusions protect core harness tools (#195 AC-3)', () => {
  const tools = [
    tool('read'), tool('bash'), tool('pwsh'), tool('web_search'),
    tool('mcp__noisy__one'), tool('custom_builtin'),
  ]
  const result = limitToolsDetailed(tools, { excludePatterns: ['*'] })
  const names = result.tools?.map((entry) => entry.name) ?? []
  assert.deepEqual(names.sort(), ['bash', 'pwsh', 'read', 'web_search'])
  const explicit = limitToolsDetailed(tools, { excludePatterns: ['bash'] })
  assert.equal(explicit.tools?.some((entry) => entry.name === 'bash'), false)
})
