import { beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import { fogOfWarEnabled } from '#lib/Engine/fogState.ts'
import { gameState, initGameStateFromMap } from '#lib/Engine/gameState.ts'
import { interactor } from '#lib/Engine/Interactor/interactor.ts'
import { interactionSource, interactionState } from '#lib/Engine/Interactor/interactionState.ts'
import { matchStatsList } from '#lib/Engine/matchStats.ts'
import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
import { outgoingActions } from '#lib/Engine/outgoingActions.ts'
import { setReferee } from '#lib/Engine/referee.ts'
import { applyAction } from '#lib/Engine/applyAction.ts'
import { installView, recountMatch } from '#lib/Components/Socket/fogBoard.ts'
import { runFog } from '#lib/Game/fogMatch.ts'
import { deriveFromHash, mapHasher } from '#lib/Map/Editor/mapExporter.ts'
import { terrainData } from '#lib/GameData/terrain.ts'
import { unitData } from '#lib/GameData/unit.ts'

const TROOPER = unitData.findIndex((u) => u.name === 'Strike Commando')
const PLAINS = terrainData.findIndex((t) => t.name === 'Plains')
const COLS = 12

const hashOf = (units: [tile: number, team: number][]) => {
	const layer = <T>(fill: () => T) => Array.from({ length: COLS * COLS }, fill)
	const map = {
		cols: COLS,
		rows: COLS,
		layers: {
			ground: layer(() => ({ type: PLAINS, state: 0 })),
			sky: layer(() => null),
			units: layer(() => null as UnitObject | null),
			buildings: layer(() => null),
		},
	} as unknown as MapObject
	for (const [tile, team] of units) map.layers.units[tile] = { type: TROOPER, state: 0, team }
	return mapHasher(map)
}
const viewOf = (mapHash: string, team: number, log: never[] = []) => {
	const run = runFog({ mapHash, seed: 1, log }, { since: new Map([[team, null]]) })
	if (run.status !== 'played') throw new Error(run.status)
	return run.told.get(team)![0].view!
}
const tilesOf = (map: MapObject) => map.layers.units.flatMap((u, tile) => (u ? [tile] : []))

const hash = hashOf([
	[0, 0],
	[2, 1],
	[100, 1],
])
let map: MapObject

beforeEach(() => {
	setReferee(null)
	map = deriveFromHash(hash)
	initGameStateFromMap(map)
	interactionState.set('select')
	interactionSource.set(null)
})

describe('putting a view on the board', () => {
	it('shows it, and only it', () => {
		installView(map, viewOf(hash, 0))
		expect(tilesOf(map)).toEqual([0, 2])
		expect(get(gameState)).toMatchObject({ currentTeam: 0, turnNumber: 1, phase: 'playing' })
		expect(get(gameState).players.map((p) => p.team)).toEqual([0, 1])
		expect(get(fogOfWarEnabled)).toBe(true)
	})

	it('keeps the unit objects overlays hold on to, even when they moved', () => {
		installView(map, viewOf(hash, 0))
		const [mine, theirs] = [map.layers.units[0], map.layers.units[2]]
		mine!.state = 3
		const view = viewOf(hash, 0)
		view.board.units[1] = view.board.units[2]
		view.board.units[2] = null
		view.board.units[0]!.health = 7
		installView(map, view)
		expect(map.layers.units[0]).toBe(mine)
		expect(mine).toMatchObject({ health: 7, state: 3 })
		expect(map.layers.units[1]).toBe(theirs)
		expect(map.layers.units[2]).toBeNull()
	})

	it('forgets what the view no longer says of a unit', () => {
		map.layers.units[0]!.attacked = true
		installView(map, viewOf(hash, 0))
		expect('attacked' in map.layers.units[0]!).toBe(false)
	})
})

describe('while the server decides', () => {
	it('does not call a side beaten because none of it is in sight', () => {
		setReferee({ ruling: async () => null })
		map.layers.units[2] = map.layers.units[100] = null
		applyAction(map, { kind: 'wait', tile: 0 })
		expect(get(gameState).phase).toBe('playing')
		setReferee(null)
		applyAction(map, { kind: 'wait', tile: 0 })
		expect(get(gameState).phase).toBe('gameOver')
	})

	const walkTo = (tile: number) => {
		interactor({ map, tile: 0 })
		interactor({ map, tile })
	}

	it('asks before a unit walks, and walks as far as the answer says', async () => {
		installView(
			map,
			viewOf(
				hashOf([
					[0, 0],
					[100, 1],
				]),
				0
			)
		)
		const sent: unknown[] = []
		const off = outgoingActions.subscribe((action) => void sent.push(action))
		sent.length = 0
		let rule: (ruled: never) => void = () => {}
		setReferee({ ruling: () => new Promise((resolve) => (rule = resolve as never)) })
		walkTo(3)
		expect(sent).toMatchObject([{ kind: 'move', from: 0, to: 3, path: [0, 1, 2, 3] }])
		await Promise.resolve()
		expect(map.layers.units[0]).not.toBeNull()
		rule({ kind: 'move', from: 0, to: 1, path: [0, 1], blocked: 2 } as never)
		await vi.waitFor(() => expect(map.layers.units[1]).not.toBeNull(), 3000)
		expect(get(gameState).actedTiles.has(1)).toBe(true)
		off()
	})

	it('stays put when the move is refused', async () => {
		installView(map, viewOf(hash, 0))
		setReferee({ ruling: async () => null })
		walkTo(1)
		await new Promise((resolve) => setTimeout(resolve, 20))
		expect(tilesOf(map)).toEqual([0, 2])
		expect(get(gameState).actedTiles.size).toBe(0)
	})
})

it('counts the results from the whole match, leaving the board on screen alone', () => {
	setReferee({ ruling: async () => null })
	const before = get(gameState)
	const actions: SerializedAction[] = [
		{ kind: 'end-turn' },
		{ kind: 'move', from: 2, to: 1, path: [2, 1] },
		{ kind: 'attack', from: 1, to: 0 },
		{ kind: 'end-turn' },
		{ kind: 'surrender', team: 0 },
	]
	// Twice, as when a player comes back to a finished match.
	recountMatch(hash, 1, actions)
	recountMatch(hash, 1, actions)
	const [first, second] = matchStatsList()
	expect(first.turnsTaken).toBe(1)
	expect(second.turnsTaken).toBe(1)
	expect(second.damageDealt).toBeGreaterThan(0)
	expect(get(gameState)).toBe(before)
})
