// Helpers to walk Vue 3 internals, shared by bridge.js and forceDevtools.js

// Component instances directly below a vnode: walks the vnode tree down to the nearest component
// vnodes (same walk as the official Vue devtools, packages/kit/src/runtime/registry.ts
// getInternalInstanceChildrenFromVNode). With includePending, also returns the instances of a
// <Suspense> branch that is still resolving (not on screen yet).
export function collectInstancesFromVNode({ vnode, includePending = false }) {
  if (!vnode || typeof vnode !== 'object') {
    return []
  }

  const component = vnode.component
  if (component) {
    return isBeingDestroyed(component) ? [] : [component]
  }

  // <Suspense>: the branch on screen (default content or fallback), and optionally the pending one
  const suspense = vnode.suspense
  if (suspense) {
    const branches = [suspense.activeBranch]
    if (includePending && suspense.pendingBranch) {
      branches.push(suspense.pendingBranch)
    }
    return branches.flatMap((branch) =>
      collectInstancesFromVNode({ vnode: branch, includePending }),
    )
  }

  // Elements, fragments and teleports keep their child vnodes in an array; text vnodes hold a string
  if (!Array.isArray(vnode.children)) {
    return []
  }

  return vnode.children.flatMap((child) =>
    collectInstancesFromVNode({ vnode: child, includePending }),
  )
}

// Root component instance of a mounted app. app._instance is only set by development builds (or
// production builds compiled with __VUE_PROD_DEVTOOLS__); the container's _vnode always exists.
export function getAppRootInstance(app) {
  return app?._instance ?? app?._container?._vnode?.component
}

export function isBeingDestroyed(instance) {
  return instance.isUnmounted === true || instance.isUnmounting === true
}
