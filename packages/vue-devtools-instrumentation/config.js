// Global configuration (Vue port of rapidor-browser-extension/packages/react-devtools-instrumentation/config.js).
// Only the keys the state-extraction part needs are kept: this port does no HTTP tracking or analysis.
export const config = Object.freeze({
  toolName: 'VAPIDOR',
  verbose: false, // [policy] logs extra information
  debounceTimeMs: 500, // [optimization] Idle time before capturing a state snapshot (same as RAPIDOR)
  throttleTimeMs: 7000, // [optimization] Forced capture under continuous updates (same as RAPIDOR)
  maxExplorationDepth: 5, // [optimization] Nested values deeper than this are replaced by "[max-depth]"
  maxExplorationKeys: 100, // [optimization] Trim extremely large objects
  forceDevtoolsEvents: true, // [policy] Make production builds of Vue emit the devtools hook events (see forceDevtools.js)
  observeDomMutations: false, // [policy] Also capture on DOM mutations: a last-resort trigger, not needed when forceDevtoolsEvents is on
  includeState: true, // [policy] Besides props, also read each component's own state (setup bindings and Options API data)
})
