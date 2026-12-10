// Subset of rapidor-browser-extension/packages/react-devtools-instrumentation/utils/utils.js:
// only the helpers the state-extraction part needs. Function bodies are kept as in RAPIDOR.

//===================
// Import
//===================
import { config } from '../config.js'

//===================
// Const
//===================
export const logs = []
export const metrics = {}

export const metricKeys = Object.freeze({
  STATES_CAPTURED: 'States captured',
  COMPONENTS_IN_LAST_SNAPSHOT: 'Components in last snapshot',
  MAX_COMPONENTS_SEEN: 'Max components seen in a snapshot',
  NODES_IN_LAST_SNAPSHOT: 'Nodes in last snapshot',
  HOOK_EVENTS: 'Vue hook events received',
  DOM_MUTATION_TRIGGERS: 'DOM mutation triggers',
  FORCED_APPS: 'Production apps forced',
  FORCED_EVENTS: 'Component events forced',
})

//===================
// Functions
//===================
// type: info | error | warning
export function log({ module, type = 'info', msg, verboseOnly = false }) {
  const color = {
    error: 'color: red',
    info: 'color: #42b883',
    warning: 'color: orange',
  }

  const canLog = config.verbose || !verboseOnly
  if (!canLog) {
    return
  }

  const descr = `%c[${config.toolName}] [${module.toUpperCase()}]`

  console.log(descr, color[type], msg)
  logs.push(JSON.stringify({ type, module, msg, timestamp: new Date().toISOString() }))
}

// Returns a wrapper function that check when fn is executed
// > Debounce (idle execution): executed after the idle debounceT
// > Throttling: force execution after throttleT under if under continuous load
export function debounceWithMaxTime(fn, { debounceT = 1000, maxT = 10000 } = {}) {
  let debounceTimer = null
  let maxTimer = null
  let lastArgs = null
  let lastThis = null
  let startedAt = null
  let running = false

  function clear() {
    if (debounceTimer) {
      clearTimeout(debounceTimer)
    }
    debounceTimer = null
  }

  function clearMax() {
    if (maxTimer) {
      clearTimeout(maxTimer)
    }
    maxTimer = null
    startedAt = null
  }

  async function run() {
    if (running) return
    running = true

    clear()
    clearMax()

    try {
      await fn.apply(lastThis, lastArgs)
    } finally {
      running = false
    }
  }

  return function (...args) {
    lastArgs = args
    lastThis = this

    const now = Date.now()

    if (!startedAt) {
      startedAt = now
      maxTimer = setTimeout(run, maxT)
    }

    clear()
    debounceTimer = setTimeout(run, debounceT)
  }
}

export function isSerializableValue(value) {
  if (value === null) {
    return true
  }

  const t = typeof value

  if (t === 'string' || t === 'boolean') {
    return true
  }
  if (t === 'number') {
    return Number.isFinite(value)
  }
  if (Array.isArray(value)) {
    return true
  }
  if (t === 'object') {
    return isPlainObject(value)
  }

  return false
}

// Vue reactive proxies report the prototype of their target, so a reactive({...}) is a plain object here.
export function isPlainObject(value) {
  if (value === null || typeof value !== 'object') {
    return false
  }
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

// mode: sum (default) | max | set
export function recordMetric({ key, value = 1, mode = 'sum' }) {
  const current = metrics[key] ?? 0
  switch (mode) {
    case 'max':
      metrics[key] = Math.max(current, value)
      break
    case 'set':
      metrics[key] = value
      break
    default:
      metrics[key] = current + value
  }
}

export function getLogs() {
  return logs.map((entry) => {
    try {
      return JSON.parse(entry)
    } catch {
      return entry
    }
  })
}

// Local (this tab only) data export, same shape as RAPIDOR's getData(): { logs, stats }
export function getData() {
  return {
    logs: getLogs(),
    stats: { ...metrics },
  }
}
