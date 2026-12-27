// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
	inserts: [] as { table: string; row: Record<string, unknown> }[],
	team: 1 as number | null,
}))

vi.mock('#lib/Security/serverLogs.ts', () => ({ logToErrorDb: () => {} }))
vi.mock('#lib/Database/Relationships/blocking.ts', () => ({
	getBlockState: async () => ({ blocked: false }),
}))
vi.mock('#lib/Notifications/email.server.ts', () => ({
	notify: async () => {},
	profileName: async () => 'Ada',
	rememberEmail: async () => {},
}))
vi.mock('#lib/Game/matchSettlement.server.ts', () => ({ settleOnlineMatch: async () => {} }))
vi.mock('#lib/Game/store.server.ts', () => ({
	gameStore: {
		roster: async () => [{ userSession: 's-ada', userAuth: 'ada', team: h.team, isAi: false }],
		logSummary: async () => ({ rounds: 3, lastEventId: 9, surrendered: new Set() }),
		clearPlayerGame: async () => {},
		finishAsyncRoom: async () => {},
	},
}))
vi.mock('#lib/dontcode/server.ts', () => {
	const insert = async (table: string, row: Record<string, unknown>) => {
		h.inserts.push({ table, row })
		return { id: 7 }
	}
	return {
		realtime: { tryPublish: async () => {} },
		db: { insert, insertIgnoreConflict: insert, find: async () => [], findOne: async () => null },
	}
})

import { POST as postMessage } from '../../src/routes/api/user/[userAuth]/message/+server'
import { POST as postResult } from '../../src/routes/api/game/[session]/result/+server'
import { MAX_MESSAGE_CHARS } from '#lib/Database/validators.ts'

beforeEach(() => {
	h.inserts.length = 0
	h.team = 1
})

describe('chat message', () => {
	const send = async (message: string) => {
		const body = new FormData()
		body.set('chat-input', message)
		const response = await postMessage({
			params: { userAuth: 'bob' },
			locals: { user: 'ada' },
			request: new Request('https://game.test/', { method: 'POST', body }),
		} as unknown as Parameters<typeof postMessage>[0])
		return response.json()
	}

	it('sends one at the limit', async () => {
		expect(await send('x'.repeat(MAX_MESSAGE_CHARS))).toEqual({ status: 'ok' })
		expect(h.inserts).toHaveLength(1)
	})

	it('stores nothing past the limit', async () => {
		expect(await send('x'.repeat(MAX_MESSAGE_CHARS + 1))).toEqual({ status: 'too long' })
		expect(h.inserts).toEqual([])
	})
})

describe('online match result', () => {
	const send = (session: string, team: number) =>
		postResult({
			params: { session: 'room' },
			locals: { user: 'ada', session },
			request: new Request('https://game.test/', {
				method: 'POST',
				body: JSON.stringify({ mode: 'online', team, winner: 0, turns: 3 }),
			}),
		} as unknown as Parameters<typeof postResult>[0])

	it('records the seat the player holds, not the team they claim', async () => {
		expect(await (await send('s-ada', 0)).json()).toMatchObject({ outcome: 'loss' })
		expect(h.inserts.find((entry) => entry.table === 'match_players')?.row).toMatchObject({
			team: 1,
			outcome: 'loss',
		})
	})

	it('falls back to the claim for a seat with no team', async () => {
		h.team = null
		expect(await (await send('s-ada', 0)).json()).toMatchObject({ outcome: 'win' })
	})

	it('refuses someone who was not in the match', async () => {
		await expect(send('s-eve', 0)).rejects.toMatchObject({ status: 403 })
		expect(h.inserts).toEqual([])
	})
})
