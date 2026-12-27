// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ minted: [] as { channels: string[]; publish: string[] }[] }))
vi.mock('#lib/Security/serverLogs.ts', () => ({ logToErrorDb: async () => {} }))
vi.mock('#lib/Game/store.server.ts', () => ({
	gameStore: { isMember: async (session: string) => session === 'mine' },
}))
vi.mock('#lib/dontcode/server.ts', () => ({
	isDontCodeError: () => false,
	realtime: {
		mintToken: async (input: (typeof h.minted)[number]) => (h.minted.push(input), { token: 't' }),
	},
}))

import { POST } from '../../src/routes/api/realtime/+server'

const connect = (...channels: string[]) =>
	POST({
		request: new Request('https://game.test', {
			method: 'POST',
			body: JSON.stringify({ operation: 'token', channels }),
		}),
		locals: { session: 'seat', user: 'me' },
	} as unknown as Parameters<typeof POST>[0])

beforeEach(() => {
	h.minted = []
})

describe('a realtime connection', () => {
	it.each(['game:mine', 'chat:mine'])('can send to %s', async (channel) => {
		await connect(channel)
		expect(h.minted[0]).toMatchObject({ channels: [channel], publish: [channel] })
	})

	it('only listens to global chat and its own mailbox', async () => {
		await connect('chat:global', 'dm:me')
		expect(h.minted[0]).toMatchObject({ channels: ['chat:global', 'dm:me'], publish: [] })
	})

	it('only listens to what the server tells its own seat', async () => {
		await connect('game:mine', 'seat:mine:seat')
		expect(h.minted[0]).toMatchObject({ publish: ['game:mine'] })
	})

	it.each([
		'game:theirs',
		'chat:theirs',
		'dm:them',
		'seat:mine:other',
		'seat:theirs:seat',
		'seat:mine',
	])('is refused %s', async (channel) => {
		await expect(connect(channel)).rejects.toMatchObject({ status: 403 })
		expect(h.minted).toHaveLength(0)
	})
})
