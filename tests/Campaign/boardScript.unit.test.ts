// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import { readFileSync, readdirSync } from 'node:fs'
import {
	asPlayedMove,
	listenToScript,
	openStage,
	parseMapScript,
	showable,
	startBoardScript,
} from '#lib/Campaign/boardScript.ts'
import { createCampaignInterface } from '#lib/Campaign/campaignInterface.ts'
import { createCampaignRunner } from '#lib/Campaign/campaignRunner.ts'
import { parseCutsceneScript } from '#lib/Campaign/cutsceneScript.ts'
import type { CutsceneEvent } from '#lib/Campaign/cutsceneTypes.ts'
import { applyAction } from '#lib/Engine/applyAction.ts'
import { fogOfWarEnabled } from '#lib/Engine/fogState.ts'
import { gameState, initGameStateFromMap } from '#lib/Engine/gameState.ts'
import { currentMatchSeed, setMatchSeed } from '#lib/Engine/matchSeed.ts'
import { snapshot, withSimulated } from '#lib/Engine/cpuAi/sim.ts'
import { illegalActions, checkTurn, judgeMatch, isRateable } from '#lib/Game/matchVerdict.ts'
import { deriveFromData, deriveFromHash, mapHasher } from '#lib/Map/Editor/mapExporter.ts'
import { buildAsyncPreview } from '#lib/Engine/asyncPreview.ts'
import { terrainData } from '#lib/GameData/terrain.ts'
import { unitData } from '#lib/GameData/unit.ts'
import { buildingData } from '#lib/GameData/building.ts'

// The campaign brings terrain in behind an animation; here it lands at once.
vi.mock('#lib/Engine/materialize.ts', async (original) => ({
	...(await original<object>()),
	beginMaterialize: (
		_tile: number,
		_kind: string,
		on: { onReveal?: () => void; onDone?: () => void }
	) => {
		on.onReveal?.()
		on.onDone?.()
	},
}))

const U = (name: string) => unitData.findIndex((u) => u.name === name)
const TROOPER = U('Strike Commando')
const COLS = 8
const SEED = 7

const board = (script: string, teams = 2): MapObject => {
	const layer = <T>(fill: () => T) => Array.from({ length: COLS * COLS }, fill)
	const units = layer(() => null as UnitObject | null)
	const buildings = layer(() => null as BuildingObject | null)
	for (let team = 0; team < teams; team++) {
		units[team * 3] = { type: TROOPER, state: 0, team }
		buildings[COLS * COLS - 1 - team] = {
			type: buildingData.findIndex((b) => b.name === 'Oil Refinery'),
			state: 0,
			team,
		}
	}
	return {
		cols: COLS,
		rows: COLS,
		script,
		layers: {
			ground: layer(() => ({
				type: terrainData.findIndex((t) => t.name === 'Plains'),
				state: 0,
			})),
			sky: layer(() => null),
			units,
			buildings,
		},
	} as unknown as MapObject
}

const open = (script: string, options = {}, teams = 2): MapObject => {
	const map = deriveFromHash(mapHasher(board(script, teams)))
	setMatchSeed(SEED)
	initGameStateFromMap(map)
	startBoardScript(map, options)
	return map
}
const endTurn = (map: MapObject) => applyAction(map, { kind: 'end-turn' }, { simulated: true })
const unitAt = (map: MapObject, x: number, y: number) => map.layers.units[y * COLS + x]
const end = (team: number) => ({ team, action: { kind: 'end-turn' as const } })

beforeEach(() => fogOfWarEnabled.set(false))

describe('a script on a shared board', () => {
	it('changes the board inside the move that starts the turn', () => {
		const map = open(
			'<start>\nadd unit: 0,"Strike Commando",2,2\n</start>\n<turn 0,1>\nadd unit: 1,"Strike Commando",4,4\n</turn>'
		)
		expect(unitAt(map, 2, 2)?.team).toBe(0)
		expect(unitAt(map, 4, 4)).toBeFalsy()
		endTurn(map)
		expect(unitAt(map, 4, 4)?.team).toBe(1)
	})

	it('fires a condition once, however long it stays true', () => {
		const map = open('<when team 0 units >= 1>\nadd unit: 0,"Strike Commando",2,2\n</when>')
		expect(unitAt(map, 2, 2)?.team).toBe(0)
		map.layers.units[2 * COLS + 2] = null
		endTurn(map)
		expect(unitAt(map, 2, 2)).toBeNull()
	})

	it("doesn't land a unit on one of its own side", () => {
		const map = open(
			'<start>\nadd unit: 0,"Scorpion Tank",0,0\nadd unit: 0,"Scorpion Tank",3,0\n</start>'
		)
		expect(unitAt(map, 0, 0)?.type).toBe(TROOPER)
		expect(unitAt(map, 3, 0)).toMatchObject({ team: 0, type: U('Scorpion Tank') })
	})

	it('leaves boards the computer only imagines alone', () => {
		const map = open('<turn 0,1>\nadd unit: 1,"Strike Commando",4,4\n</turn>')
		const imagined = snapshot(map)
		withSimulated(imagined, endTurn)
		expect(unitAt(imagined.map, 4, 4)).toBeFalsy()
		expect(unitAt(map, 4, 4)).toBeFalsy()
	})

	it('defeat is the first side losing, for everyone', () => {
		const map = open('<turn 0,1>\ndefeat\n</turn>')
		endTurn(map)
		expect(get(gameState)).toMatchObject({ phase: 'gameOver', winner: 1 })
	})

	it('hands the turn on when the script finishes off the side whose turn it is', () => {
		const map = open('<turn 0,1>\nkill unit: 3, 0\n</turn>', {}, 3)
		map.layers.buildings[COLS * COLS - 2] = null
		endTurn(map)
		expect(get(gameState)).toMatchObject({ phase: 'playing', currentTeam: 2 })
	})

	it('a script that makes no sense is no script', () => {
		const map = open('<start>\nnonsense: 1\n')
		endTurn(map)
		expect(get(gameState).currentTeam).toBe(1)
	})
})

describe('every campaign script', () => {
	const levels = readdirSync('src/lib/Campaign/levels').filter((f) => f.endsWith('.json'))

	it.each(levels)('%s: does to the board what the campaign does', async (file) => {
		const source = JSON.parse(readFileSync(`src/lib/Campaign/levels/${file}`, 'utf-8'))
		const script = readFileSync(`src/lib/Campaign/levels/${file.replace('.json', '.txt')}`, 'utf-8')
		expect(parseMapScript(script)).toBeTruthy()
		const read = (map: MapObject) => ({
			units: map.layers.units.map((u) => u && [u.type, u.team, u.health]),
			ground: map.layers.ground.map((g) => g.type),
			buildings: map.layers.buildings.map((b) => b && [b.type, b.team]),
			sky: map.layers.sky.map((s) => s?.type),
			state: {
				phase: get(gameState).phase,
				players: get(gameState).players.map((p) => [p.team, p.money, p.hasLost]),
			},
		})
		const fresh = (): MapObject => {
			const map = deriveFromData(structuredClone(source))
			map.script = script
			setMatchSeed(SEED)
			initGameStateFromMap(map)
			return map
		}

		const parsed = parseCutsceneScript(script)
		const slow = fresh()
		const runner = createCampaignRunner(
			parsed,
			createCampaignInterface({
				map: slow,
				talk: async () => {},
				camera: () => {},
				wait: async () => {},
			})
		)
		const enter = async () => {
			const { turnNumber, currentTeam } = get(gameState)
			await runner.enterTurn(turnNumber - 1, currentTeam)
			await runner.checkConditions(slow)
		}
		await runner.start()
		await enter()
		const expected = [read(slow)]
		for (let i = 0; i < 12 && get(gameState).phase === 'playing'; i++) {
			endTurn(slow)
			await enter()
			if (get(gameState).phase === 'playing') expected.push(read(slow))
		}

		const quick = fresh()
		startBoardScript(quick)
		const actual = [read(quick)]
		while (actual.length < expected.length) {
			endTurn(quick)
			actual.push(read(quick))
		}
		expect(actual).toEqual(expected)
	})
})

describe('what is left to show', () => {
	const spoken =
		'<start>\ntalk Ann: "Hello"\n</start>\n<turn 0,1>\ntalk Bob: "Mine now"\nfog: on\n</turn>'
	const speakers = (shown: CutsceneEvent[][]) =>
		shown.flat().flatMap((e) => (e.kind === 'talk' ? [e.speaker] : []))

	it('waits until the board has caught up, then plays in order', () => {
		const map = open(spoken, { live: true })
		const shown: CutsceneEvent[][] = []
		listenToScript(map, (events) => shown.push(events))
		expect(shown).toEqual([])
		openStage(map)
		endTurn(map)
		expect(speakers(shown)).toEqual(['Ann', 'Bob'])
	})

	it('someone coming back sees only what the last move set off', () => {
		const map = open(spoken, { live: true })
		const shown: CutsceneEvent[][] = []
		listenToScript(map, (events) => shown.push(events))
		asPlayedMove(map, () => endTurn(map))
		openStage(map)
		expect(speakers(shown)).toEqual(['Bob'])
		expect(get(fogOfWarEnabled)).toBe(true)
	})

	it('never includes a change to the board', () => {
		const { start } = parseCutsceneScript(
			'<start>\nadd unit: 0,"Strike Commando",2,2\nkill unit: 0, 0\nmove: 1, 1\nfunds: 0, 5\n</start>'
		)
		expect(showable(start).map((e) => e.kind)).toEqual(['camera'])
	})

	it('stays out of a replay on the server', () => {
		const map = open(spoken)
		expect(listenToScript(map, () => {})).toBeNull()
		endTurn(map)
		expect(get(fogOfWarEnabled)).toBe(false)
	})
})

describe('the server judging a scripted match', () => {
	const reinforced = mapHasher(board('<turn 0,1>\nadd unit: 1,"Strike Commando",4,4\n</turn>'))
	const step = {
		team: 1,
		action: { kind: 'move' as const, from: 36, to: 37, route: [36, 37] },
	}

	it('lets a side play the unit its script brought, and no unit it did not', () => {
		expect(checkTurn(reinforced, [end(0)], [step], SEED).status).toBe('legal')
		expect(checkTurn(reinforced, [], [{ ...step, team: 0 }], SEED).status).toBe('illegal')
		expect(checkTurn(reinforced, [end(0)], [step]).status).toBe('unknown')
		expect(illegalActions(reinforced, [end(0), step], SEED)).toEqual([])
	})

	it('names the winner a script decides, and it counts', () => {
		const hash = mapHasher(board('<turn 0,1>\ndefeat\n</turn>'))
		const verdict = judgeMatch(hash, [end(0)], SEED)
		expect(verdict).toMatchObject({ status: 'decided', winner: 1 })
		expect(isRateable(verdict)).toBe(true)
	})

	it("rolls a random unit off the match's own seed, and puts back the seed it found", async () => {
		const tiles = Array.from({ length: 6 }, (_, i) => `${i + 1},5`).join('|')
		const hash = mapHasher(board(`<start>\nrandom unit: 1,"Strike Commando" @ ${tiles}\n</start>`))
		const landed = async (seed: number) => {
			const { units } = await buildAsyncPreview(hash, seed, [], 0)
			return units.findIndex((u, i) => u && i >= 5 * COLS)
		}
		setMatchSeed(99)
		const found = await Promise.all([1, 2, 3, 4, 5, 6, 7, 8].map(landed))
		expect(found.every((tile) => tile >= 5 * COLS)).toBe(true)
		expect(new Set(found).size).toBeGreaterThan(1)
		expect(await landed(1)).toBe(found[0])
		judgeMatch(hash, [end(0)], 3)
		expect(currentMatchSeed()).toBe(99)
	})
})
