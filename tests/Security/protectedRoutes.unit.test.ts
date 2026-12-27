// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ env: { DONTCODE_API_KEY: 'dc_test' } as Record<string, string> }))
vi.mock('$app/env/private', () => ({
	get DONTCODE_API_KEY() {
		return h.env.DONTCODE_API_KEY
	},
}))
// Tests load SvelteKit's browser build, whose redirect() reads the page's address.
vi.stubGlobal('window', { location: new URL('https://game.test') })
vi.mock('#lib/dontcode/server.ts', () => ({
	auth: { me: async (token: string) => (token === 'good' ? { id: 'me', email: null } : null) },
}))

import { isProtectedRoute } from '#lib/Security/protectedRoutes.ts'
import { handle } from '../../src/hooks.server'

type HandleInput = Parameters<typeof handle>[0]

const visit = (path: string, routeId: string | null, token?: string) => {
	const locals: App.Locals = {} as App.Locals
	const event = {
		url: new URL(path, 'https://game.test'),
		route: { id: routeId },
		request: new Request(new URL(path, 'https://game.test')),
		cookies: { get: () => token },
		locals,
	} as unknown as HandleInput['event']
	return { locals, response: handle({ event, resolve: async () => new Response('ran') }) }
}

beforeEach(() => {
	h.env.DONTCODE_API_KEY = 'dc_test'
})

describe('isProtectedRoute', () => {
	it.each([
		'/(dashboard)/my/friends',
		'/(dashboard)/me',
		'/(app)/play/[session]',
		'/(app)/make',
		'/chat/[auth]',
		'/api/users',
		'/api/users/friends',
		'/api/user/[userAuth]/image',
		'/api/game/[session]/move',
	])('guards %s', (id) => expect(isProtectedRoute(id)).toBe(true))

	it.each([
		'/',
		'/(app)/map/[id]',
		'/(app)/users/[userAuth]',
		'/(app)/editor',
		'/api/maps',
		'/api/auth/login',
		'/api/cron/prune-messages',
		'/meteor',
		null,
	])('leaves %s open', (id) => expect(isProtectedRoute(id)).toBe(false))
})

describe('the request hook', () => {
	it.each(['/api/users', '/api/%75sers', '/%61pi/users'])(
		'sends a signed-out visitor away from %s',
		async (path) => {
			await expect(visit(path, '/api/users').response).rejects.toMatchObject({ status: 303 })
		}
	)

	it('remembers where a signed-out visitor was going', async () => {
		await expect(visit('/my/maps?p=2', '/(dashboard)/my/maps').response).rejects.toMatchObject({
			location: `/login?redirectTo=${encodeURIComponent('/my/maps?p=2')}`,
		})
	})

	it('gives a signed-in player a session', async () => {
		const { locals, response } = visit('/api/%75sers', '/api/users', 'good')
		expect(await (await response).text()).toBe('ran')
		expect(locals.session).toMatch(/^[0-9a-f]{64}$/)
	})

	it('refuses to derive a session from a guessable secret', async () => {
		h.env.DONTCODE_API_KEY = ''
		await expect(visit('/api/users', '/api/users', 'good').response).rejects.toThrow(
			'DONTCODE_API_KEY'
		)
	})
})
