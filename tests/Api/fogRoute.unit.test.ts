// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mapHasher } from '#lib/Map/Editor/mapExporter.ts'
import { terrainData } from '#lib/GameData/terrain.ts'
import { unitData } from '#lib/GameData/unit.ts'
import { buildingData } from '#lib/GameData/building.ts'
import type { FogEvent } from '#lib/Game/fogView.ts'

type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
	tables: {} as Record<string, Row[]>,
	published: [] as [string, { events: FogEvent[] }][],
	mail: [] as string[],
	boardDown: false,
}))

const has = (row: Row, where: Row = {}) =>
	Object.entries(where).every(([key, want]) => {
		if (!want || typeof want !== 'object') return row[key] === want
		const { gte = -Infinity, gt = -Infinity, lt = Infinity } = want as Record<string, number>
		const cell = Number(row[key])
		return cell >= gte && cell > gt && cell < lt
	})
const rows = (table: string) => (h.tables[table] ??= [])
const taken = (row: Row) =>
	rows('game_event').some(
		(r) =>
			r.session === row.session &&
			(r.seq === row.seq ||
				(row.sender_session &&
					r.sender_session === row.sender_session &&
					r.client_seq === row.client_seq))
	)

vi.mock('#lib/Game/refusal.ts', () => ({ REFUSE_ILLEGAL_MOVES: true, FOG_ON_SERVER: true }))
vi.mock('#lib/Security/serverLogs.ts', () => ({ logToErrorDb: async () => {} }))
vi.mock('#lib/Game/asyncNotify.server.ts', () => ({
	notifyAsyncYourTurn: async (m: { nextUserAuth: string | null }) => {
		if (m.nextUserAuth) h.mail.push(m.nextUserAuth)
	},
	notifyAsyncResignation: async () => {},
	notifyAsyncTimeout: async () => {},
}))
vi.mock('#lib/dontcode/server.ts', () => ({
	kv: { set: async () => {}, get: async () => null },
	realtime: {
		tryPublish: async (channel: string, frame: never) => void h.published.push([channel, frame]),
	},
	db: {
		find: async (t: string, q: { where?: Row } = {}) => rows(t).filter((r) => has(r, q.where)),
		findOne: async (t: string, q: { where?: Row } = {}) => {
			if (t === 'game_board' && h.boardDown) throw new Error('try again later')
			return rows(t).find((r) => has(r, q.where)) ?? null
		},
		insertIgnoreConflict: async (t: string, row: Row) => {
			if (t === 'game_event' && taken(row)) return null
			rows(t).push(row)
			return row
		},
		update: async (t: string, where: Row, patch: Row) => {
			const hit = rows(t).filter((r) => has(r, where))
			for (const row of hit) Object.assign(row, patch)
			return { count: hit.length }
		},
	},
}))

import { GET, POST } from '../../src/routes/api/game/[session]/fog/+server'
import { GET as EVENTS } from '../../src/routes/api/game/[session]/events/+server'
import { GET as PREVIEW } from '../../src/routes/api/game/[session]/preview/+server'
import { GET as LOG } from '../../src/routes/api/game/[session]/log/+server'
import { POST as MOVE } from '../../src/routes/api/game/[session]/move/+server'

const TROOPER = unitData.findIndex((u) => u.name === 'Strike Commando')
const PLAINS = terrainData.findIndex((t) => t.name === 'Plains')
const REFINERY = buildingData.findIndex((b) => b.name === 'Oil Refinery')
const COLS = 12

let session = ''
let rooms = 0

type Handler = (event: never) => Promise<Response>
const call = async (
	handler: unknown,
	user: string,
	init: { query?: string; body?: object } = {}
) => {
	const url = new URL(`https://game.test/?${init.query ?? ''}`)
	const response = await (handler as Handler)({
		url,
		request: new Request(url, init.body ? { method: 'POST', body: JSON.stringify(init.body) } : {}),
		params: { session },
		locals: { session: user },
	} as never)
	return { status: response.status, body: await response.json() }
}
const look = (user: string, since?: number) =>
	call(GET, user, { query: since === undefined ? '' : `since=${since}` })
const play = (user: string, event: object, clientSeq: number, since = -1) =>
	call(POST, user, { body: { event, clientSeq, since } })
const seatOf = (user: string) => h.tables.game_member.find((s) => s.user_session === user)!
const room = () => h.tables.game_room[0]

const open = (units: [tile: number, team: number][]) => {
	const layer = <T>(value: () => T) => Array.from({ length: COLS * COLS }, value)
	const map = {
		cols: COLS,
		rows: COLS,
		layers: {
			ground: layer(() => ({ type: PLAINS, state: 0 })),
			sky: layer(() => null),
			units: layer(() => null as UnitObject | null),
			buildings: layer(() => null as BuildingObject | null),
		},
	} as unknown as MapObject
	for (const [tile, team] of units) map.layers.units[tile] = { type: TROOPER, state: 0, team }
	map.layers.buildings[143] = { type: REFINERY, state: 0, team: 1 }
	h.tables.game_board = [{ session, map_data: mapHasher(map), fogged: true }]
}

beforeEach(() => {
	session = `room${rooms++}`
	h.published = []
	h.mail = []
	h.boardDown = false
	h.tables = {
		game_member: [
			{ session, user_session: 'ada', user_auth: 'ada@', seat: 0, team: 0 },
			{ session, user_session: 'bob', user_auth: 'bob@', seat: 1, team: 1 },
		],
		game_room: [
			{ session, map_id: 'm', seed: 7, current_turn: 'ada', surrendered: [], expires_at: 9e15 },
		],
	}
	open([
		[0, 0],
		[3, 1],
		[100, 1],
	])
})

const HIDDEN = 100
const unitsOf = (events: FogEvent[]) =>
	events.at(-1)!.view!.board.units.flatMap((unit, tile) => (unit ? [tile] : []))

describe('looking', () => {
	it('gives each player their own board', async () => {
		expect(unitsOf((await look('ada')).body.events)).toEqual([0])
		expect(unitsOf((await look('bob')).body.events)).toEqual([3, HIDDEN])
	})

	it('is for members only', async () => {
		await expect(look('eve')).rejects.toMatchObject({ status: 403 })
	})

	it('hands over the moves only once the match has ended', async () => {
		await expect(call(GET, 'ada', { query: 'full=1' })).rejects.toMatchObject({ status: 403 })
		await play('ada', { kind: 'surrender', team: 0 }, 0)
		const { body } = await call(GET, 'bob', { query: 'full=1' })
		expect(body.actions).toEqual([{ kind: 'surrender', team: 0 }])
	})
})

describe('a move', () => {
	const intoTheDark = { kind: 'move', from: 0, to: 3, path: [0, 1, 2, 3] }

	it('comes back as it really went, and is kept that way', async () => {
		const { status, body } = await play('ada', intoTheDark, 0)
		const went = { kind: 'move', from: 0, to: 2, path: [0, 1, 2], blocked: 3 }
		expect(status).toBe(200)
		expect(body).toMatchObject({ action: went, lastEventId: 0, clientSeq: 1 })
		expect(body.events).toMatchObject([{ id: 0, after: -1, mine: true }])
		expect(h.tables.game_event[0].action).toEqual(went)
	})

	it('tells the other player only what they saw, on their own channel', async () => {
		await play('ada', { kind: 'move', from: 0, to: 2, path: [0, 1, 2] }, 0)
		expect(h.published).toHaveLength(1)
		const [channel, frame] = h.published[0]
		expect(channel).toBe(`seat:${session}:bob`)
		expect(frame.events).toMatchObject([{ id: 0, play: { kind: 'walk', stretches: [[1, 2]] } }])
	})

	it('is answered again, not played again, when it is sent twice', async () => {
		const first = await play('ada', intoTheDark, 0)
		const again = await play('ada', intoTheDark, 0)
		expect(again.body.action).toEqual(first.body.action)
		expect(h.tables.game_event).toHaveLength(1)
		expect((await play('ada', intoTheDark, 5)).body).toEqual({ expected: 1, received: 5 })
	})

	it('is refused when illegal or out of turn, and nobody hears of it', async () => {
		expect((await play('ada', { kind: 'move', from: 0, to: 60 }, 0)).status).toBe(422)
		await expect(play('bob', { kind: 'end-turn' }, 0)).rejects.toMatchObject({ status: 403 })
		expect(h.tables.game_event ?? []).toHaveLength(0)
		expect(h.published).toHaveLength(0)
	})

	it('can only give up its own side', async () => {
		await play('bob', { kind: 'surrender', team: 0 }, 0)
		expect(h.tables.game_event[0].action).toEqual({ kind: 'surrender', team: 1 })
	})
})

describe('a computer side', () => {
	beforeEach(() => {
		Object.assign(seatOf('bob'), { user_session: 'cpu', user_auth: null, is_ai: true })
	})

	it('plays on the server as soon as the turn is its own', async () => {
		const { body } = await play('ada', { kind: 'end-turn' }, 0)
		const last = h.tables.game_event.at(-1)!
		expect(last).toMatchObject({ user_session: 'cpu', next_turn: 'ada' })
		expect(body.lastEventId).toBeGreaterThan(0)
		expect(body.events.at(-1).patch.match.currentTeam).toBe(0)
		expect(JSON.stringify(body)).not.toMatch(new RegExp(`\\b${HIDDEN}\\b`))
	})

	const turnLeftUnplayed = () => {
		h.tables.game_event = [
			{
				session,
				seq: 0,
				user_session: 'ada',
				sender_session: 'ada',
				client_seq: 0,
				action: { kind: 'end-turn' },
				next_turn: 'cpu',
				ts: 0,
			},
		]
	}

	it('is picked up by whoever looks next if its turn was never played', async () => {
		turnLeftUnplayed()
		const [one, two] = await Promise.all([look('ada'), look('ada')])
		const played = h.tables.game_event.length
		expect(played).toBe(2)
		expect(one.body.lastEventId).toBeGreaterThan(0)
		await look('ada')
		expect(h.tables.game_event).toHaveLength(played)
		expect(two.status).toBe(200)
	})

	it('cannot be played by a person', async () => {
		turnLeftUnplayed()
		await expect(play('ada', { kind: 'end-turn' }, 1)).rejects.toMatchObject({ status: 403 })
	})

	it('hands an async turn on with a fresh clock and an email', async () => {
		Object.assign(room(), {
			mode: 'async',
			start_at: 1,
			turn_timeout_ms: 86_400_000,
			turn_deadline: Date.now() + 1000,
		})
		const { body } = await play('ada', { kind: 'end-turn' }, 0)
		expect(room().current_turn).toBe('ada')
		expect(body.turnDeadline).toBeGreaterThan(Date.now() + 80_000_000)
		expect(h.mail).toEqual(['ada@'])
	})
})

describe('every other way to the moves', () => {
	it('is shut while the match is on', async () => {
		const outdated = { status: 426 }
		await expect(call(EVENTS, 'ada')).rejects.toMatchObject(outdated)
		await expect(
			call(MOVE, 'ada', { body: { events: [{ kind: 'end-turn' }], clientSeq: 0 } })
		).rejects.toMatchObject(outdated)
		await expect(call(LOG, 'ada')).rejects.toMatchObject({ status: 403 })
	})

	it('is a finished picture in the game list', async () => {
		const { body } = await call(PREVIEW, 'ada')
		expect(Object.keys(body)).toEqual(['snapshot'])
		expect(body.snapshot.units[HIDDEN]).toBeNull()
		expect(body.snapshot.units[3]).toBeNull()
		expect(body.snapshot.units[0]).toMatchObject({ team: 0 })
		expect(body.snapshot.visible).toContain(2)
	})

	it('stays shut when the room cannot be read', async () => {
		h.boardDown = true
		await expect(call(EVENTS, 'ada')).rejects.toBeTruthy()
	})
})
