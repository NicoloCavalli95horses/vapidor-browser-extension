// Makes production builds of Vue 3 emit the devtools hook events that development builds emit.
//
// Why it is needed: React calls __REACT_DEVTOOLS_GLOBAL_HOOK__ in every build. Vue only calls
// __VUE_DEVTOOLS_GLOBAL_HOOK__ from code wrapped in `if (__DEV__ || __FEATURE_PROD_DEVTOOLS__)`,
// which the bundler deletes from production builds. Those calls cannot be switched back on: they
// are not in the shipped code. What the shipped code still has is:
//  - container.__vue_app__ = app, assigned on every mount;
//  - per-instance lifecycle hook arrays (instance.m mounted, instance.u updated, instance.um
//    unmounted) that the renderer reads every time it mounts, patches or unmounts a component.
//
// So this module:
//  1. Catches every app mount with a setter for __vue_app__ on Node.prototype.
//  2. If the app is a production build (Vue did not set app._instance itself), does what
//     vue-force-dev (github.com/hzmming/vue-force-dev) does: sets app._instance and emits 'app:init'.
//  3. Goes further than vue-force-dev, which stops at 'app:init': pushes a callback into the hook
//     arrays of every component instance, and from those callbacks emits 'component:added',
//     'component:updated' and 'component:removed' with the same payload Vue uses in development
//     (app, uid, parentUid, instance).
// Any listener of the hook then sees a production app as if it were a development one: this
// extension's bridge, and also the official Vue devtools.

//===================
// Import
//===================
import { log, recordMetric, metricKeys } from '../../utils/utils.js'
import { collectInstancesFromVNode, getAppRootInstance, isBeingDestroyed } from './vueTree.js'

//===================
// Const
//===================
const HOOK_NAME = '__VUE_DEVTOOLS_GLOBAL_HOOK__'

// Vue registers these with Symbol.for() in every build (runtime-core vnode.ts)
const VUE_TYPES = Object.freeze({
  Fragment: Symbol.for('v-fgt'),
  Text: Symbol.for('v-txt'),
  Comment: Symbol.for('v-cmt'),
  Static: Symbol.for('v-stc'),
})

//===================
// Class
//===================
export class DevtoolsForcer {
  constructor({ target = globalThis } = {}) {
    this.target = target
    this.forcedApps = new WeakSet()
    this.instrumented = new WeakSet() // instances whose hook arrays already hold our callbacks
    this.announced = new WeakSet() // instances already reported with 'component:added'
  }

  init() {
    this.interceptAppMounts()

    // Apps mounted before this script ran (it normally runs first, at document_start)
    const scan = () => this.scanMountedApps()
    scan()
    this.target.document?.addEventListener?.('DOMContentLoaded', scan, { once: true })

    log({ module: 'force-devtools', msg: 'forcing hook events for production builds of Vue' })
  }

  // Vue runs `rootContainer.__vue_app__ = app` right after the first render. With an accessor on
  // Node.prototype, that assignment calls the setter below, which stores the value as an ordinary
  // own property (so reads, and Vue's `delete container.__vue_app__` on unmount, behave as before).
  interceptAppMounts() {
    const proto = this.target.Node?.prototype
    if (!proto || Object.getOwnPropertyDescriptor(proto, '__vue_app__')) {
      return
    }
    const self = this

    Object.defineProperty(proto, '__vue_app__', {
      configurable: true,
      get() {
        return undefined
      },
      set(app) {
        Object.defineProperty(this, '__vue_app__', {
          value: app,
          writable: true,
          configurable: true,
          enumerable: true,
        })
        // A development build sets app._instance on the next line: wait for it before deciding
        if (app) {
          queueMicrotask(() => self.forceApp(app))
        }
      },
    })
  }

  scanMountedApps() {
    const containers = this.target.document?.querySelectorAll?.('[data-v-app]') ?? []
    for (const container of containers) {
      if (container.__vue_app__) {
        this.forceApp(container.__vue_app__)
      }
    }
  }

  // Production app: announce it the way a development build does, then instrument its tree
  forceApp(app) {
    if (this.forcedApps.has(app)) {
      return
    }
    // Development build, or production build with __VUE_PROD_DEVTOOLS__: Vue emits events itself
    if (app._instance) {
      return
    }

    const root = getAppRootInstance(app)
    const hook = this.target[HOOK_NAME]
    if (!root || !hook) {
      return
    }
    this.forcedApps.add(app)

    // What vue-force-dev does
    app._instance = root
    this.target.__VUE__ = true
    hook.enabled = true
    hook.emit('app:init', app, app.version, VUE_TYPES)
    recordMetric({ key: metricKeys.FORCED_APPS })
    log({ module: 'force-devtools', msg: `production app forced (Vue ${app.version})` })

    // What a development build would have emitted while mounting
    this.discover({ instance: root })

    const unmount = app.unmount
    app.unmount = function (...args) {
      hook.emit('app:unmount', app)
      return unmount.apply(this, args)
    }
  }

  // Instruments `instance` and every not-yet-known instance below it. Stops at known instances:
  // anything new under them appears when they re-render, and their own 'updated' callback reports it.
  discover({ instance }) {
    if (!instance || isBeingDestroyed(instance)) {
      return
    }
    const isNew = !this.instrumented.has(instance)

    if (isNew) {
      this.instrument({ instance })
    }
    if (instance.isMounted) {
      this.announce({ instance })
    }

    const children = collectInstancesFromVNode({ vnode: instance.subTree, includePending: true })
    for (const child of children) {
      if (!this.instrumented.has(child)) {
        this.discover({ instance: child })
      }
    }
  }

  // Adds our callbacks to the instance's lifecycle hook arrays (the arrays onMounted/onUpdated/
  // onUnmounted push into). The renderer reads them when it runs them, so callbacks added after
  // the component was created still fire. Each instance gets its own closures: Vue dedupes the
  // post-render queue with a Set, so one function shared by two instances would run only once.
  instrument({ instance }) {
    this.instrumented.add(instance)

    // mounted: components that were still pending inside <Suspense> when they were discovered
    pushHook({ instance, key: 'm', fn: () => this.safely(() => this.discover({ instance })) })

    // updated: report the update, then look for components this render created
    pushHook({
      instance,
      key: 'u',
      fn: () =>
        this.safely(() => {
          this.emitComponentEvent({ eventName: 'component:updated', instance })
          this.discover({ instance })
        }),
    })

    // unmounted
    pushHook({
      instance,
      key: 'um',
      fn: () =>
        this.safely(() => this.emitComponentEvent({ eventName: 'component:removed', instance })),
    })
  }

  announce({ instance }) {
    if (this.announced.has(instance)) {
      return
    }
    this.announced.add(instance)
    this.emitComponentEvent({ eventName: 'component:added', instance })
  }

  // Same payload as runtime-core devtools.ts: (app, uid, parentUid, instance)
  emitComponentEvent({ eventName, instance }) {
    const app = instance.appContext?.app
    const hook = this.target[HOOK_NAME]
    if (!app || !hook) {
      return
    }

    recordMetric({ key: metricKeys.FORCED_EVENTS })
    hook.emit(
      eventName,
      app,
      instance.uid,
      instance.parent ? instance.parent.uid : undefined,
      instance,
    )
  }

  // Our callbacks run inside Vue's render flush: an exception must never break the page
  safely(fn) {
    try {
      fn()
    } catch (error) {
      log({ module: 'force-devtools', type: 'error', msg: error?.stack ?? String(error) })
    }
  }
}

//===================
// Functions
//===================
function pushHook({ instance, key, fn }) {
  if (instance[key] == null) {
    instance[key] = [fn]
  } else if (Array.isArray(instance[key])) {
    instance[key].push(fn)
  }
}
