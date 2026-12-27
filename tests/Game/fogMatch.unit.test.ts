// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { get } from 'svelte/store'
import { readFileSync, readdirSync } from 'node:fs'
import { deriveFromData, mapHasher } from '#lib/Map/Editor/mapExporter.ts'
import { gameState } from '#lib/Engine/gameState.ts'
import { fogOfWarEnabled } from '#lib/Engine/fogState.ts'
import { concealedEnemyTiles } from '#lib/Engine/visibility.ts'
import { hasFog, runFog, type FogRoom, type FogTurn } from '#lib/Game/fogMatch.ts'
import { patched, type FogEvent, type FogView } from '#lib/Game/fogView.ts'
import { createReplay, judgeMatch, onOpenBoard, type LoggedAction } from '#lib/Game/matchVerdict.ts'
import { terrainData } from '#lib/GameData/terrain.ts'
import { unitData } from '#lib/GameData/unit.ts'
import { buildingData } from '#lib/GameData/building.ts'

const U = (name: string) => unitData.findIndex((u) => u.name === name)
const PLAINS = terrainData.findIndex((t) => t.name === 'Plains')
const REFINERY = buildingData.findIndex((b) => b.name === 'Oil Refinery')
const TROOPER = U('Strike Commando')
const COLS = 12

type Placed = [tile: number, team: number, type?: number]
const room = (units: Placed[], log: LoggedAction[] = [], extra: object = {}): FogRoom => {
	const layer = <T>(fill: () => T) => Array.from({ length: COLS * COLS }, fill)
	const map = {
		cols: COLS,
		rows: COLS,
		...extra,
		layers: {
			ground: layer(() => ({ type: PLAINS, state: 0 })),
			sky: layer(() => null),
			units: layer(() => null as UnitObject | null),
			buildings: layer(() => null as BuildingObject | null),
		},
	} as unknown as MapObject
	for (const [tile, team, type = TROOPER] of units) {
		map.layers.units[tile] = { type, state: 0, team }
	}
	map.layers.buildings[COLS * COLS - 1] = { type: REFINERY, state: 0, team: 1 }
	map.layers.buildings[COLS * (COLS - 1)] = { type: REFINERY, state: 0, team: 0 }
	return { mapHash: mapHasher(map), seed: 7, log }
}

const act = (team: number, action: LoggedAction['action']): LoggedAction => ({ team, action })
const end = (team: number) => act(team, { kind: 'end-turn' })
const played = (run: ReturnType<typeof runFog>) => {
	if (run.status !== 'played') throw new Error(run.status)
	return run
}
const followFog = (of: FogRoom, teams: readonly number[], since: number | null) =>
	played(runFog(of, { since: new Map(teams.map((team) => [team, since])) })).told
const only = (of: FogRoom, team: number, since: number | null) =>
	followFog(of, [team], since).get(team)!
const viewOf = (of: FogRoom, team: number) => only(of, team, null)[0].view!
const unitTiles = (view: FogView) => view.board.units.flatMap((unit, tile) => (unit ? [tile] : []))

/** The full board after `log`, and what `team` can't see on it. */
const truth = (of: FogRoom, team: number) =>
	onOpenBoard(of.mapHash, of.seed, (map) => {
		const was = get(fogOfWarEnabled)
		fogOfWarEnabled.set(true)
		try {
			const play = createReplay(map)
			for (const entry of of.log) play(entry)
			return {
				tiles: map.layers.units.flatMap((unit, tile) => (unit ? [tile] : [])),
				hidden: concealedEnemyTiles(map, team),
			}
		} finally {
			fogOfWarEnabled.set(was)
		}
	})!

const teamsLeft = (of: FogRoom) =>
	viewOf(of, 0)
		.match.players.filter((p) => !p.hasLost)
		.map((p) => p.team)

const resolveFogMove = (of: FogRoom, { team, action }: LoggedAction) => {
	const run = runFog(of, { act: { team: team!, action } })
	if (run.status !== 'played') return run
	const [turn] = run.turns
	return { status: 'legal' as const, action: turn.actions[0], nextTeam: turn.nextTeam }
}

/** Every side played by the server, `turns` turns long. */
const selfPlay = (mapHash: string, turns: number): FogRoom => {
	const log: LoggedAction[] = []
	const match = { mapHash, seed: 7, log }
	let team: number | null = viewOf(match, 0).match.currentTeam
	for (let i = 0; i < turns && team !== null; i++) {
		// One side at a time, so each turn is read back from the log like a real one.
		const [turn]: FogTurn[] = played(runFog(match, { cpuTeams: [team] })).turns
		log.push(...turn.actions.map((action) => ({ team: turn.team, action, cpu: true })))
		team = turn.nextTeam
	}
	return match
}

const level = (file: string) => {
	const data = JSON.parse(readFileSync(`src/lib/Campaign/levels/${file}`, 'utf-8'))
	delete data.script
	return mapHasher({ ...deriveFromData(data), fog: true })
}

describe('a whole match the server plays', () => {
	const levels = readdirSync('src/lib/Campaign/levels').filter((f) => f.endsWith('.json'))

	it.each(levels)(
		'%s: legal, and nobody is told where a hidden unit is',
		(file) => {
			const match = selfPlay(level(file), 4)
			expect(match.log.length).toBeGreaterThan(6)
			expect(
				judgeMatch(
					match.mapHash,
					[...match.log, ...teamsLeft(match).map((team) => act(team, { kind: 'surrender', team }))],
					match.seed
				)
			).toMatchObject({ status: 'decided', offenders: new Set() })

			const teams = viewOf(match, 0).match.players.map((p) => p.team)
			const start = { ...match, log: [] }
			const told = followFog(match, teams, -1)
			for (const team of teams) {
				let view = viewOf(start, team)
				let hid = 0
				for (const event of told.get(team)!) {
					view = patched(view, event.patch!)
					// Every so often, against the real board: a replay each is slow.
					if (event.id % 15 !== 0 && event.id !== match.log.length - 1) continue
					const sofar = { ...match, log: match.log.slice(0, event.id + 1) }
					const { tiles, hidden } = truth(sofar, team)
					expect(unitTiles(view)).toEqual(tiles.filter((tile) => !hidden.has(tile)))
					expect(view.match.acted.filter((tile) => hidden.has(tile))).toEqual([])
					expect(view).toEqual(viewOf(sofar, team))
					hid += hidden.size
				}
				expect(hid).toBeGreaterThan(0)
			}
		},
		60_000
	)
})

describe('the view', () => {
	it('leaves out what the side cannot see', () => {
		const of = room([
			[0, 0],
			[1, 1],
			[100, 1],
		])
		expect(unitTiles(viewOf(of, 0))).toEqual([0, 1])
		expect(unitTiles(viewOf(of, 1))).toEqual([0, 1, 100])
		expect(
			unitTiles(
				viewOf(
					room([
						[0, 0],
						[100, 1],
					]),
					1
				)
			)
		).toEqual([100])
	})

	it('shows everything on a board without fog', () => {
		const of = room(
			[
				[0, 0],
				[100, 1],
			],
			[],
			{ fog: false }
		)
		expect(hasFog(of.mapHash)).toBe(false)
		expect(unitTiles(viewOf(of, 0))).toEqual([0, 100])
	})

	it('keeps what a computer side remembers to itself', () => {
		const of = selfPlay(
			room([
				[0, 0],
				[2, 1],
				[100, 1],
			]).mapHash,
			4
		)
		const known = ['controls', 'hasFielded', 'hasLost', 'money', 'name', 'team']
		for (const player of viewOf(of, 0).match.players)
			expect(known).toEqual(expect.arrayContaining(Object.keys(player)))
		expect(JSON.stringify(viewOf(of, 0))).not.toMatch(/suspicion|belief|memory/i)
	})

	it('knows a script that brings the fog down later', () => {
		const board = (script: string) => room([[0, 0]], [], { fog: false, script }).mapHash
		expect(hasFog(board('<turn 0,1>\nfog: on\n</turn>'))).toBe(true)
		expect(hasFog(board('<turn 0,1>\nfog: off\n</turn>'))).toBe(false)
	})

	it('follows a script that lifts the fog, and passes on what it says', () => {
		const script = '<turn 0,1>\ntalk Ann: "Light"\nfog: off\n</turn>'
		const of = room(
			[
				[0, 0],
				[100, 1],
			],
			[end(0), end(1)],
			{ script }
		)
		const events = only(of, 0, -1)
		expect(events[0]).toMatchObject({
			show: [[{ kind: 'talk' }]],
			patch: { match: { fog: false } },
		})
		expect(events[0].patch!.units).toEqual([[100, expect.objectContaining({ team: 1 })]])
		expect(events[1].show).toBeUndefined()
	})
})

describe('watching the other side', () => {
	// Team 0 at 0 sees two tiles around; team 1 walks along the top row.
	const walk = (path: number[]) =>
		act(1, { kind: 'move', from: path[0], to: path[path.length - 1], path })
	const units: Placed[] = [
		[0, 0],
		[4, 1],
		[100, 1],
	]

	it('shows only the part of a walk that comes into view', () => {
		const of = room(units, [end(0), walk([4, 3, 2])])
		const [, event] = only(of, 0, -1)
		expect(event.play).toMatchObject({ kind: 'walk', stretches: [[2]] })
		expect(event.patch!.units).toEqual([[2, expect.objectContaining({ team: 1 })]])
		expect(event.mine).toBeUndefined()
	})

	it('says nothing of a walk in the dark', () => {
		const of = room(units, [end(0), walk([100, 101, 102])])
		const [, event] = only(of, 0, -1)
		expect(event.play).toBeUndefined()
		expect(event.patch!.units).toBeUndefined()
		expect(JSON.stringify(event)).not.toMatch(/10[0-2]/)
	})

	it('shows the shot when both are in view, and only the loss when the shooter is not', () => {
		const shot = (from: number) => act(1, { kind: 'attack', from, to: 0 })
		const near = room(
			[
				[0, 0],
				[1, 1],
				[100, 1],
			],
			[end(0), shot(1)]
		)
		expect(only(near, 0, -1)[1].play).toEqual({ kind: 'attack', from: 1, to: 0 })

		const gun = unitData.findIndex((u) => u.range[0] > 1 && u.range[1] > 2 && u.power >= 40)
		const at = unitData[gun].range[1]
		const shots = [end(0), shot(at), end(1)]
		const far = room(
			[
				[0, 0],
				[at, 1, gun],
				[1, 1],
				[COLS, 1],
				[100, 1],
			],
			[...shots, ...shots, ...shots]
		)
		const events = only(far, 0, -1)
		expect(events.some((e) => e.play?.kind === 'attack')).toBe(false)
		expect(events.flatMap((e) => (e.play ? [e.play] : []))).toContainEqual({
			kind: 'blasts',
			tiles: [0],
		})
	})

	it('sends only what came after, and a full view from nothing', () => {
		const of = room(units, [end(0), walk([4, 3, 2]), end(1)])
		expect(only(of, 0, 0).map((e: FogEvent) => [e.id, e.after])).toEqual([
			[1, 0],
			[2, 1],
		])
		expect(only(of, 0, 2)).toEqual([])
		expect(only(of, 0, null)).toEqual([
			expect.objectContaining({ id: 2, after: 2, view: expect.anything() }),
		])
	})
})

describe('a move into the dark', () => {
	const units: Placed[] = [
		[0, 0],
		[3, 1],
		[100, 1],
	]
	const move = (path: number[], extra = {}) =>
		act(0, { kind: 'move', from: path[0], to: path[path.length - 1], path, ...extra })

	it('stops before the unit its player could not see', () => {
		expect(resolveFogMove(room(units), move([0, 1, 2, 3]))).toEqual({
			status: 'legal',
			nextTeam: 0,
			action: { kind: 'move', from: 0, to: 2, path: [0, 1, 2], blocked: 3 },
		})
	})

	it('ignores a bump the browser made up', () => {
		const { action } = resolveFogMove(room(units), move([0, 1], { blocked: 13 })) as {
			action: LoggedAction['action']
		}
		expect(action).toEqual({ kind: 'move', from: 0, to: 1, path: [0, 1] })
	})

	it('ends the turn of the unit that ran into it', () => {
		const bumped = resolveFogMove(room(units), move([0, 1, 2, 3])) as {
			action: LoggedAction['action']
		}
		const of = room(units, [act(0, bumped.action)])
		expect(resolveFogMove(of, act(0, { kind: 'attack', from: 2, to: 3 })).status).toBe('illegal')
		expect(resolveFogMove(of, move([2, 1])).status).toBe('illegal')
	})

	it('refuses a walk longer than the unit can take', () => {
		const far = room([
			[0, 0],
			[100, 1],
		])
		expect(resolveFogMove(far, move([0, 1, 2, 3])).status).toBe('legal')
		expect(resolveFogMove(far, move([0, 1, 2, 3, 4])).status).toBe('illegal')
	})

	it('does not let a detour feel out more of the dark', () => {
		const detour = resolveFogMove(
			room([
				[0, 0],
				[24, 1],
				[100, 1],
			]),
			move([0, 12, 24, 25, 13, 1])
		)
		// The made-up road is dropped for the straight one, which meets nobody.
		expect(detour).toMatchObject({ action: { kind: 'move', to: 1, path: [0, 1] } })
	})

	it('refuses an attack on something its player cannot see', () => {
		const artillery = unitData.findIndex((u) => u.range[0] > 1 && u.range[1] > u.sight)
		expect(artillery).toBeGreaterThan(-1)
		const [min, max] = unitData[artillery].range
		const target = Math.max(min, unitData[artillery].sight + 1)
		expect(target).toBeLessThanOrEqual(max)
		const shot = act(0, { kind: 'attack', from: 0, to: target })
		const dark = room([
			[0, 0, artillery],
			[target, 1],
			[100, 1],
		])
		expect(resolveFogMove(dark, shot).status).toBe('illegal')
		const lit = {
			...dark,
			mapHash: room([
				[0, 0, artillery],
				[target, 1],
				[100, 1],
				[target + COLS, 0],
			]).mapHash,
		}
		expect(resolveFogMove(lit, shot).status).toBe('legal')
	})

	it('refuses a move out of turn', () => {
		expect(resolveFogMove(room(units), act(1, { kind: 'end-turn' })).status).toBe('waiting')
	})
})

it('leaves the fog of the board on screen alone', () => {
	fogOfWarEnabled.set(false)
	followFog(
		room([
			[0, 0],
			[100, 1],
		]),
		[0],
		null
	)
	expect(get(fogOfWarEnabled)).toBe(false)
	fogOfWarEnabled.set(true)
})

it('plays each computer side in turn, and stops at a person', () => {
	const of = room([
		[0, 0],
		[100, 1],
	])
	expect(played(runFog(of, { cpuTeams: [1] })).turns).toEqual([])
	const act = { team: 0, action: { kind: 'end-turn' } as const }
	const { turns, told } = played(runFog(of, { act, cpuTeams: [1], since: new Map([[0, -1]]) }))
	expect(turns.map((t) => [t.team, t.nextTeam])).toEqual([
		[0, 1],
		[1, 0],
	])
	expect(told.get(0)).toHaveLength(1 + turns[1].actions.length)
})

it('lets a side quit at any time, once', () => {
	const of = room([
		[0, 0],
		[100, 1],
		[70, 2],
	])
	const quit = (log: LoggedAction[]) =>
		runFog({ ...of, log }, { act: act(1, { kind: 'surrender', team: 0 }) as never })
	const { turns } = played(quit([]))
	expect(turns).toEqual([{ team: 1, actions: [{ kind: 'surrender', team: 1 }], nextTeam: 0 }])
	expect(quit([act(1, turns[0].actions[0])]).status).toBe('waiting')
})

it('lets a side that is out watch the rest of the match, and nobody else', () => {
	const of = room([
		[0, 0],
		[100, 1],
		[70, 2],
	])
	const quit = act(1, { kind: 'surrender', team: 1 })
	const walk = act(0, { kind: 'move', from: 0, to: 1, path: [0, 1] })
	expect(unitTiles(viewOf(of, 1))).toEqual([100])
	const after = { ...of, log: [quit] }
	expect(unitTiles(viewOf(after, 1))).toEqual([0, 70])
	expect(unitTiles(viewOf(after, 0))).toEqual([0])
	const [, seen] = only({ ...of, log: [quit, walk] }, 1, -1)
	expect(seen.play).toMatchObject({ kind: 'walk', stretches: [[0, 1]] })
})

it("keeps what an enemy carries to itself, and shows your own unit's", () => {
	const HAULER = U('Transporter')
	const of = room([
		[0, 0, HAULER],
		[2, 1, HAULER],
	])
	const mapHash = onOpenBoard(of.mapHash, 1, (map) => {
		for (const unit of map.layers.units) {
			if (unit) unit.rescuedUnit = { type: TROOPER, state: 0, team: unit.team } as UnitObject
		}
		return mapHasher(map)
	})!
	const { units } = viewOf({ ...of, mapHash }, 0).board
	expect(units[0]!.rescuedUnit).toMatchObject({ type: TROOPER })
	expect(units[2]).toMatchObject({ type: HAULER, team: 1 })
	expect(units[2]).not.toHaveProperty('rescuedUnit')
})
