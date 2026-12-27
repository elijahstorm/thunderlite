// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
	uploads: [] as { path: string; type: string }[],
	updates: [] as unknown[][],
	inserts: [] as Record<string, unknown>[],
}))

vi.mock('#lib/Security/serverLogs.ts', () => ({ logToErrorDb: () => {} }))
vi.mock('#lib/Security/serverLogs.ts', () => ({ logToErrorDb: () => {} }))
vi.mock('#lib/dontcode/server.ts', () => ({
	isDontCodeError: () => false,
	storage: {
		uploadPublic: async (path: string, _data: unknown, type: string) => {
			h.uploads.push({ path, type })
			return { key: path, url: `https://storage.dontcode.cafe/${path}` }
		},
	},
	db: {
		count: async () => 0,
		update: async (...args: unknown[]) => void h.updates.push(args),
		insert: async (_table: string, row: Record<string, unknown>) => {
			h.inserts.push(row)
			return { id: 1 }
		},
	},
}))

import { POST as postAvatar } from '../../src/routes/api/user/[userAuth]/image/+server'
import { POST as postMap } from '../../src/routes/api/upload/+server'
import { GET as getImage } from '../../src/routes/api/img/[...path]/+server'

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0])
const SVG = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'

const post = (body: BodyInit, type = 'image/png') =>
	new Request('https://game.test/', { method: 'POST', body, headers: { 'content-type': type } })

beforeEach(() => {
	h.uploads.length = h.updates.length = h.inserts.length = 0
})

describe('avatar upload', () => {
	const send = (user: string | undefined, target: string, body: BodyInit, type?: string) =>
		postAvatar({
			params: { userAuth: target },
			locals: { user },
			request: post(body, type),
		} as unknown as Parameters<typeof postAvatar>[0])

	it('saves the signed-in player own picture, typed by its bytes', async () => {
		expect((await send('ada', 'ada', PNG, 'text/html')).status).toBe(200)
		expect(h.uploads).toMatchObject([{ type: 'image/png' }])
		expect(h.updates).toHaveLength(1)
	})

	it.each<[string, number, string | undefined, string, BodyInit]>([
		['a signed-out visitor', 401, undefined, 'ada', PNG],
		['another player', 403, 'eve', 'ada', PNG],
		['a script dressed as a picture', 400, 'ada', 'ada', SVG],
		['a file past the limit', 413, 'ada', 'ada', new Uint8Array(4_000_001)],
	])('refuses %s', async (_name, status, user, target, body) => {
		await expect(send(user, target, body)).rejects.toMatchObject({ status })
		expect(h.uploads).toEqual([])
		expect(h.updates).toEqual([])
	})
})

describe('map upload', () => {
	const dataUrl = (type: string, bytes: Uint8Array | string) =>
		`data:${type};base64,${Buffer.from(bytes).toString('base64')}`
	const send = (body: Record<string, unknown>) =>
		postMap({
			locals: { user: 'ada' },
			request: post(JSON.stringify(body), 'application/json'),
		} as unknown as Parameters<typeof postMap>[0])

	it('types the preview by its bytes and keeps the name short', async () => {
		const name = 'n'.repeat(500)
		await send({ name, encoded: 'board', thumbnail: dataUrl('text/html', PNG) })
		expect(h.uploads).toMatchObject([{ type: 'image/png' }])
		expect(h.inserts[0].name).toBe('n'.repeat(100))
	})

	it('refuses a preview that is not a picture', async () => {
		const thumbnail = dataUrl('image/png', SVG)
		await expect(send({ encoded: 'board', thumbnail })).rejects.toMatchObject({ status: 400 })
		expect(h.uploads).toEqual([])
	})

	it('refuses an oversized board', async () => {
		const encoded = 'x'.repeat(1_000_001)
		await expect(send({ encoded, thumbnail: dataUrl('image/png', PNG) })).rejects.toMatchObject({
			status: 413,
		})
	})
})

describe('image proxy', () => {
	const get = async (body: BodyInit | null, type: string, status = 200) =>
		getImage({
			params: { path: 'p/a' },
			fetch: async () => new Response(body, { status, headers: { 'content-type': type } }),
		} as unknown as Parameters<typeof getImage>[0])

	it('serves a stored picture under its real type', async () => {
		const response = await get(PNG, 'application/json')
		expect(response.status).toBe(200)
		expect(response.headers.get('content-type')).toBe('image/png')
		expect(response.headers.get('x-content-type-options')).toBe('nosniff')
		expect(response.headers.get('content-security-policy')).toContain('sandbox')
		expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG)
	})

	it.each([
		['image/svg+xml', SVG],
		['image/png', '<!doctype html><script>alert(1)</script>'],
	])('never passes on a page claiming %s', async (type, body) => {
		const response = await get(body, type)
		expect(response.status).toBe(415)
		expect(await response.text()).toBe('')
		expect(response.headers.get('cache-control')).toBe('no-store')
	})

	it('passes a missing picture through uncached', async () => {
		const response = await get(null, 'text/plain', 404)
		expect(response.status).toBe(404)
		expect(response.headers.get('cache-control')).toBe('no-store')
	})
})
