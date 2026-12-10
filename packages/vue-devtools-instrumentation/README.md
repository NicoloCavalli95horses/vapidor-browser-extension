# VAPIDOR (Vue App IDOR): state extraction demo

A port of RAPIDOR's React state bridge
(`rapidor-browser-extension/packages/react-devtools-instrumentation/modules/state/bridge.js`) to Vue 3.
It reads the live component tree of a Vue app (props, fallthrough attrs, setup state, `data()`, keys and
DOM tags) and exposes it on `window`, in the same graph format RAPIDOR produces for React.

It is for demonstration and teaching only. It does no HTTP tracking, storage or analysis: it is the
equivalent of RAPIDOR's `minimal` mode.

## Files

| File                             | Role                                                | Origin                                |
| -------------------------------- | --------------------------------------------------- | ------------------------------------- |
| `index.js`                       | Entry point; exposes the `window.__VAPIDOR__*` API  | RAPIDOR `index.js`, minimal mode only |
| `modules/state/bridge.js`        | Hooks into Vue and builds the graph                 | Port of RAPIDOR `bridge.js`           |
| `modules/state/forceDevtools.js` | Makes production builds of Vue emit the hook events | New                                   |
| `modules/state/vueTree.js`       | Shared helpers to walk Vue internals                | New                                   |
| `modules/state/graph.js`         | Graph data structure                                | Copied unchanged from RAPIDOR         |
| `utils/utils.js`                 | log, debounce, serialization checks, metrics        | Subset of RAPIDOR `utils/utils.js`    |
| `config.js`                      | Settings                                            | Subset of RAPIDOR `config.js`         |
| `demo/`                          | Demo app and server                                 | New                                   |

The Chrome extension in `packages/chrome` builds `index.js` into `dist/instrumentation.js`
(`tsdown.config.ts`). `manifest.json` injects it into the page's MAIN world at `document_start`, the same
way RAPIDOR registers `build/instrumentation.js`.

## React → Vue mapping

The React bridge has only two framework-specific parts. Everything else (Graph, ids, componentIndex,
fingerprint, serialization) is unchanged.

|                              | React (RAPIDOR)                                  | Vue (this port)                                                                                    |
| ---------------------------- | ------------------------------------------------ | -------------------------------------------------------------------------------------------------- |
| Global hook                  | `__REACT_DEVTOOLS_GLOBAL_HOOK__`                 | `__VUE_DEVTOOLS_GLOBAL_HOOK__`                                                                     |
| "Something rendered" signal  | wraps `hook.onCommitFiberRoot(rendererID, root)` | `hook.on('component:added' / 'component:updated' / 'component:removed' / 'app:init')`              |
| Signal in production builds  | always sent                                      | removed at build time; re-created by `forceDevtools.js` (see below)                                |
| Tree root                    | `root.current` (fiber)                           | `[data-v-app]` container → `__vue_app__._instance` or `_vnode.component` (works in production too) |
| Tree walk                    | `fiber.child` / `fiber.sibling`                  | `instance.subTree` vnode tree → `vnode.component` (and `suspense.activeBranch`)                    |
| Nodes kept                   | `tagsWhitelist` (fibers include host elements)   | every component instance (the instance tree has no host elements)                                  |
| Props                        | `fiber.memoizedProps`                            | `instance.props`, plus `instance.attrs` (attributes the component did not declare as props)        |
| State                        | not read                                         | `instance.setupState` (refs unwrapped through their cached `_value`) and `instance.data`           |
| Component type → componentId | `fiber.elementType`, unwrapping memo/forwardRef  | `instance.type` (the component definition)                                                         |
| Key                          | `fiber.key`                                      | `instance.vnode.key`                                                                               |
| DOM element                  | first `stateNode instanceof Node`                | first `vnode.el instanceof Element` in `subTree`                                                   |

If no hook exists yet, the bridge installs a minimal one (the same shape as
`packages/kit/src/hook/install.ts`). If a hook exists or is assigned later (for example by the Vue
devtools backend), the bridge subscribes to it, using the same `Object.defineProperty` trick RAPIDOR
uses on `onCommitFiberRoot`.

## Forcing hook events in production builds

React calls its hook in every build. Vue calls `__VUE_DEVTOOLS_GLOBAL_HOOK__` only from code wrapped in
`if (__DEV__ || __FEATURE_PROD_DEVTOOLS__)`, and the bundler deletes that code from production builds. No
flag can switch the calls back on, because they are not in the shipped code.

[vue-force-dev](https://github.com/hzmming/vue-force-dev) finds the app through `__vue_app__` and emits
`app:init` once. That is enough for the devtools panel to read the tree on demand, but no event ever tells
it that the tree changed (its source has a TODO about this). `forceDevtools.js` does the same first step
and then re-creates the component events from parts of Vue that are still in production builds:

1. **App mounts.** Vue always runs `container.__vue_app__ = app` after the first render. An accessor for
   `__vue_app__` on `Node.prototype` catches that assignment. If Vue did not set `app._instance` itself,
   the app is a production build: the module sets `app._instance` and emits
   `app:init(app, version, { Fragment, Text, Comment, Static })`, as vue-force-dev does.
2. **Component events.** Every instance keeps its lifecycle hooks in plain arrays: `instance.m`
   (mounted), `instance.u` (updated) and `instance.um` (unmounted). The renderer reads those arrays when
   it runs them, so callbacks added later still fire. The module adds one callback to each array and
   emits `component:updated` / `component:removed` with Vue's development payload
   `(app, uid, parentUid, instance)`. After an update, it walks the new render and emits
   `component:added` for the instances that render created. Instances still pending inside `<Suspense>`
   report themselves through `m` when they resolve.

Any listener of the hook sees these events: this extension's bridge, and also the official Vue
devtools, which can then inspect a production site. Builds where Vue already emits the events
(`app._instance` is set) are left untouched.

Tested on a real production site (Vue 3.5.40, `<script setup>` components). The full tree is captured,
with names, keys and props. A client-side route change produces forced events and a new capture. The
page shows no JavaScript errors.

## Global API

```js
await window.__VAPIDOR__waitToAction() // true once a state has been captured
window.__VAPIDOR__getLatestState() // { nodes, relations, componentIndex, fingerprint }
await window.__VAPIDOR__captureNow() // forces a capture now and returns it
window.__VAPIDOR__getLocalData() // { logs, stats }
```

## Try it

This repo requires Node `^22.18.0 || ^24.11.0 || >=26.0.0` (see the root `package.json`'s `engines`)
and the exact pnpm version it pins (`packageManager: "pnpm@12.26.0"`). If your default Node is older,
switch first:

```sh
nvm use 24   # or any Node matching the range above
```

If `nvm use` itself fails (eg. in a non-interactive shell, where `nvm` is a shell function that never
gets loaded, not a binary on `PATH`), set `PATH` directly instead:

```sh
export PATH="$HOME/.nvm/versions/node/v24.19.0/bin:$PATH"   # pick whichever v24/v22 you have installed
```

On this machine, `corepack`'s own pnpm launcher is broken (`Cannot find module '.../bin/pnpm.cjs'`).
The file at `~/.cache/node/corepack/v1/pnpm/12.26.0/pnpm` is still corepack's placeholder shell script
(it tries to hand over to `./bin/pnpm.cjs`, which doesn't exist — only `pnpm.mjs` does; this is a known
corepack bug for pnpm versions pinned via `packageManager` and installed before 11.28.4, see
[pnpm/pnpm#16594](https://github.com/pnpm/pnpm/issues/16594)). The real, already-downloaded native
binary sits right next to it as `pnpm-native` and works fine on its own:

```sh
~/.cache/node/corepack/v1/pnpm/12.26.0/pnpm-native -v   # sanity check — NOT the `pnpm` file in that dir
```

If that directory doesn't exist yet, run `pnpm -v` once (even if it fails) to let corepack populate it,
or use whatever pnpm 12.26.0 you have (a global install works too — only the version needs to match).

Calling that path directly is enough for a one-off command, but **not** for `pnpm --filter <pkg>
build`: several packages' own build scripts (eg. `@vue/devtools-chrome`'s `tsdown`) shell out to a bare
`pnpm` internally, which resolves through `PATH` and hits the same broken shim again
(`ERR_PNPM_RECURSIVE_RUN_FIRST_FAIL`, with the `MODULE_NOT_FOUND` above as its cause). Put a working
`pnpm` on `PATH` instead, so nested calls pick it up too:

```sh
mkdir -p ~/.local/bin
ln -sf ~/.cache/node/corepack/v1/pnpm/12.26.0/pnpm-native ~/.local/bin/pnpm
```

**Careful with order:** every Node version nvm installs ships its own `pnpm` shim pointing back at
corepack (`<node-bin>/pnpm -> .../corepack/dist/pnpm.js`), so switching Node version by prepending its
`bin` directory to `PATH` (above) puts that broken shim ahead of the fix again. Put `~/.local/bin`
_first_, before the Node version's `bin`:

```sh
export PATH="$HOME/.local/bin:$HOME/.nvm/versions/node/v24.19.0/bin:$PATH"
which pnpm   # must print .../.local/bin/pnpm, not .../node/.../bin/pnpm or corepack's own cache path
pnpm -v      # 12.26.0
```

With a working `pnpm` on `PATH`, build and run the demo:

```sh
pnpm install --frozen-lockfile
pnpm --filter @vue/devtools-kit build
pnpm --filter @vue/devtools-client build
pnpm --filter @vue/devtools-chrome build        # -> packages/chrome/dist/instrumentation.js
node packages/vue-devtools-instrumentation/demo/serve.mjs
```

1. Load `packages/chrome` as an unpacked extension (`chrome://extensions`, developer mode).
2. Open `http://localhost:5174` (Vue development build) or `http://localhost:5174/?prod` (production
   build, events forced).
3. In the console, run `__VAPIDOR__getLatestState()`.

Automated check:

```sh
npx vitest run --config vitest.smoke.config.ts tests/smoke/vapidor-instrumentation.test.ts
```

Set `CHROMIUM_PATH` to use a Chromium other than Playwright's own (eg. one already in
`~/.cache/ms-playwright`, if `npx playwright install` can't reach the network to fetch a newer build).
Branded Google Chrome ignores `--load-extension`.

## Limits

- **Vue 3 only.** Vue 2 has a different tree (`el.__vue__`, `$children`, `_data`), and Vapor mode stores
  blocks instead of `subTree`. Neither is handled.
- **`<script setup>` in production builds.** The template is compiled into the setup closure, so
  `setupState` is empty and only props/attrs are reachable. (The demo uses runtime-compiled templates,
  so its state stays visible in both builds.)
- **Computed values.** A computed is read from its cached value, so it is never re-evaluated: a computed
  whose dependencies changed since the last render can show a stale value.
- **Production state.** In production, `<script setup>` bindings live in closures, so forcing the
  events makes the tree and props visible but not that state. (RAPIDOR's React bridge reads props only
  as well.)
- **Last-resort trigger.** `config.observeDomMutations` (off by default) also captures on any DOM change.
  It is not needed while `forceDevtoolsEvents` is on. Captures are debounced (500 ms idle / 7 s max, as in
  RAPIDOR).
