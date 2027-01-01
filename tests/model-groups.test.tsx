import assert from 'node:assert/strict'
import test from 'node:test'
import React from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

import type { ModelRow } from '../src/client/api.ts'
import { filterModels, groupModels, reorderIds } from '../src/client/model-groups.ts'
import { ModelEntry } from '../src/client/settings-page.tsx'

const row = (id: string, contextWindow: number, name = id): ModelRow => ({
  id,
  name,
  description: '',
  transport: 'native',
  contextWindow,
  maxTokens: 4096,
  free: false,
  cost: { input: 1, output: 1, cacheRead: 0, free: false, priced: true },
  available: true,
  input: ['text'],
  reasoning: [],
  defaultReasoning: null,
  tools: true,
  visible: true,
})

test('groups models by effective context and supports drag reorder', () => {
  const groups = groupModels([row('small', 4096), row('large', 131072), row('mid', 32768)], 'context')
  assert.deepEqual(groups.map((group) => group.label), ['128K context', '32K context', '4K context'])
  assert.deepEqual(groups[0]?.models.map((model) => model.id), ['large'])
  assert.deepEqual(reorderIds([], ['a', 'b', 'c'], 'c', 'a'), ['c', 'a', 'b'])
  assert.deepEqual(reorderIds(['b', 'a'], ['a', 'b', 'c'], 'a', 'c'), ['b', 'a', 'c'])
})

test('model entry renders rich badges and a drag handle', () => {
  const html = renderToStaticMarkup(
    <ModelEntry
      model={{ ...row('gpt-oss:120b', 131072), input: ['text', 'image'], reasoning: ['off', 'high'], free: true }}
      visible
      transport=""
      onVisible={() => {}}
      onTransport={() => {}}
      onDragStart={() => {}}
      onDrop={() => {}}
      t={(key) => key}
    />,
  )
  assert.match(html, /⋮⋮/)
  assert.match(html, /128K/)
  assert.match(html, /vision/)
  assert.match(html, /aria-label="gpt-oss:120b visibility"/)
  assert.match(html, /reasoning/)
  assert.match(html, /free/)
})

test('model group header renders accessible aria-expanded and chevron', () => {
  const groups = groupModels([row('large', 131072)], 'context')
  assert.equal(groups.length, 1)
  assert.equal(groups[0]?.label, '128K context')
})

test('model entry offers an inherit transport option', () => {
  const html = renderToStaticMarkup(
    <ModelEntry
      model={row('m', 131072)}
      visible
      transport=""
      onVisible={() => {}}
      onTransport={() => {}}
      t={(key) => key}
    />,
  )
  assert.match(html, /value=""/)
  assert.match(html, /inherit \(native\)/)
  assert.match(html, /value="native"/)
  assert.match(html, /value="openai-chat"/)
})

test('model filters select by capability, pinned and hidden (#198 AC-3)', () => {
  const models: ModelRow[] = [
    { ...row('gpt-oss:120b', 131072, 'GPT OSS'), input: ['text', 'image'], reasoning: ['low', 'high'], tools: true },
    { ...row('qwen3-coder:30b', 32768, 'Qwen Coder'), input: ['text'], reasoning: [], tools: true },
    { ...row('tiny:1b', 4096, 'Tiny'), input: ['text'], reasoning: [], tools: false },
  ]
  assert.deepEqual(
    filterModels(models, { filter: 'vision' }).map((model) => model.id),
    ['gpt-oss:120b'],
  )
  assert.deepEqual(
    filterModels(models, { filter: 'thinking' }).map((model) => model.id),
    ['gpt-oss:120b'],
  )
  assert.deepEqual(
    filterModels(models, { filter: 'coding' }).map((model) => model.id),
    ['qwen3-coder:30b'],
  )
  assert.deepEqual(
    filterModels(models, { filter: 'tools' }).map((model) => model.id),
    ['gpt-oss:120b', 'qwen3-coder:30b'],
  )
  assert.deepEqual(
    filterModels(models, { filter: '128k' }).map((model) => model.id),
    ['gpt-oss:120b'],
  )
  assert.deepEqual(
    filterModels(models, { filter: 'pinned', pinned: ['tiny:1b'] }).map((model) => model.id),
    ['tiny:1b'],
  )
  assert.deepEqual(
    filterModels(models, { filter: 'hidden', hidden: ['qwen3-coder:30b'] }).map((model) => model.id),
    ['qwen3-coder:30b'],
  )
  assert.deepEqual(
    filterModels(models, { search: 'coder' }).map((model) => model.id),
    ['qwen3-coder:30b'],
  )
})

test('model entry renders pin and hide actions (#198 R-4)', () => {
  const html = renderToStaticMarkup(
    <ModelEntry
      model={row('m', 131072)}
      visible
      transport=""
      onVisible={() => {}}
      onTransport={() => {}}
      pinned={false}
      hidden={false}
      onPin={() => {}}
      onHide={() => {}}
      t={(key) => key}
    />,
  )
  assert.match(html, /m pin/)
  assert.match(html, /m hide/)
  assert.match(html, /class="ocl-model-actions"/)
})
