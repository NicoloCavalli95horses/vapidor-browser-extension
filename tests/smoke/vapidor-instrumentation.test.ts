// End-to-end check of packages/vue-devtools-instrumentation: loads the built Chrome extension,
// opens the demo app, and reads the component state through window.__VAPIDOR__getLatestState().
import type { BrowserContext, Page } from 'playwright'
import type { Server } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chromium } from 'playwright'
// @ts-expect-error plain JS module without types
import { startDemoServer } from '../../packages/vue-devtools-instrumentation/demo/serve.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const extensionPath = resolve(repositoryRoot, 'packages/chrome')

interface GraphNode {
  id: string
  name?: string
  componentId?: number
  key?: unknown
  dom?: string | null
  parent?: string
  props?: Record<string, unknown>
  attrs?: Record<string, unknown>
  state?: { setup?: Record<string, unknown>; data?: Record<string, unknown> }
}
interface Graph {
  nodes: Record<string, GraphNode>
  relations: Record<string, { parent?: string; child?: string; nextSibling?: string }>
  componentIndex: Record<string, string[]>
  fingerprint: string
}

describe('VAPIDOR instrumentation', () => {
  let context: BrowserContext | undefined
  let server: Server | undefined
  let userDataDir: string | undefined
  const port = 5199

  beforeAll(async () => {
    server = await startDemoServer({ port })
    userDataDir = await mkdtemp(join(tmpdir(), 'vapidor-'))
    context = await chromium.launchPersistentContext(userDataDir, {
      args: [`--disable-extensions-except=${extensionPath}`, `--load-extension=${extensionPath}`],
      channel: 'chromium',
      // Optional: a Chromium other than Playwright's own (branded Chrome ignores --load-extension)
      executablePath: process.env.CHROMIUM_PATH || undefined,
      headless: true,
    })
  })

  afterAll(async () => {
    await context?.close()
    await new Promise((done) => server?.close(done))
    if (userDataDir) await rm(userDataDir, { force: true, recursive: true })
  })

  for (const build of ['development', 'production'] as const) {
    it(`extracts the component tree and state (${build} build)`, async () => {
      const page = await context!.newPage()
      await page.goto(`http://localhost:${port}/${build === 'production' ? '?prod' : ''}`)

      expect(await page.evaluate(() => (window as any).__VAPIDOR__waitToAction())).toBe(true)
      const graph = await latestState(page)
      const byName = (name: string) => Object.values(graph.nodes).filter((n) => n.name === name)

      const [app] = byName('DemoApp')
      const cards = byName('DocumentCard')
      const [badge] = byName('UserBadge')
      expect(app?.parent).toBeUndefined()
      expect(cards).toHaveLength(2)
      expect(badge?.parent).toBe(app!.id)

      // Same component type -> same componentId, listed together in componentIndex
      expect(cards[0]!.componentId).toBe(cards[1]!.componentId)
      expect(graph.componentIndex[cards[0]!.componentId!]).toEqual(cards.map((c) => c.id))

      // Props, fallthrough attrs, v-for key, DOM opening tag
      expect(cards[1]).toMatchObject({
        key: 'c7e2',
        props: { docId: 'c7e2', ownerId: 7, isPremium: true },
        attrs: { 'data-extra': 'attr-not-a-prop' },
      })
      expect(cards[1]!.dom).toBe('<li class="card" data-doc="c7e2" data-extra="attr-not-a-prop">')

      // Component state: setup bindings (refs unwrapped, computed cached) and Options API data
      expect(cards[1]!.state?.setup).toMatchObject({
        opened: 0,
        meta: { downloadUrl: '/api/docs/c7e2/download' },
        label: 'premium',
      })
      expect(badge!.state?.data).toEqual({
        user: { id: 42, role: 'free-tier', email: 'demo@example.com' },
      })

      // Updates are picked up through hook events: emitted by Vue (development) or forced (production)
      const before = graph.fingerprint
      await page.click('#add')
      await page.locator('li.card').nth(1).click()
      await expect
        .poll(async () => byNameIn(await latestState(page), 'DocumentCard').length, {
          timeout: 5000,
        })
        .toBe(3)
      const after = await latestState(page)
      expect(after.fingerprint).not.toBe(before)
      expect(byNameIn(after, 'DocumentCard')[1]!.state?.setup?.opened).toBe(1)

      // Captures were triggered by hook events only (the DOM mutation fallback is off), and in the
      // production build those events were forced: Vue itself emitted none
      const { stats } = await page.evaluate(() => (window as any).__VAPIDOR__getLocalData())
      expect(stats['DOM mutation triggers']).toBeUndefined()
      expect(stats['Vue hook events received']).toBeGreaterThan(0)
      if (build === 'production') {
        expect(stats['Production apps forced']).toBe(1)
        // added x3 (mount) + updated (DemoApp, its new card, the clicked card) + added (new card)
        expect(stats['Component events forced']).toBeGreaterThanOrEqual(6)
      } else {
        expect(stats['Production apps forced']).toBeUndefined()
      }

      await page.close()
    })
  }
})

function latestState(page: Page): Promise<Graph> {
  return page.evaluate(() => (window as any).__VAPIDOR__getLatestState())
}

function byNameIn(graph: Graph, name: string): GraphNode[] {
  return Object.values(graph.nodes).filter((n) => n.name === name)
}
