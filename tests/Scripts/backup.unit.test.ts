// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { assertNoClash, backupPath, backUpFile } from '../../scripts/lib/backup'

const text = (value: string) => new TextEncoder().encode(value)
const file = { path: 'b/a.png', contentType: 'image/png', read: async () => text('original') }

const store = (start: Record<string, Uint8Array> = {}, corrupt = false) => {
	const held = new Map(Object.entries(start))
	return {
		read: vi.fn(async (path: string) => held.get(path) ?? null),
		write: vi.fn(async (path: string, bytes: Uint8Array) => {
			held.set(path, corrupt ? bytes.slice(1) : bytes)
		}),
	}
}

describe('backing up one file', () => {
	it('copies a missing file', async () => {
		const to = store()
		expect(await backUpFile(file, to, true)).toEqual({ outcome: 'copied' })
		expect(to.write).toHaveBeenCalledOnce()
	})

	it('leaves a file that is already there', async () => {
		const to = store({ 'b/a.png': text('original') })
		expect(await backUpFile(file, to, true)).toEqual({ outcome: 'already there' })
		expect(to.write).not.toHaveBeenCalled()
	})

	it('replaces a different or half-written copy', async () => {
		const to = store({ 'b/a.png': text('origi') })
		expect(await backUpFile(file, to, true)).toEqual({ outcome: 'copied' })
	})

	it('fails when the copy reads back wrong', async () => {
		expect((await backUpFile(file, store({}, true), true)).outcome).toBe('failed')
	})

	it('fails, without writing, when the original cannot be read', async () => {
		const to = store()
		const gone = { ...file, read: async () => Promise.reject(new Error('HTTP 500')) }
		expect(await backUpFile(gone, to, true)).toEqual({ outcome: 'failed', reason: 'HTTP 500' })
		expect(to.write).not.toHaveBeenCalled()
	})
})

describe('backup paths', () => {
	it('keeps a leading slash apart from the same name without one', () => {
		expect(backupPath('v', 'a.png')).toBe('v/a.png')
		expect(backupPath('v', '/a.png')).toBe('v/_leading-slash/a.png')
	})

	it('refuses two files on one path', () => {
		expect(() => assertNoClash([{ path: 'a' }, { path: 'a' }])).toThrow('Two files')
	})
})
