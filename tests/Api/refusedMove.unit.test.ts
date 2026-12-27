// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { deriveFromHash, mapHasher } from '#lib/Map/Editor/mapExporter.ts'
import { terrainData } from '#lib/GameData/terrain.ts'
import { unitData } from '#lib/GameData/unit.ts'
import { buildingData } from '#lib/GameData/building.ts'

type Row = Record<string, unknown>
const h = vi.hoisted(() => ({
	refuse: true,
	tables: {} as Record<string, Row[]>,
	published: [] as unknown[],
}))

const has = (row: Row, where: Row = {}) =>
	Object.entries(where).every(([key, want]) => {
		if (!want || typeof want !== 'object') return row[key] === want
		const { gte = -Infinity, gt = -Infinity, lt = Infinity } = want as Record<string, number>
		const cell = Number(row[key])
		return cell >= gte && cell > gt && cell < lt
	})
const rows = (table: string) => (h.tables[table] ??= [])

vi.mock('#lib/Game/refusal.ts', () => ({
	FOG_ON_SERVER: false,
	get REFUSE_ILLEGAL_MOVES() {
		return h.refuse
	},
}))
vi.mock('#lib/Security/serverLogs.ts', () => ({ logToErrorDb: async () => {} }))
vi.mock('#lib/Game/asyncNotify.server.ts', () => ({}))
vi.mock('#lib/dontcode/server.ts', () => ({
	kv: { set: async () => {}, get: async () => null },
	realtime: { tryPublish: async (_: string, frame: unknown) => void h.published.push(frame) },
	db: {
		find: async (t: string, q: { where?: Row } = {}) => rows(t).filter((r) => has(r, q.where)),
		findOne: async (t: string, q: { where?: Row } = {}) =>
			rows(t).find((r) => has(r, q.where)) ?? null,
		insertIgnoreConflict: async (t: string, row: Row) => (rows(t).push(row), row),
		update: async () => ({ count: 1 }),
	},
}))

import { POST } from '../../src/routes/api/game/[session]/move/+server'

const TROOPER = unitData.findIndex((u) => u.name === 'Strike Commando')
const PLAINS = terrainData.findIndex((t) => t.name === 'Plains')
const REFINERY = buildingData.findIndex((b) => b.name === 'Oil Refinery')

const play = async (user: string, events: object[], clientSeq: number, session = 'room') => {
	const response = await POST({
		request: new Request('https://game.test', {
			method: 'POST',
			body: JSON.stringify({ events, clientSeq }),
		}),
		params: { session },
		locals: { session: user },
	} as unknown as Parameters<typeof POST>[0])
	return { status: response.status, body: await response.json() }
}

beforeEach(() => {
	const layer = <T>(value: () => T) => Array.from({ length: 64 }, value)
	const map = {
		cols: 8,
		rows: 8,
		layers: {
			ground: layer(() => ({ type: PLAINS, state: 0 })),
			sky: layer(() => null),
			units: layer(() => null as UnitObject | null),
			buildings: layer(() => null as BuildingObject | null),
		},
	} as unknown as MapObject
	map.layers.units[0] = { type: TROOPER, state: 0, team: 0 }
	map.layers.units[40] = { type: TROOPER, state: 0, team: 1 }
	map.layers.units[56] = { type: TROOPER, state: 0, team: 2 }
	map.layers.buildings[63] = { type: REFINERY, state: 0, team: 1 }
	h.published = []
	h.refuse = true
	h.tables = {
		game_member: [
			{ session: 'room', user_session: 'ada', seat: 0, team: 0 },
			{ session: 'room', user_session: 'bob', seat: 1, team: 1 },
			{ session: 'room', user_session: 'cat', seat: 2, team: 2 },
		],
		game_room: [
			{ session: 'room', map_id: 'm', current_turn: 'ada', surrendered: [], expires_at: 9e15 },
		],
		game_board: [{ session: 'room', map_data: mapHasher(map) }],
	}
})

const step = { kind: 'move', from: 0, to: 1 }

describe('relaying a turn', () => {
	it('records one the rules allow', async () => {
		const { status } = await play('ada', [step, { kind: 'end-turn' }], 0)
		expect(status).toBe(200)
		expect(h.tables.game_event).toHaveLength(1)
		expect(h.tables.game_event[0].next_turn).toBe('bob')
	})

	it("doesn't let the player ending a turn skip somebody", async () => {
		await play('ada', [step, { kind: 'end-turn', next: 2 }], 0)
		expect(h.tables.game_event[0].next_turn).toBe('bob')
	})

	it('refuses the whole turn over one illegal move, and shows it to nobody', async () => {
		const teleport = { kind: 'move', from: 1, to: 60 }
		const { status, body } = await play('ada', [step, teleport, { kind: 'end-turn' }], 0)
		expect(status).toBe(422)
		expect(body).toEqual({ refused: 1 })
		expect(h.tables.game_event ?? []).toHaveLength(0)
		expect(h.published).toHaveLength(0)
	})

	it('records an illegal move too while refusing is off', async () => {
		h.refuse = false
		const { status } = await play('ada', [{ kind: 'move', from: 0, to: 60 }], 0)
		expect(status).toBe(200)
		expect(h.tables.game_event).toHaveLength(1)
	})

	it('refuses nothing without the board the match opened on', async () => {
		h.tables.game_room[0].session = 'unkept'
		for (const seat of h.tables.game_member) seat.session = 'unkept'
		h.tables.game_board = []
		const { status } = await play('ada', [{ kind: 'move', from: 0, to: 60 }], 0, 'unkept')
		expect(status).toBe(200)
	})

	it("knows where the room's own roll put a unit", async () => {
		const tiles = [2, 3, 4, 5, 6]
		const at = tiles.map((x) => `${x},3`).join('|')
		const map = deriveFromHash(h.tables.game_board[0].map_data as string)
		map.script = `<start>\nrandom unit: 0,"Strike Commando" @ ${at}\n</start>`
		const landedBySeed: number[] = []
		for (let seed = 1; seed <= 6; seed++) {
			const landed: number[] = []
			for (const x of tiles) {
				const session = `rolled-${seed}-${x}`
				h.tables.game_board = [{ session, map_data: mapHasher(map) }]
				h.tables.game_event = []
				Object.assign(h.tables.game_room[0], { session, seed })
				for (const seat of h.tables.game_member) seat.session = session
				const walk = { kind: 'move', from: 24 + x, to: 32 + x }
				if ((await play('ada', [walk], 0, session)).status === 200) landed.push(x)
			}
			expect(landed).toHaveLength(1)
			landedBySeed.push(landed[0])
		}
		expect(new Set(landedBySeed).size).toBeGreaterThan(1)
	})

	it('still answers a turn sent again after the next player has moved', async () => {
		const turn = [step, { kind: 'end-turn' }]
		await play('ada', turn, 0)
		await play('bob', [{ kind: 'end-turn' }], 0)
		const { status, body } = await play('ada', turn, 0)
		expect(status).toBe(200)
		expect(body.appended).toBe(2)
		expect(h.tables.game_event).toHaveLength(2)
	})
})
