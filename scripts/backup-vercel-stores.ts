/**
 * Copy the retired Vercel Blob store and Edge Config into this project's private
 * DontCode storage, under `vercel-backup/`. Deletes nothing; safe to run again.
 *
 *   vercel env run -p thunderlite -e production -- pnpm backup:stores
 *
 * Vercel does not give out DONTCODE_API_KEY, so it is asked for when missing.
 * Add `--check` to only list what would be copied.
 */
import { createInterface } from 'node:readline'
import { Writable } from 'node:stream'
import { isDontCodeError } from 'dontcode'
import { makeClient } from './_dontcode'
import { assertNoClash, backupPath, backUpFile, type SourceFile } from './lib/backup'

const FOLDER = 'vercel-backup'
// Storage allows 120 calls a minute for the whole project, the live game included.
const MS_BETWEEN_CALLS = 750
const RATE_LIMIT_TRIES = 5
// The gateway refuses bodies over 4.5 MB, so larger files go straight to storage.
const MAX_GATEWAY_BYTES = 4_000_000

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

const askHidden = (question: string) =>
	new Promise<string>((resolve) => {
		process.stdout.write(question)
		const silent = new Writable({ write: (_chunk, _encoding, done) => done() })
		const reader = createInterface({ input: process.stdin, output: silent, terminal: true })
		reader.question('', (answer) => {
			reader.close()
			process.stdout.write('\n')
			resolve(answer.trim())
		})
	})

const required = (name: string): string => {
	const value = process.env[name]
	if (value) return value
	console.error(
		`Missing ${name}. Run it as:\n  vercel env run -p thunderlite -e production -- pnpm backup:stores`
	)
	process.exit(1)
}

const fetchOk = async (url: string | URL, init?: RequestInit) => {
	const response = await fetch(url, init)
	if (!response.ok) throw new Error(`HTTP ${response.status} reading the old store`)
	return response
}

type Blob = { url: string; pathname: string; size: number }

/** Several blobs can share a `pathname`; only the address tells them apart. */
const blobKey = (url: string) => decodeURIComponent(new URL(url).pathname.slice(1))

const listBlobs = async (token: string): Promise<Blob[]> => {
	const blobs: Blob[] = []
	let cursor: string | undefined
	do {
		const url = new URL(process.env.VERCEL_BLOB_API_URL || 'https://blob.vercel-storage.com')
		url.searchParams.set('limit', '1000')
		if (cursor) url.searchParams.set('cursor', cursor)
		const page = (await (
			await fetchOk(url, { headers: { authorization: `Bearer ${token}`, 'x-api-version': '7' } })
		).json()) as { blobs: Blob[]; hasMore: boolean; cursor?: string }
		blobs.push(...page.blobs)
		if (page.hasMore && !page.cursor) throw new Error('The old store did not list every file')
		cursor = page.hasMore ? page.cursor : undefined
	} while (cursor)
	return blobs
}

const readEdgeConfig = async (connection: string): Promise<Uint8Array> => {
	const url = new URL(connection)
	url.pathname = `${url.pathname.replace(/\/$/, '')}/items`
	return new TextEncoder().encode(JSON.stringify(await (await fetchOk(url)).json(), null, 2))
}

const main = async () => {
	const checkOnly = process.argv.includes('--check')
	const blobs = await listBlobs(required('BLOB_READ_WRITE_TOKEN'))
	const edgeConfig = await readEdgeConfig(required('EDGE_CONFIG'))

	const files: SourceFile[] = [
		{
			path: `${FOLDER}/edge-config.json`,
			contentType: 'application/json',
			read: async () => edgeConfig,
		},
		...blobs
			// Folder markers hold no bytes.
			.filter((blob) => !(blob.size === 0 && blob.pathname.endsWith('/')))
			.map((blob) => ({
				path: backupPath(`${FOLDER}/blob`, blobKey(blob.url)),
				contentType: 'application/octet-stream',
				read: async () => {
					const bytes = new Uint8Array(await (await fetchOk(blob.url)).arrayBuffer())
					if (bytes.byteLength !== blob.size) throw new Error('The old file came back incomplete')
					return bytes
				},
			})),
	]
	assertNoClash(files)
	const megabytes = blobs.reduce((sum, blob) => sum + blob.size, 0) / 1e6
	console.log(`${blobs.length} old files (${megabytes.toFixed(1)} MB) and the Edge Config.`)

	if (checkOnly) {
		for (const file of files) console.log(`  ${file.path}`)
		return
	}

	process.env.DONTCODE_API_KEY ||= await askHidden(
		"Paste ThunderLite's DontCode API key (it stays hidden): "
	)
	const { client, host, keyHint } = makeClient()
	const storage = client.storage.private

	// The local mock has no info endpoint; a wrong key still stops at the listing below.
	const info = await client.auth.info().catch(() => null)
	console.log(`Copying to ${host}, key ${keyHint}, project ${info?.project?.name ?? 'unknown'}\n`)

	let lastCall = 0
	const paced = async <T>(call: () => Promise<T>): Promise<T> => {
		for (let attempt = 1; ; attempt++) {
			await sleep(Math.max(0, lastCall + MS_BETWEEN_CALLS - Date.now()))
			lastCall = Date.now()
			try {
				return await call()
			} catch (err) {
				if (!isDontCodeError(err) || err.status !== 429 || attempt === RATE_LIMIT_TRIES) throw err
				await sleep(((err.retryAfter ?? 20) + 1) * 1000)
			}
		}
	}

	const existing = await paced(() => storage.list(`${FOLDER}/`))
	const mayExist = existing.objects.length + existing.folders.length > 0

	const counts = { 'already there': 0, copied: 0, failed: 0 }
	for (const [index, file] of files.entries()) {
		const { outcome, reason } = await backUpFile(
			file,
			{
				read: async (path) => {
					try {
						const { url } = await paced(() => storage.getTemporaryUrl(path))
						const response = await fetch(url)
						if (response.status === 404) return null
						if (!response.ok) throw new Error(`HTTP ${response.status} reading the copy`)
						return new Uint8Array(await response.arrayBuffer())
					} catch (err) {
						if (isDontCodeError(err) && err.status === 404) return null
						throw err
					}
				},
				write: async (path, bytes, contentType) => {
					if (bytes.byteLength <= MAX_GATEWAY_BYTES) {
						await paced(() => storage.upload(path, bytes, contentType))
						return
					}
					const { url } = await paced(() => storage.presignUpload(path, contentType))
					const response = await fetch(url, {
						method: 'PUT',
						headers: { 'content-type': contentType },
						body: new Uint8Array(bytes),
					})
					if (!response.ok) throw new Error(`HTTP ${response.status} uploading the copy`)
				},
			},
			mayExist
		)
		counts[outcome]++
		console.log(
			`[${index + 1}/${files.length}] ${outcome}  ${file.path}${reason ? `  (${reason})` : ''}`
		)
	}

	console.log(
		`\n${counts.copied} copied, ${counts['already there']} already there, ${counts.failed} failed.`
	)
	if (counts.failed > 0) {
		console.error('NOT finished. Keep the old stores and run this again.')
		process.exit(1)
	}
	console.log('Everything is backed up and was read back. The two old stores can be deleted.')
}

main().catch((err) => {
	console.error('Stopped:', err instanceof Error ? err.message : err)
	console.error('NOT finished. Keep the old stores and run this again.')
	process.exit(1)
})
