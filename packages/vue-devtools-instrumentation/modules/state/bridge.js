// Vue 3 port of rapidor-browser-extension/packages/react-devtools-instrumentation/modules/state/bridge.js
//
// The React bridge has two framework-specific halves, and this file replaces exactly those two:
//
//  1. WHEN to capture. React calls __REACT_DEVTOOLS_GLOBAL_HOOK__.onCommitFiberRoot(rendererID, root)
//     after every commit; RAPIDOR wraps that function. Vue instead calls
//     __VUE_DEVTOOLS_GLOBAL_HOOK__.emit(event, ...payload) with 'app:init', 'component:added',
//     'component:updated', 'component:removed', ... This bridge subscribes to those events with hook.on().
//     Vue only emits them in development builds (or production builds compiled with
//     __VUE_PROD_DEVTOOLS__); for plain production builds, forceDevtools.js re-creates them from the
//     outside. A MutationObserver is available as a last-resort trigger (config.observeDomMutations).
//
//  2. WHAT to capture. React gives a fiber tree (fiber.child / fiber.sibling, fiber.memoizedProps).
//     Vue gives component instances: an instance renders a vnode tree (instance.subTree), and every
//     vnode that is a component points to its child instance (vnode.component). Walking subTree is
//     the Vue equivalent of walking fiber.child/fiber.sibling. Roots are found from the hook's
//     'app:init' events and from the DOM: Vue marks every mount container with [data-v-app] and
//     stores the app on it (container.__vue_app__) even in production builds.
//
// Everything downstream is unchanged: the same Graph class, the same { nodes, relations,
// componentIndex, fingerprint } shape, the same id/componentId bookkeeping, the same serialization.

//===================
// Import
//===================
import {
  debounceWithMaxTime,
  log,
  isSerializableValue,
  recordMetric,
  metricKeys,
} from '../../utils/utils.js'
import { Graph } from './graph.js'
import { config } from '../../config.js'
import { collectInstancesFromVNode, getAppRootInstance, isBeingDestroyed } from './vueTree.js'

//===================
// Const
//===================
const HOOK_NAME = '__VUE_DEVTOOLS_GLOBAL_HOOK__'
const HOOK_REPLAY_NAME = '__VUE_DEVTOOLS_HOOK_REPLAY__'

// Events Vue emits on the hook (vuejs/core packages/runtime-core/src/devtools.ts)
const HOOK_EVENTS = Object.freeze([
  'app:init',
  'app:unmount',
  'component:added',
  'component:updated',
  'component:removed',
])

//===================
// Class
//===================
export class Bridge {
  constructor({ target = globalThis } = {}) {
    this.target = target // the page's window (a fake one in tests)
    this.nodeMap = new WeakMap()
    this.nodeId = 0

    this.componentIndex = new Map() // componentId -> Set<nodeId>
    this.componentTypes = new WeakMap() // component definition -> componentId
    this.componentId = 0

    this.apps = new Set() // Vue apps announced through the hook ('app:init')
    this._subscribedHooks = new WeakSet()
    this._lastState = undefined // save last state locally to be read from other scripts
    this._captureChain = Promise.resolve() // serialises captures: shared id maps must not interleave
    this._scheduleCapture = debounceWithMaxTime(() => this.capture(), {
      debounceT: config.debounceTimeMs,
      maxT: config.throttleTimeMs,
    })
  }

  // Connect to Vue specific APIs
  init() {
    this.listenToVueHook()
    if (config.observeDomMutations) {
      this.observeDomMutations()
    }
  }

  // [React: listenToFiberCommits] Subscribes to the Vue devtools hook. Three cases:
  //  - no hook yet (no Vue devtools extension installed): install a minimal one, so Vue finds it when
  //    it creates its renderer. Vue reads window.__VUE_DEVTOOLS_GLOBAL_HOOK__ at that moment, which is
  //    why this script runs at document_start, before the page's own scripts.
  //  - a hook already exists (eg. the Vue devtools backend content script ran first): subscribe to it.
  //  - a hook is assigned later: the property setter below subscribes to the new one too. This is the
  //    same Object.defineProperty trick RAPIDOR uses on hook.onCommitFiberRoot.
  listenToVueHook() {
    const self = this
    const target = this.target
    let current = target[HOOK_NAME]
    const installedOwnHook = !current

    if (installedOwnHook) {
      current = createMinimalHook()
    }
    this.subscribeToHook(current)

    Object.defineProperty(target, HOOK_NAME, {
      configurable: true,
      enumerable: true,
      get() {
        return current
      },
      set(hook) {
        current = hook
        self.subscribeToHook(hook)
      },
    })

    // If Vue started before the hook existed, it queued callbacks waiting for one (for up to 3s).
    if (installedOwnHook && Array.isArray(target[HOOK_REPLAY_NAME])) {
      target[HOOK_REPLAY_NAME].forEach((replay) => replay(current))
      target[HOOK_REPLAY_NAME] = []
    }

    log({
      module: 'bridge',
      msg: `listening to Vue hook events (${installedOwnHook ? 'own hook' : 'existing hook'})`,
    })
  }

  subscribeToHook(hook) {
    if (!hook || typeof hook.on !== 'function' || this._subscribedHooks.has(hook)) {
      return
    }
    this._subscribedHooks.add(hook)

    for (const eventName of HOOK_EVENTS) {
      hook.on(eventName, (...payload) => this.onHookEvent({ eventName, payload }))
    }
  }

  onHookEvent({ eventName, payload }) {
    recordMetric({ key: metricKeys.HOOK_EVENTS })
    const app = payload[0]

    if (eventName === 'app:init' && app) {
      this.apps.add(app)
    }
    if (eventName === 'app:unmount' && app) {
      this.apps.delete(app)
    }

    this._scheduleCapture()
  }

  // Last-resort trigger, off by default since forceDevtools.js makes production builds emit hook
  // events. Any re-render that matters to a user changes the DOM, so DOM mutations are a coarse but
  // framework-independent "something was committed" signal.
  observeDomMutations() {
    const MutationObserverCtor = this.target.MutationObserver
    const root = this.target.document?.documentElement
    if (!MutationObserverCtor || !root) {
      return
    }

    const observer = new MutationObserverCtor(() => {
      recordMetric({ key: metricKeys.DOM_MUTATION_TRIGGERS })
      this._scheduleCapture()
    })
    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      characterData: true,
    })
    log({ module: 'bridge', msg: 'observing DOM mutations (last-resort trigger)' })
  }

  // Captures a snapshot of every mounted Vue app, serialised: getStateGraph mutates shared id maps
  // (resetIds), so a debounced capture and a forced capture (settle) must never run at the same time.
  capture() {
    this._captureChain = this._captureChain.catch(() => {}).then(() => this.handleStateGraph())
    return this._captureChain
  }

  async handleStateGraph() {
    const roots = this.findRootInstances()
    if (!roots.length) {
      return undefined
    }

    const payload = await this.getStateGraph(roots)
    this._lastState = payload
    recordMetric({ key: metricKeys.STATES_CAPTURED })
    log({
      module: 'bridge',
      msg: `state captured: ${Object.keys(payload.nodes).length} components`,
      verboseOnly: true,
    })
    return payload
  }

  // Forces a snapshot now (skipping the debounce). Returns false if no Vue app is mounted yet.
  async settle() {
    if (!this.findRootInstances().length) {
      return false
    }
    await this.capture()
    return true
  }

  // Same handshake as RAPIDOR's waitToAction: resolves true once the current page's state has been
  // captured, polling because Vue may not have mounted the instant the page looks stable.
  async waitToAction({ timeoutMs = 5000, pollMs = 150 } = {}) {
    const deadline = Date.now() + timeoutMs
    do {
      try {
        if (await this.settle()) {
          return true
        }
      } catch {
        /* fall through and retry until the deadline */
      }
      if (Date.now() >= deadline) {
        break
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs))
    } while (Date.now() < deadline)

    return false
  }

  // [React: the `root.current` fiber passed to onCommitFiberRoot] Returns the root component instance
  // of every mounted app, in DOM order first, then apps only known through the hook (eg. mounted in a
  // shadow root). Apps that ask to be hidden from devtools (eg. the devtools overlay itself) are skipped.
  findRootInstances() {
    const roots = []
    const seen = new Set()
    const add = (instance) => {
      if (
        !instance ||
        seen.has(instance) ||
        instance.isUnmounted ||
        isHiddenFromDevtools(instance)
      ) {
        return
      }
      seen.add(instance)
      roots.push(instance)
    }

    const containers = this.target.document?.querySelectorAll?.('[data-v-app]') ?? []
    for (const container of containers) {
      add(getAppRootInstance(container.__vue_app__) ?? container._vnode?.component)
    }
    for (const app of this.apps) {
      add(getAppRootInstance(app))
    }

    return roots
  }

  // [entry point] gets and returns the graph
  async getStateGraph(roots) {
    const g = new Graph()
    const graph = g.createGraph()
    this.resetIds()

    // Several apps on one page: each root is a top-level node (parentId null), linked as siblings
    const keptRoots = []
    roots.forEach((instance, vnodeIdx) => {
      const result = this.visitInstance({ instance, parentId: null, graph, g })
      if (result?.keptId) {
        keptRoots.push({ id: result.keptId, vnodeIdx })
      }
    })
    this.linkSiblings({ keptChildren: keptRoots, graph, g })

    graph.componentIndex = this.buildComponentIndex() // index of componentId: [node-1, node-2, ...]
    graph.fingerprint = await this.getFingerprint(graph) // used to compare graphs

    const componentCount = Object.keys(graph.componentIndex).length
    recordMetric({
      key: metricKeys.COMPONENTS_IN_LAST_SNAPSHOT,
      value: componentCount,
      mode: 'set',
    })
    recordMetric({ key: metricKeys.MAX_COMPONENTS_SEEN, value: componentCount, mode: 'max' })
    recordMetric({
      key: metricKeys.NODES_IN_LAST_SNAPSHOT,
      value: Object.keys(graph.nodes).length,
      mode: 'set',
    })

    return graph
  }

  // [React: visitFiber] Every Vue component instance is kept: unlike a fiber tree, the instance tree
  // holds no host elements (div, span...) to prune, so there is no tagsWhitelist.
  visitInstance({ instance, parentId, graph, g }) {
    if (!instance) {
      return null
    }

    const context = this.processInstance(instance)
    g.addNode({ graph, id: context.id, data: context.data })

    if (parentId) {
      g.addRelation({ graph, fromId: parentId, toId: context.id, type: 'child' })
    }

    const keptChildren = this.visitChildren({ instance, parentId: context.id, graph, g })
    this.linkSiblings({ keptChildren, graph, g })

    return { keptId: context.id }
  }

  linkSiblings({ keptChildren, graph, g }) {
    for (let idx = 0; idx < keptChildren.length; idx++) {
      const child = keptChildren[idx]
      const next = keptChildren[idx + 1]

      g.addRelation({
        graph,
        fromId: child.id,
        toId: next?.id ?? null,
        type: 'sibling',
        siblingMeta: {
          relativeIdx: idx,
          fiberIdx: child.vnodeIdx, // name kept from the React graph format
        },
      })
    }
  }

  // [React: visitChildren] Children of an instance are the component instances found in the vnode
  // tree it rendered (instance.subTree).
  visitChildren({ instance, parentId, graph, g }) {
    const keptChildren = []

    this.getChildInstances(instance).forEach((child, vnodeIdx) => {
      const result = this.visitInstance({ instance: child, parentId, graph, g })
      if (result?.keptId) {
        keptChildren.push({ id: result.keptId, vnodeIdx })
      }
    })

    return keptChildren
  }

  getChildInstances(instance) {
    return collectInstancesFromVNode({ vnode: instance.subTree })
  }

  // [React: processNode] assigns ids, serializes props and state, returns data
  processInstance(instance) {
    const id = this.getNodeId(instance)
    const componentId = this.getComponentTypeId(instance.type)
    this.updateComponentIndex(componentId, id)

    const dom = this.findDOMNode(instance)

    const data = {
      id,
      dom: this.openingTag(dom),
      componentId,
      key: instance.vnode?.key ?? null,
      uid: instance.uid,
      name: this.getComponentName(instance),
      file: typeof instance.type?.__file === 'string' ? instance.type.__file : undefined,
      props: this.getSerializableValues({ obj: instance.props }),
    }

    // Attributes passed by the parent but not declared as props (`<Card :owner-id="7" />` when
    // Card declares no ownerId prop). In React these would simply be part of memoizedProps.
    if (hasKeys(instance.attrs)) {
      data.attrs = this.getSerializableValues({ obj: instance.attrs })
    }

    if (config.includeState) {
      const state = this.getComponentState(instance)
      if (state) {
        data.state = state
      }
    }

    return { id, data }
  }

  // A component's own state (RAPIDOR's React bridge reads props only):
  //  - setup: bindings returned by setup() / <script setup>. Production builds of <script setup>
  //    compile the template into the setup closure, so these bindings are not reachable there.
  //  - data: Options API data()
  getComponentState(instance) {
    const state = {}

    const setup = this.readSetupBindings(instance)
    if (hasKeys(setup)) {
      state.setup = this.getSerializableValues({ obj: setup })
    }
    if (hasKeys(instance.data)) {
      state.data = this.getSerializableValues({ obj: instance.data })
    }

    return hasKeys(state) ? state : undefined
  }

  readSetupBindings(instance) {
    const setupState = toRaw(instance.setupState) // raw object: values are still refs, not unwrapped
    if (!hasKeys(setupState)) {
      return undefined
    }

    const props = instance.props ?? {}
    const bindings = {}

    for (const key of Object.keys(setupState)) {
      if (key.startsWith('$') || key.startsWith('_') || Object.hasOwn(props, key)) {
        continue
      }
      const value = unwrapRef(setupState[key])

      // <script setup> also exposes imported helpers and child components to the template
      if (typeof value === 'function' || isComponentDefinition(value)) {
        continue
      }

      bindings[key] = value
    }

    return bindings
  }

  // [React: findDOMNode] first DOM element rendered by the instance
  findDOMNode(instance) {
    return this.firstElementFromVNode(instance.subTree)
  }

  firstElementFromVNode(vnode) {
    if (!vnode || typeof vnode !== 'object') {
      return null
    }
    if (vnode.component) {
      return this.firstElementFromVNode(vnode.component.subTree)
    }
    if (vnode.suspense) {
      return this.firstElementFromVNode(vnode.suspense.activeBranch)
    }

    // Element is a browser global: guard it so a non-DOM context (eg. unit tests) does not throw
    if (typeof Element !== 'undefined' && vnode.el instanceof Element) {
      return vnode.el
    }

    // Fragments and teleports: their own el is an anchor (empty text or comment node)
    if (Array.isArray(vnode.children)) {
      for (const child of vnode.children) {
        const result = this.firstElementFromVNode(child)
        if (result) {
          return result
        }
      }
    }

    return null
  }

  // Unchanged from RAPIDOR: the element's own start tag (`<a class="x" href="/y">`)
  openingTag(dom) {
    if (typeof Element === 'undefined' || !(dom instanceof Element)) {
      return null
    }
    this._inertDoc ??= document.implementation.createHTMLDocument('')
    const html = this._inertDoc.importNode(dom, false).outerHTML
    let quote = null
    for (let i = 0; i < html.length; i++) {
      const c = html[i]
      if (quote) {
        if (c === quote) {
          quote = null
        }
      } else if (c === '"' || c === "'") {
        quote = c
      } else if (c === '>') {
        return html.slice(0, i + 1)
      }
    }
    return html || null
  }

  // [React: filterReactComponentName] same lookup order as the official Vue devtools
  getComponentName(instance) {
    const type = instance.type
    if (type && (typeof type === 'object' || typeof type === 'function')) {
      for (const key of ['displayName', 'name', '__name']) {
        if (typeof type[key] === 'string' && type[key]) {
          return type[key]
        }
      }
      // Single-file component without a name: fall back to its file name (dev builds only)
      const fromFile =
        typeof type.__file === 'string' ? type.__file.match(/([^/\\]+)\.vue$/)?.[1] : undefined
      if (fromFile) {
        return fromFile
      }
    }
    return undefined
  }

  // Returns a map of the component instances {1: ['node-1','node-2'], 2: ['node-3'], ...}
  buildComponentIndex() {
    const componentIndex = {}

    for (const [componentId, nodeIds] of this.componentIndex) {
      componentIndex[componentId] = Array.from(nodeIds)
    }

    return componentIndex
  }

  // Unchanged from RAPIDOR: feature-based (shape-based) fingerprint of the relations
  async getFingerprint(graph) {
    const edgeLabels = Object.values(graph.relations)
      .map((n) => `${n.parent}:${n.child}:${n.nextSibling}:${n.siblingMeta?.relativeIdx}`)
      .sort()
    const signature = JSON.stringify(edgeLabels)
    return await this.digestMessage(signature)
  }

  async digestMessage(message) {
    // crypto.subtle only exists in secure contexts (https, localhost): fall back to FNV-1a on plain http
    if (!globalThis.crypto?.subtle) {
      return fnv1a(message)
    }

    const encoder = new TextEncoder()
    const data = encoder.encode(message)
    const hashBuffer = await crypto.subtle.digest('SHA-256', data)

    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('')
  }

  updateComponentIndex(componentId, nodeId) {
    if (!Number.isInteger(componentId)) {
      return
    }
    if (!this.componentIndex.has(componentId)) {
      this.componentIndex.set(componentId, new Set())
    }
    this.componentIndex.get(componentId).add(nodeId)
  }

  // [React: getComponentTypeId] In Vue every instance points to its definition (instance.type: an
  // options object, or a function for functional components), so no memo/forwardRef unwrapping is needed.
  // This is what lets the analysis find other instances of the same component, not only siblings.
  getComponentTypeId(type) {
    if (type == null || (typeof type !== 'object' && typeof type !== 'function')) {
      return
    }

    if (!this.componentTypes.has(type)) {
      this.componentId++
      this.componentTypes.set(type, this.componentId)
    }

    return this.componentTypes.get(type)
  }

  getNodeId(instance) {
    let id = this.nodeMap.get(instance)

    if (!id) {
      id = `node-${this.nodeId++}`
      this.nodeMap.set(instance, id)
    }

    return id
  }

  resetIds() {
    this.nodeMap = new WeakMap()
    this.nodeId = 0
    this.componentIndex = new Map()
    this.componentTypes = new WeakMap()
    this.componentId = 0
  }

  // RAPIDOR's traversal, plus two Vue specifics: objects are read through toRaw() (no reactive
  // proxy, no dependency tracking) and refs are unwrapped to their cached value.
  getSerializableValues({ obj, path, depth = 0, maxDepth = config.maxExplorationDepth } = {}) {
    if (!path) {
      path = new Set()
    } // current path in recursive exploration
    obj = unwrapRef(toRaw(obj))
    if (obj === null || typeof obj !== 'object') {
      return obj
    }
    if (path.has(obj)) {
      return '[circular]'
    } // example: const obj = {}; obj.self = obj;
    if (depth >= maxDepth) {
      return '[max-depth]'
    } // does not stop the algorithm but block the current exploration if too deep

    path.add(obj)

    const result = Array.isArray(obj) ? [] : {}
    const keys = Object.keys(obj).slice(0, config.maxExplorationKeys)

    for (const key of keys) {
      const value = unwrapRef(toRaw(obj[key]))

      if (!isSerializableValue(value)) {
        result[key] = `[non-serializable:${value?.constructor?.name ?? typeof value}]`
        continue
      }

      const isExplorable = typeof value === 'object' && value !== null

      result[key] = isExplorable
        ? this.getSerializableValues({ obj: value, path, depth: depth + 1, maxDepth })
        : value
    }

    // Shared (non-circular) references in different branches must not be flagged as [circular]
    path.delete(obj)

    return result
  }

  getLastState() {
    return this._lastState
  }
}

//===================
// Functions
//===================
// Minimal stand-in for the hook the Vue devtools extension installs (same shape as
// packages/kit/src/hook/install.ts createDevtoolsGlobalHook). If the real Vue devtools load later,
// they reuse whatever hook is already on window, so both keep working.
export function createMinimalHook() {
  return {
    id: 'vapidor',
    enabled: true,
    apps: [],
    events: new Map(),
    // Vue asks this before emitting 'component:removed'; false means "emit it"
    cleanupBuffer() {
      return false
    },
    on(event, handler) {
      const handlers = this.events.get(event) ?? new Set()
      handlers.add(handler)
      this.events.set(event, handlers)
      return () => this.off(event, handler)
    },
    once(event, handler) {
      const onceHandler = (...args) => {
        this.off(event, onceHandler)
        handler(...args)
      }
      this.on(event, onceHandler)
    },
    off(event, handler) {
      this.events.get(event)?.delete(handler)
    },
    emit(event, ...payload) {
      const handlers = this.events.get(event)
      if (!handlers) {
        return
      }
      for (const handler of handlers) {
        try {
          handler(...payload)
        } catch (error) {
          // A failing listener must never break the page's own rendering
          log({ module: 'bridge', type: 'error', msg: error?.stack ?? String(error) })
        }
      }
    },
  }
}

// Reactive proxies expose their target through the __v_raw flag (Vue's toRaw)
function toRaw(value) {
  const raw = value != null && typeof value === 'object' ? value.__v_raw : undefined
  return raw ? toRaw(raw) : value
}

// ref() and computed() keep their current value in _value: reading it does not run a computed getter
function unwrapRef(value) {
  return value != null && typeof value === 'object' && value.__v_isRef === true
    ? value._value
    : value
}

function hasKeys(value) {
  return value != null && typeof value === 'object' && Object.keys(value).length > 0
}

function isComponentDefinition(value) {
  if (value == null || typeof value !== 'object') {
    return false
  }
  return ['render', 'setup', 'template', '__name', '__file'].some((key) =>
    Object.hasOwn(value, key),
  )
}

function isHiddenFromDevtools(instance) {
  return instance.type?.devtools?.hide === true
}

function fnv1a(message) {
  let hash = 0x811c9dc5
  for (let i = 0; i < message.length; i++) {
    hash ^= message.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}
