// Entry point, injected in the page's MAIN world at document_start (see packages/chrome/manifest.json).
// VAPIDOR (Vue App IDOR) entry point: it only captures the component state and
// exposes it on window. No HTTP tracking, no IndexedDB, no analysis.

//===================
// Import
//===================
import { log, getData } from './utils/utils.js'
import { Bridge } from './modules/state/bridge.js'
import { DevtoolsForcer } from './modules/state/forceDevtools.js'
import { config } from './config.js'

//===================
// Functions
//===================
export function instrumentationMain({ target = window } = {}) {
  // The extension can be injected twice (eg. a reload of the extension): keep the first instance
  if (target.__VAPIDOR__getLatestState) {
    return
  }

  // Connect to framework-specific APIs and listen to component tree changes
  const bridge = new Bridge({ target })
  bridge.init()

  // Production builds of Vue emit no hook events: re-create them (the bridge above receives them)
  if (config.forceDevtoolsEvents) {
    new DevtoolsForcer({ target }).init()
  }

  // Crawler-facing API (same shape as RAPIDOR's React bridge, renamed for this port):
  //  - getLatestState(): most recently captured state graph
  //  - waitToAction(): resolves true once the current page has a captured state
  //  - captureNow(): forces a capture and returns the fresh graph (no debounce)
  //  - getLocalData(): { logs, stats } of this tab
  target.__VAPIDOR__getLatestState = () => bridge.getLastState()
  target.__VAPIDOR__waitToAction = (opts) => bridge.waitToAction(opts)
  target.__VAPIDOR__captureNow = async () =>
    (await bridge.settle()) ? bridge.getLastState() : undefined
  target.__VAPIDOR__getLocalData = getData

  log({ module: 'index', msg: 'VAPIDOR instrumentation loaded' })
}

instrumentationMain()
