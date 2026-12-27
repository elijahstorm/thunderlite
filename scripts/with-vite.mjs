/** Runs a script that needs the game engine, whose `$app/*` imports only Vite can resolve. */
import { createServer } from 'vite'

const [script] = process.argv.splice(2, 1)
const vite = await createServer({
	appType: 'custom',
	logLevel: 'error',
	server: { middlewareMode: true, ws: false },
})
try {
	await vite.ssrLoadModule(`/${script}`)
} finally {
	await vite.close()
}
