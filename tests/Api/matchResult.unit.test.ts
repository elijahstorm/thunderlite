// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { LoggedAction } from '#lib/Game/matchVerdict.ts'

const h = vi.hoisted(() => ({
	log: [] as unknown[],
	match: null as { id: number; winner_team: number | null } | null,
	matchRows: [] as Record<string, unknown>[],
	settled: [] as Record<string, unknown>[],
	finished: 0,
	board: '',
	kept: true,
}))

vi.mock('#lib/Security/serverLogs.ts', () => ({ logToErrorDb: () => {} }))
vi.mock('#lib/Notifications/email.server.ts', () => ({
	notify: async () => {},
	profileName: async () => 'Ada',
	rememberEmail: async () => {},
}))
vi.mock('#lib/Game/matchSettlement.server.ts', () => ({
	settleOnlineMatch: async (args: Record<string, unknown>) => void h.settled.push(args),
}))
vi.mock('#lib/Game/roomBoard.server.ts', () => ({
	roomBoard: async () => h.board,
	pinnedBoard: async () => (h.kept ? h.board : null),
}))
vi.mock('#lib/Game/store.server.ts', () => ({
	gameStore: {
		roster: async () => [
			{ userSession: 's-ada', userAuth: 'ada', team: 0, isAi: false },
			{ userSession: 's-bob', userAuth: 'bob', team: 1, isAi: false },
		],
		logSummary: async () => ({
			rounds: 3,
			lastEventId: 9,
			surrendered: new Set(),
			entries: h.log,
		}),
		clearPlayerGame: async () => {},
		finishAsyncRoom: async () => void h.finished++,
	},
}))
vi.mock('#lib/dontcode/server.ts', () => ({
	db: {
		find: async () => [],
		findOne: async (table: string) =>
			table === 'matches' ? h.match : { map_id: 'm', mode: 'live', seed: 1 },
		insertIgnoreConflict: async (table: string, row: Record<string, unknown>) => {
			if (table !== 'matches') return { id: 1 }
			h.matchRows.push(row)
			h.match = { id: 7, winner_team: row.winner_team as number | null }
			return { id: 7 }
		},
	},
}))

import { POST } from '../../src/routes/api/game/[session]/result/+server'
import { mapHasher } from '#lib/Map/Editor/mapExporter.ts'
import { unitData } from '#lib/GameData/unit.ts'
import { terrainData } from '#lib/GameData/terrain.ts'

const TROOPER = unitData.findIndex((u) => u.name === 'Strike Commando')
const PLAINS = terrainData.findIndex((t) => t.name === 'Plains')
const boardOf = (script?: string) =>
	mapHasher({
		cols: 8,
		rows: 8,
		script,
		layers: {
			ground: Array.from({ length: 64 }, () => ({ type: PLAINS, state: 0 })),
			sky: new Array(64).fill(null),
			units: Array.from({ length: 64 }, (_, i) =>
				i === 0 || i === 6 ? { type: TROOPER, state: 0, team: i ? 1 : 0 } : null
			),
			buildings: new Array(64).fill(null),
		},
	} as unknown as MapObject)

const quit = (team: number): LoggedAction => ({ team, action: { kind: 'surrender', team } })

const claim = (who: 'ada' | 'bob', winner: number | null) =>
	POST({
		params: { session: 'room' },
		locals: { user: who, session: `s-${who}` },
		request: new Request('https://game.test/', {
			method: 'POST',
			body: JSON.stringify({ mode: 'online', team: who === 'ada' ? 0 : 1, winner, turns: 3 }),
		}),
	} as unknown as Parameters<typeof POST>[0])

beforeEach(() => {
	h.log = []
	h.match = null
	h.kept = true
	h.matchRows.length = 0
	h.settled.length = 0
	h.finished = 0
	h.board = boardOf()
})

describe('who won an online match', () => {
	it('comes from the log, whoever reports first and whatever they say', async () => {
		h.log = [quit(0)]
		const response = await claim('ada', 0)
		expect(await response.json()).toMatchObject({ outcome: 'loss' })
		expect(h.matchRows[0]).toMatchObject({ winner_team: 1 })
		expect(h.settled[0]).toMatchObject({ winnerTeam: 1, rateable: true })
		expect(await (await claim('bob', 0)).json()).toMatchObject({ outcome: 'win' })
		expect(h.matchRows).toHaveLength(1)
	})

	it('records nothing and ends nothing while the log has no winner', async () => {
		const response = await claim('ada', 0)
		expect(response.status).toBe(409)
		expect(await response.json()).toEqual({ pending: true })
		expect(h.matchRows).toEqual([])
		expect(h.finished).toBe(0)
	})

	it('gives no rating to a winner whose log breaks the rules', async () => {
		h.log = [{ team: 0, action: { kind: 'attack', from: 0, to: 6 } }, quit(1)]
		await claim('ada', 0)
		expect(h.settled[0]).toMatchObject({ winnerTeam: 0, rateable: false })
	})

	it('counts the winner a script decides, whatever they say', async () => {
		h.board = boardOf('<start>\ndefeat\n</start>')
		expect(await (await claim('ada', 0)).json()).toMatchObject({ outcome: 'loss' })
		expect(h.settled[0]).toMatchObject({ winnerTeam: 1, rateable: true })
	})

	it('takes the claim on a scripted map whose board was never kept, but never rates it', async () => {
		h.kept = false
		h.board = boardOf('<start></start>')
		expect(await (await claim('ada', 0)).json()).toMatchObject({ outcome: 'win' })
		expect(h.settled[0]).toMatchObject({ winnerTeam: 0, rateable: false })
	})
})
