import { GlobalWindow } from 'happy-dom'

const win = new GlobalWindow()
const g = globalThis as Record<string, unknown>
g.IS_REACT_ACT_ENVIRONMENT = true
g.window = win
g.document = win.document
g.Event = win.Event
g.CustomEvent = win.CustomEvent
g.HTMLElement = win.HTMLElement
g.HTMLDetailsElement = win.HTMLDetailsElement
g.HTMLInputElement = win.HTMLInputElement
g.HTMLButtonElement = win.HTMLButtonElement
g.HTMLSelectElement = win.HTMLSelectElement
g.Node = win.Node
g.requestAnimationFrame = (cb: () => void) => setTimeout(cb, 0)
g.cancelAnimationFrame = (id: NodeJS.Timeout) => clearTimeout(id)

export { win }
