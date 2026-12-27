// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ calls: [] as [string, Record<string, unknown>][] }))

vi.mock('$env/dynamic/private', () => ({
	env: { DONTCODE_API_URL: 'https://gateway.test', DONTCODE_API_KEY: 'dc_test' },
}))
vi.mock('$lib/Notifications/email.server', () => ({ rememberEmail: async () => {} }))
vi.mock('dontcode', () => {
	const call = (name: string) => async (input: Record<string, unknown>) => {
		h.calls.push([name, input])
		return { success: true, userId: 'u', tokens: { AccessToken: 't', ExpiresIn: 60 } }
	}
	return {
		isDontCodeError: () => false,
		DontCodeError: Error,
		dontcode: () => ({
			auth: {
				signup: call('signup'),
				login: call('login'),
				verifyEmail: call('verifyEmail'),
				forgotPassword: call('forgotPassword'),
				resetPassword: call('resetPassword'),
				mfa: { challenge: call('challenge') },
			},
		}),
	}
})

import { POST as signup } from '../../src/routes/api/auth/signup/+server'
import { POST as login } from '../../src/routes/api/auth/login/+server'
import { POST as verify } from '../../src/routes/api/auth/verify-email/+server'
import { POST as forgot } from '../../src/routes/api/auth/forgot-password/+server'
import { POST as reset } from '../../src/routes/api/auth/reset-password/+server'
import { POST as mfa } from '../../src/routes/api/auth/mfa/+server'

const send = async (handler: typeof login, body: Record<string, unknown>) => {
	const request = new Request('https://game.test/', {
		method: 'POST',
		body: JSON.stringify(body),
	})
	const cookies = { get: () => 'challenge', set: () => {}, delete: () => {} }
	const response = await handler({ request, cookies } as unknown as Parameters<typeof login>[0])
	return { request, response }
}

beforeEach(() => {
	h.calls.length = 0
})

describe('sign-in calls', () => {
	const email = 'ada@example.com'
	it.each<[string, typeof login, Record<string, unknown>]>([
		['signup', signup, { email, password: 'pw' }],
		['login', login, { email, password: 'pw' }],
		['verifyEmail', verify, { email, code: '123456' }],
		['forgotPassword', forgot, { email }],
		['resetPassword', reset, { email, code: '123456', password: 'pw' }],
		['challenge', mfa, { code: '123456' }],
	])('%s names the visitor', async (name, handler, body) => {
		const { request, response } = await send(handler, body)
		expect(response.status).toBe(200)
		expect(h.calls[0][0]).toBe(name)
		for (const [, input] of h.calls) expect(input.request).toBe(request)
	})

	it('verifies a code against the account it was sent to', async () => {
		await send(verify, { email, code: '123456' })
		expect(h.calls[0][1]).toMatchObject({ email, code: '123456' })
	})

	it('asks for the email when verifying without one', async () => {
		const { response } = await send(verify, { code: '123456' })
		expect(response.status).toBe(400)
		expect(h.calls).toEqual([])
	})
})
