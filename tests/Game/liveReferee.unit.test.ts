import { beforeEach, describe, expect, it, vi } from 'vitest'
import { gameState, initGameStateFromMap } from '#lib/Engine/gameState.ts'
import { applyAction } from '#lib/Engine/applyAction.ts'
import { createLiveReferee, isTurnAbandoned } from '#lib/Components/Socket/liveReferee.ts'
import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
import { terrainData } from '#lib/GameData/terrain.ts'
import { unitData } from '#lib/GameData/unit.ts'

vi.mock('#lib/Game/refusal.ts', () => ({ REFUSE_ILLEGAL_MOVES: true }))

const TROOPER = unitData.findIndex((u) => u.name === 'Strike Commando')
const PLAINS = terrainData.findIndex((t) => t.name === 'Plains')

let map: MapObject
let cpuTeams: number[]
const teams: Record<string, number> = { them: 0, me: 1 }
const referee = () =>
	createLiveReferee({ teamOf: (who) => teams[who] ?? null, cpuTeams: () => cpuTeams })

beforeEach(() => {
	const layer = <T>(value: () => T) => Array.from({ length: 64 }, value)
	map = {
		cols: 8,
		rows: 8,
		layers: {
			ground: layer(() => ({ type: PLAINS, state: 0 })),
			sky: layer(() => null),
			units: layer(() => null as UnitObject | null),
			buildings: layer(() => null),
		},
	} as unknown as MapObject
	map.layers.units[0] = { type: TROOPER, state: 0, team: 0 }
	map.layers.units[9] = { type: TROOPER, state: 0, team: 1 }
	cpuTeams = []
	initGameStateFromMap(map)
})

const step: SerializedAction = { kind: 'move', from: 0, to: 1 }

describe('a move another player publishes', () => {
	it('is let through when the rules allow it', () => {
		expect(referee().allows(map, 'them', step)).toBe(true)
	})

	it.each<[string, SerializedAction]>([
		['a jump across the board', { kind: 'move', from: 0, to: 63 }],
		['a tile that is not there', { kind: 'move', from: 0, to: 900 }],
		["moving somebody else's unit", { kind: 'move', from: 9, to: 10 }],
	])('is kept off the board: %s', (_, action) => {
		expect(referee().allows(map, 'them', action)).toBe(false)
	})

	it('can only surrender its own side', () => {
		expect(referee().allows(map, 'them', { kind: 'surrender', team: 1 })).toBe(false)
		expect(referee().allows(map, 'them', { kind: 'surrender', team: 0 })).toBe(true)
	})

	it('waits for its turn, and for a seat', () => {
		expect(referee().allows(map, 'me', { kind: 'end-turn' })).toBe(false)
		expect(referee().allows(map, 'stranger', step)).toBe(false)
	})

	it('may play a CPU side', () => {
		gameState.update((s) => ({ ...s, currentTeam: 1 }))
		const move: SerializedAction = { kind: 'move', from: 9, to: 10 }
		expect(referee().allows(map, 'them', move)).toBe(false)
		cpuTeams = [1]
		expect(referee().allows(map, 'them', move)).toBe(true)
	})

	it('may strike after walking, once', () => {
		const judge = referee()
		applyAction(map, step)
		const strike: SerializedAction = { kind: 'attack', from: 1, to: 9 }
		expect(judge.allows(map, 'them', strike)).toBe(false)
		judge.applied(map, step)
		expect(judge.allows(map, 'them', strike)).toBe(true)
	})
})

describe('a turn its player threw away', () => {
	const watching = { key: 'them:4', nextIndex: 2, gap: false, closed: false }

	it('is noticed when they start another', () => {
		expect(isTurnAbandoned(watching, 'them:9', 2)).toBe(true)
	})

	it('is not a turn that ended, is confirmed, or is still going', () => {
		expect(isTurnAbandoned({ ...watching, closed: true }, 'them:5', 2)).toBe(false)
		expect(isTurnAbandoned(watching, 'them:5', 0)).toBe(false)
		expect(isTurnAbandoned(watching, 'them:4', 2)).toBe(false)
		expect(isTurnAbandoned(watching, 'someone:1', 2)).toBe(false)
		expect(isTurnAbandoned(null, 'them:4', 2)).toBe(false)
	})
})
