#!/usr/bin/env node
import { fileURLToPath } from 'node:url'
import { serve } from '@hono/node-server'
import { defineCommand, runMain } from 'citty'
import open from 'open'
import { WebSocketServer } from 'ws'
import { description, version } from '../package.json'
import { parsePort } from './port'
import { createGalena } from './server/app'
import { errorMessage, expandHome, hasCode } from './server/util'

const HOST = '127.0.0.1'
const DEFAULT_PORT = 3535

const main = defineCommand({
  meta: { name: 'galena', version, description },
  args: {
    path: {
      type: 'positional',
      required: false,
      description: 'Vault folder to open (omit to pick one in the browser)',
    },
    port: {
      type: 'string',
      description: `Port to listen on (default: ${DEFAULT_PORT}, or any free port if it is taken)`,
    },
    open: {
      type: 'boolean',
      default: true,
      description: 'Open the browser',
      negativeDescription: 'Do not open the browser',
    },
  },
  async run({ args }) {
    // A fixed port keeps the address bookmarkable. Only the default one gives
    // way to a free port when it is taken (by another Galena, say).
    let fallback = args.port === undefined
    const port = args.port === undefined ? DEFAULT_PORT : parsePort(args.port)
    if (port === null) fail(`Invalid port: ${args.port}`)

    const galena = await createGalena({
      vault: args.path === undefined ? undefined : expandHome(args.path),
      clientDir: fileURLToPath(new URL('./client', import.meta.url)),
    }).catch((error) => fail(errorMessage(error)))
    const closeAndFail = async (message: string): Promise<never> => {
      // The vault is already open: its watchers and agents must stop before the process does.
      await galena.close().catch(() => {})
      return fail(message)
    }

    const server = serve(
      {
        fetch: galena.app.fetch,
        hostname: HOST,
        port,
        websocket: { server: new WebSocketServer({ noServer: true }) },
      },
      (info) => {
        const url = `http://${HOST}:${info.port}/`
        console.log(`Galena is running at ${url}\nPress Ctrl+C to stop.`)
        if (args.open) open(url).catch(() => console.log('Could not open the browser.'))
      },
    )
    server.on('error', (error) => {
      if (fallback && hasCode(error, 'EADDRINUSE')) {
        fallback = false
        console.log(`Port ${port} is in use.`)
        server.listen(0, HOST)
        return
      }
      void closeAndFail(`Could not start the server: ${error.message}`)
    })

    const shutdown = async () => {
      // No new connections; the open ones end with the workspace.
      server.close()
      try {
        await galena.close()
      } catch (error) {
        fail(`Could not shut down cleanly: ${error instanceof Error ? error.message : String(error)}`)
      }
      process.exit(0)
    }
    // Not awaited: it reports a failure itself, and exits.
    process.once('SIGINT', () => void shutdown())
    process.once('SIGTERM', () => void shutdown())
  },
})

/** Exits with a plain message; expected failures need no stack trace. */
function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

// Not awaited: it reports a failure itself, and exits.
void runMain(main)
