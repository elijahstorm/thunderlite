import { createHash } from 'node:crypto'

export interface SourceFile {
	path: string
	contentType: string
	read: () => Promise<Uint8Array>
}

export interface Destination {
	/** The stored bytes, or null when nothing is there. */
	read: (path: string) => Promise<Uint8Array | null>
	write: (path: string, bytes: Uint8Array, contentType: string) => Promise<void>
}

export type Outcome = 'already there' | 'copied' | 'failed'

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex')

/**
 * Blob allows a leading slash and our storage does not. `/a` and `a` can both
 * exist there, so the slashed ones keep a folder of their own.
 */
export const backupPath = (folder: string, pathname: string) =>
	pathname.startsWith('/')
		? `${folder}/_leading-slash/${pathname.replace(/^\/+/, '')}`
		: `${folder}/${pathname}`

/** Two sources landing on one path would leave one of them silently lost. */
export const assertNoClash = (files: { path: string }[]) => {
	const seen = new Set<string>()
	for (const { path } of files) {
		if (seen.has(path)) throw new Error(`Two files would be saved as ${path}`)
		seen.add(path)
	}
}

/** Copy one file unless the same bytes are there, and count it only once read back. */
export const backUpFile = async (
	file: SourceFile,
	to: Destination,
	mayExist: boolean
): Promise<{ outcome: Outcome; reason?: string }> => {
	try {
		const bytes = await file.read()
		const expected = sha256(bytes)
		if (mayExist) {
			const stored = await to.read(file.path)
			if (stored && sha256(stored) === expected) return { outcome: 'already there' }
		}
		await to.write(file.path, bytes, file.contentType)
		const stored = await to.read(file.path)
		if (!stored || sha256(stored) !== expected) {
			return { outcome: 'failed', reason: 'the copy does not match the original' }
		}
		return { outcome: 'copied' }
	} catch (err) {
		return { outcome: 'failed', reason: err instanceof Error ? err.message : String(err) }
	}
}
