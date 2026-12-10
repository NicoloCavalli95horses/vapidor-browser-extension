// Serves the demo page on http://localhost:5174 (localhost is a secure context, so crypto.subtle works).
//   node packages/vue-devtools-instrumentation/demo/serve.mjs
//   open http://localhost:5174        -> Vue development build (hook events)
//   open http://localhost:5174/?prod  -> Vue production build (no hook events: DOM mutation fallback)
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
// Resolve Vue from the chrome package, which depends on it
const require = createRequire(join(here, '../../chrome/package.json'))
const vueDist = join(dirname(require.resolve('vue/package.json')), 'dist')

export function startDemoServer({ port = 5174 } = {}) {
  const server = createServer(async (request, response) => {
    try {
      if (request.url === '/vue.js') {
        // The page's own URL tells which build to serve
        const prod = new URL(request.headers.referer ?? 'http://x/').searchParams.has('prod')
        const file = prod ? 'vue.global.prod.js' : 'vue.global.js'
        response.writeHead(200, { 'content-type': 'text/javascript' })
        response.end(await readFile(join(vueDist, file)))
        return
      }
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      response.end(await readFile(join(here, 'index.html')))
    } catch (error) {
      response.writeHead(500)
      response.end(String(error))
    }
  })

  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => resolve(server))
  })
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT ?? 5174)
  await startDemoServer({ port })
  console.log(
    `VAPIDOR demo on http://localhost:${port} (production build: http://localhost:${port}/?prod)`,
  )
}
