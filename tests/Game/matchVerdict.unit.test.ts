// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { get } from 'svelte/store'
import { readFileSync, readdirSync } from 'node:fs'
import { deriveFromData, deriveFromHash, mapHasher } from '#lib/Map/Editor/mapExporter.ts'
import { gameState, initGameStateFromMap } from '#lib/Engine/gameState.ts'
import { applySimulated, runGreedyTurn, withSimulated } from '#lib/Engine/cpuAi/sim.ts'
import { resolveTeamDefeat } from '#lib/Engine/defeat.ts'
import { setMatchSeed } from '#lib/Engine/matchSeed.ts'
import { checkTurn, isRateable, judgeMatch, type LoggedAction } from '#lib/Game/matchVerdict.ts'
import { terrainData } from '#lib/GameData/terrain.ts'
import { unitData } from '#lib/GameData/unit.ts'
import { buildingData } from '#lib/GameData/building.ts'

const U = (name: string) => unitData.findIndex((u) => u.name === name)
const B = (name: string) => buildingData.findIndex((b) => b.name === name)
const PLAINS = terrainData.findIndex((t) => t.name === 'Plains')

const COLS = 8
type Placed = { units: [tile: number, type: number, team: number][]; script?: string }

const board = ({ units, script }: Placed): MapObject => {
	const layer = <T>(fill: () => T) => Array.from({ length: COLS * COLS }, fill)
	const map = {
		cols: COLS,
		rows: COLS,
		script,
		layers: {
			ground: layer(() => ({ type: PLAINS, state: 0 })),
			sky: layer(() => null),
			units: layer(() => null as UnitObject | null),
			buildings: layer(() => null as BuildingObject | null),
		},
	} as unknown as MapObject
	for (const [tile, type, team] of units) map.layers.units[tile] = { type, state: 0, team }
	// Each side holds a refinery so the exporter keeps both teams on the map.
	map.layers.buildings[COLS * COLS - 1] = { type: B('Oil Refinery'), state: 0, team: 1 }
	return map
}

const TROOPER = U('Strike Commando')
const duel = (gap: number) =>
	mapHasher(
		board({
			units: [
				[0, TROOPER, 0],
				[gap, TROOPER, 1],
			],
		})
	)

const act = (team: number | null, action: LoggedAction['action']): LoggedAction => ({
	team,
	action,
})
const end = (team: number) => act(team, { kind: 'end-turn' })

/** Two CPUs play the board out; the log they'd have relayed, and who won it. */
const selfPlay = (hash: string, rounds: number) => {
	const map = deriveFromHash(hash)
	const log: LoggedAction[] = []
	const state = withSimulated({ map, state: get(gameState), smoke: new Map() }, () => {
		initGameStateFromMap(map)
		const cleared = new Set<number>()
		const settle = () => {
			for (const p of get(gameState).players) {
				if (!p.hasLost || cleared.has(p.team)) continue
				cleared.add(p.team)
				resolveTeamDefeat(map, p.team)
			}
		}
		const turns = rounds * get(gameState).players.length
		for (let i = 0; i < turns && get(gameState).phase === 'playing'; i++) {
			const team = get(gameState).currentTeam
			for (const action of runGreedyTurn(map, team)) log.push({ team, action, cpu: true })
			settle()
			if (get(gameState).phase !== 'playing') break
			applySimulated(map, { kind: 'end-turn' })
			log.push(end(team))
			settle()
		}
		return get(gameState)
	})
	return { log, state }
}

describe('a real match', () => {
	const levels = readdirSync('src/lib/Campaign/levels').filter((f) => f.endsWith('.json'))

	it.each(levels)(
		'%s: same winner as the board, and no legal move is refused',
		(file) => {
			setMatchSeed(7)
			const data = JSON.parse(readFileSync(`src/lib/Campaign/levels/${file}`, 'utf-8'))
			delete data.script
			const hash = mapHasher(deriveFromData(data))
			const { log, state } = selfPlay(hash, 6)
			expect(log.length).toBeGreaterThan(5)

			// Whoever is ahead when we stop, the other side quits: a log always ends.
			const loser = state.currentTeam
			if (state.phase === 'playing') {
				for (const p of state.players.filter((p) => !p.hasLost && p.team !== loser).slice(1))
					log.push(act(p.team, { kind: 'surrender', team: p.team }))
				log.push(act(loser, { kind: 'surrender', team: loser }))
			}
			const verdict = judgeMatch(hash, log)
			expect(verdict).toMatchObject({ status: 'decided', offenders: new Set() })
			if (state.phase === 'gameOver')
				expect(verdict).toMatchObject({ winner: state.winner ?? null })
			expect(isRateable(verdict)).toBe(true)

			// The same match a turn at a time, the way the server meets it.
			const step = Math.max(1, Math.floor(log.length / 12))
			for (let at = 0; at < log.length; at += step) {
				if (log[at].action.kind === 'surrender') break
				expect(checkTurn(hash, log.slice(0, at), [log[at]]).status).toBe('legal')
			}
		},
		20_000
	)

	it('leaves the live match untouched', () => {
		const before = get(gameState)
		judgeMatch(duel(1), [act(0, { kind: 'surrender', team: 0 })])
		expect(get(gameState)).toBe(before)
	})
})

describe('who won', () => {
	it('is the side still standing after a kill', () => {
		const hit = act(0, { kind: 'attack', from: 0, to: 1 })
		const back = act(1, { kind: 'attack', from: 1, to: 0 })
		const log: LoggedAction[] = []
		for (let i = 0; i < 30; i++) log.push(hit, end(0), back, end(1))
		expect(judgeMatch(duel(1), log)).toMatchObject({ status: 'decided', winner: 0 })
	})

	it('is the other side when one gives up, on either turn', () => {
		for (const team of [0, 1]) {
			const verdict = judgeMatch(duel(5), [act(team, { kind: 'surrender', team })])
			expect(verdict).toMatchObject({ status: 'decided', winner: 1 - team, offenders: new Set() })
		}
	})

	it('is nobody yet while both sides stand', () => {
		expect(judgeMatch(duel(5), [end(0), end(1)])).toEqual({ status: 'undecided' })
		expect(judgeMatch(duel(5), [])).toEqual({ status: 'undecided' })
	})

	it("can't be told on a scripted map whose seed isn't known", () => {
		const hash = mapHasher(board({ units: [[0, TROOPER, 0]], script: '<start></start>' }))
		expect(judgeMatch(hash, [])).toEqual({ status: 'unverifiable' })
	})
})

describe('moves the rules do not allow', () => {
	const cheats: [string, LoggedAction[]][] = [
		['shooting across the map', [act(0, { kind: 'attack', from: 0, to: 6 })]],
		['walking further than the unit can', [act(0, { kind: 'move', from: 0, to: 63 })]],
		['landing on an enemy', [act(0, { kind: 'move', from: 0, to: 6 })]],
		["moving the opponent's unit", [act(0, { kind: 'move', from: 6, to: 7 })]],
		['stepping off the board', [act(0, { kind: 'move', from: 0, to: 9_000_000 })]],
		['capturing on demand', [act(0, { kind: 'capture', tile: 0 })]],
		[
			'walking twice',
			[act(0, { kind: 'move', from: 0, to: 1 }), act(0, { kind: 'move', from: 1, to: 2 })],
		],
	]

	it.each(cheats)('%s wins no rating', (_name, log) => {
		const verdict = judgeMatch(duel(6), [...log, act(1, { kind: 'surrender', team: 1 })])
		expect(verdict).toMatchObject({ status: 'decided', winner: 0, offenders: new Set([0]) })
		expect(isRateable(verdict)).toBe(false)
	})

	it('attacking twice in a turn', () => {
		const hit = act(0, { kind: 'attack', from: 0, to: 1 })
		const verdict = judgeMatch(duel(1), [hit, hit, act(1, { kind: 'surrender', team: 1 })])
		expect(verdict).toMatchObject({ offenders: new Set([0]) })
	})

	it('building after walking, unless the CPU did it', () => {
		const maker = U('Warmachine')
		const hash = mapHasher(
			board({
				units: [
					[0, maker, 0],
					[30, TROOPER, 1],
				],
			})
		)
		const log = (cpu: boolean) => [
			{ ...act(0, { kind: 'move', from: 0, to: 1 }), cpu },
			{ ...act(0, { kind: 'build-adjacent', builder: 1, unitType: TROOPER }), cpu },
			act(1, { kind: 'surrender', team: 1 }),
		]
		expect(judgeMatch(hash, log(false))).toMatchObject({ offenders: new Set([0]) })
		expect(judgeMatch(hash, log(true))).toMatchObject({ offenders: new Set() })
	})

	it("acting on the opponent's turn", () => {
		const verdict = judgeMatch(duel(6), [
			act(1, { kind: 'move', from: 6, to: 7 }),
			act(0, { kind: 'surrender', team: 0 }),
		])
		expect(verdict).toMatchObject({ winner: 1, offenders: new Set([1]) })
		expect(isRateable(verdict)).toBe(false)
	})

	it("ending the opponent's turn for them", () => {
		const verdict = judgeMatch(duel(6), [end(1), act(0, { kind: 'surrender', team: 0 })])
		expect(verdict).toMatchObject({ winner: 1, offenders: new Set([1]) })
	})

	it('still count as a loss for the side that made them', () => {
		const verdict = judgeMatch(duel(6), [
			act(0, { kind: 'attack', from: 0, to: 6 }),
			act(0, { kind: 'surrender', team: 0 }),
		])
		expect(verdict).toMatchObject({ winner: 1, offenders: new Set([0]) })
		expect(isRateable(verdict)).toBe(true)
	})
})

describe('a turn before it is recorded', () => {
	const step = act(0, { kind: 'move', from: 0, to: 1 })

	it('names who plays next', () => {
		expect(checkTurn(duel(5), [], [step, end(0)])).toEqual({ status: 'legal', nextTeam: 1 })
		expect(checkTurn(duel(5), [step, end(0)], [end(1)])).toEqual({ status: 'legal', nextTeam: 0 })
	})

	it('is refused at the first action the rules forbid', () => {
		const teleport = act(0, { kind: 'move', from: 1, to: 60 })
		expect(checkTurn(duel(5), [], [step, teleport, end(0)])).toEqual({
			status: 'illegal',
			index: 1,
		})
		const offBoard = act(0, { kind: 'move', from: 0, to: 5000 })
		expect(checkTurn(duel(5), [], [offBoard])).toEqual({ status: 'illegal', index: 0 })
	})

	it('remembers what already moved in an earlier request', () => {
		const again = act(0, { kind: 'move', from: 1, to: 2 })
		expect(checkTurn(duel(5), [step], [again]).status).toBe('illegal')
	})

	it('says when the match is over', () => {
		const quit = act(1, { kind: 'surrender', team: 1 })
		expect(checkTurn(duel(5), [quit], [step])).toEqual({ status: 'legal', nextTeam: null })
	})

	it('has no opinion on a log that disagrees about whose turn it is', () => {
		expect(checkTurn(duel(5), [], [end(1)])).toEqual({ status: 'unknown' })
	})
})
