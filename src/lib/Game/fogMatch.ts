import { get } from 'svelte/store'
import { parseMapScript, showable } from '#lib/Campaign/boardScript.ts'
import { upcomingSpawns } from '#lib/Campaign/spawnTelegraph.ts'
import type { CutsceneEvent } from '#lib/Campaign/cutsceneTypes.ts'
import { walkBlind } from '#lib/Engine/blindMove.ts'
import { runGreedyTurn } from '#lib/Engine/cpuAi/sim.ts'
import { recordStealthPassthrough } from '#lib/Engine/cpuAi/stealthMemory.ts'
import { closeCpuTurn, openCpuTurn } from '#lib/Engine/cpuAi/turnMemory.ts'
import { fogOfWarEnabled } from '#lib/Engine/fogState.ts'
import { gameState } from '#lib/Engine/gameState.ts'
import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
import { smokeTiles } from '#lib/Engine/smokeState.ts'
import {
	computeTeamAirVisibility,
	computeTeamVisibility,
	concealedEnemyTiles,
	isUnitStealthed,
	unitSeenByViewer,
	type ViewerFog,
} from '#lib/Engine/visibility.ts'
import { deriveFromHash, mapHasher } from '#lib/Map/Editor/mapExporter.ts'
import { createReplay, onOpenBoard, type LoggedAction } from './matchVerdict'
import { patchBetween, type FogEvent, type FogPlay, type FogView } from './fogView'

/**
 * fogMatch: a fog match as the server runs it. The whole board exists only here; each
 * side is told what it can see. Synchronous for the same reason as matchVerdict.
 */

export type FogRoom = { mapHash: string; seed: number; log: readonly LoggedAction[] }

export const hasFog = (mapHash: string): boolean => {
	const map = deriveFromHash(mapHash)
	if (map.fog ?? true) return true
	const script = parseMapScript(map.script)
	if (!script) return false
	const blocks = [script.start, ...script.conditions.map((c) => c.events)]
	for (const round of Object.values(script.turns)) blocks.push(...Object.values(round ?? {}))
	return blocks.some((events) => events?.some((e) => e.kind === 'fog' && e.on))
}

/** The board with nobody on it: a player's own view brings the units. */
export const groundOnly = (mapHash: string): string => {
	const map = deriveFromHash(mapHash)
	const units = map.layers.units.map(() => null)
	return mapHasher({ ...map, script: undefined, layers: { ...map.layers, units } } as MapObject)
}

type Play = {
	map: MapObject
	/** Plays one logged action, keeping the computer sides' memory of the match. */
	play: (entry: LoggedAction) => boolean
	/** The script blocks run since last asked. */
	takeShown: () => (readonly CutsceneEvent[])[]
}

const onFogBoard = <T>({ mapHash, seed }: FogRoom, fn: (match: Play) => T): T => {
	const wasFog = get(fogOfWarEnabled)
	try {
		return onOpenBoard(mapHash, seed, (map) => {
			fogOfWarEnabled.set(map.fog ?? true)
			let shown: (readonly CutsceneEvent[])[] = []
			const replay = createReplay(map, {
				show: (events) => shown.push(events),
				fog: (on) => fogOfWarEnabled.set(on),
			})
			let thinking = ''
			const play = (entry: LoggedAction): boolean => {
				const { currentTeam, turnNumber } = get(gameState)
				const { action } = entry
				if (entry.cpu && entry.team === currentTeam) {
					const turn = `${turnNumber}:${currentTeam}`
					if (turn !== thinking) openCpuTurn(map, currentTeam)
					thinking = turn
					if (action.kind === 'end-turn') closeCpuTurn(map, currentTeam)
				}
				const mover = action.kind === 'move' ? map.layers.units[action.from] : null
				if (mover && action.kind === 'move') {
					recordStealthPassthrough(map, action.path ?? [], mover)
				}
				return replay(entry)
			}
			const takeShown = () => {
				const taken = shown
				shown = []
				return taken
			}
			return fn({ map, play, takeShown })
		})!
	} finally {
		fogOfWarEnabled.set(wasFog)
	}
}

const isOver = () => get(gameState).phase === 'gameOver'

const ALWAYS_SENT = ['type', 'state', 'team', 'health', 'hidden', 'wallet', 'attacked'] as const

const copyUnit = (unit: UnitObject, own: boolean): UnitObject => {
	const copy: Record<string, unknown> = {}
	for (const key of ALWAYS_SENT) if (unit[key] !== undefined) copy[key] = unit[key]
	// What an enemy carries is as hidden as a unit in the dark.
	if (own && unit.rescuedUnit) copy.rescuedUnit = copyUnit(unit.rescuedUnit, true)
	return copy as unknown as UnitObject
}

const eyesOf = (map: MapObject, team: number): ViewerFog | null =>
	get(fogOfWarEnabled)
		? {
				team,
				visible: computeTeamVisibility(map, team),
				airVisible: computeTeamAirVisibility(map, team),
			}
		: null

// Empty cells can be holes. One that turned into a null would give away where a unit went.
const cells = <T extends object>(
	map: MapObject,
	layer: (T | null)[],
	copy: (cell: T, tile: number) => T | null
): (T | null)[] =>
	Array.from({ length: map.cols * map.rows }, (_, tile) => {
		const cell = layer[tile]
		return cell ? copy(cell, tile) : null
	})

const viewFor = (
	map: MapObject,
	team: number,
	script: ReturnType<typeof parseMapScript>
): FogView => {
	const state = get(gameState)
	const hidden = concealedEnemyTiles(map, team)
	const { units, buildings, ground, sky } = map.layers
	return {
		board: {
			units: cells(map, units, (unit, tile) =>
				hidden.has(tile) ? null : copyUnit(unit, unit.team === team)
			),
			buildings: cells(map, buildings, (b) => ({ ...b })),
			ground: ground.map(({ type, state }) => ({ type, state })),
			sky: cells(map, sky, ({ type, state }) => ({ type, state })),
		},
		match: {
			players: state.players.map(({ team, name, money, hasLost, hasFielded, controls }) => ({
				team,
				name,
				money,
				hasLost,
				hasFielded,
				controls,
			})),
			currentTeam: state.currentTeam,
			turnNumber: state.turnNumber,
			acted: [...state.actedTiles].filter((tile) => !hidden.has(tile)),
			phase: state.phase,
			winner: state.winner ?? null,
			fog: get(fogOfWarEnabled),
			smoke: [...get(smokeTiles)],
			spawns: script
				? upcomingSpawns(
						script,
						state.players,
						state.currentTeam,
						state.turnNumber,
						map.cols
					).filter((spawn) => spawn.team === team)
				: [],
		},
	}
}

/** Every unit on the board, those being carried included. */
const everyone = (map: MapObject): Set<UnitObject> => {
	const all = new Set<UnitObject>()
	for (let unit of map.layers.units) for (; unit; unit = unit.rescuedUnit ?? null) all.add(unit)
	return all
}

/** Reads what `team` can see of `action` before it lands; call the result once it has. */
const watching = (map: MapObject, team: number, { action, team: actor }: LoggedAction) => {
	const eyes = eyesOf(map, team)
	const sees = (tile: number, unit: UnitObject | null | undefined): boolean =>
		!!unit &&
		(unit.team === team ||
			(unitSeenByViewer(eyes, tile, unit) && !isUnitStealthed(map, tile, unit)))
	const seen = map.layers.units.flatMap((unit, tile) =>
		unit && sees(tile, unit) ? [{ unit, tile }] : []
	)

	const watched = (): FogPlay | undefined => {
		if (actor === team) return undefined
		if (action.kind === 'attack') {
			const { from, to } = action
			const both = sees(from, map.layers.units[from]) && sees(to, map.layers.units[to])
			return both ? { kind: 'attack', from, to } : undefined
		}
		const bumped = action.kind === 'wait' && action.blocked !== undefined
		if (action.kind !== 'move' && !bumped) return undefined
		const from = action.kind === 'move' ? action.from : action.tile
		const unit = map.layers.units[from]
		if (!unit) return undefined
		const path = action.kind === 'move' ? (action.path ?? [from, action.to]) : [from]
		const stretches: number[][] = []
		let open = false
		for (const tile of path) {
			const visible = sees(tile, unit)
			if (visible && open) stretches[stretches.length - 1].push(tile)
			else if (visible) stretches.push([tile])
			open = visible
		}
		if (stretches.length === 0) return undefined
		const blocked = open && 'blocked' in action ? action.blocked : undefined
		return {
			kind: 'walk',
			unit: copyUnit(unit, false),
			stretches,
			...(blocked === undefined ? {} : { blocked }),
		}
	}
	const play = watched()

	return (): FogPlay | undefined => {
		if (play) return play
		if (actor === team && action.kind === 'attack') return undefined
		const alive = everyone(map)
		const tiles = seen.flatMap(({ unit, tile }) => (alive.has(unit) ? [] : [tile]))
		return tiles.length ? { kind: 'blasts', tiles } : undefined
	}
}

/**
 * What each of `teams` learns from the log after event `since`. From nothing (`since`
 * null), that is the board as it stands, not how it got there.
 */
export const followFog = (
	room: FogRoom,
	teams: readonly number[],
	since: number | null
): Map<number, FogEvent[]> =>
	onFogBoard(room, ({ map, play, takeShown }) => {
		const script = parseMapScript(map.script)
		const told = new Map<number, FogEvent[]>(teams.map((team) => [team, []]))
		const last = room.log.length - 1
		const shownTo = (team: number, blocks: (readonly CutsceneEvent[])[]) => {
			const show = blocks.map((b) => showable(b, team)).filter((b) => b.length > 0)
			return show.length ? { show } : {}
		}

		let blocks = takeShown()
		let views =
			since === -1 ? new Map(teams.map((team) => [team, viewFor(map, team, script)])) : null
		for (const [id, entry] of room.log.entries()) {
			if (isOver()) break
			const reads = views ? teams.map((team) => watching(map, team, entry)) : []
			play(entry)
			blocks = takeShown()
			if (views) {
				for (const [i, team] of teams.entries()) {
					const view = viewFor(map, team, script)
					const watched = reads[i]()
					told.get(team)!.push({
						id,
						after: id - 1,
						...(entry.team === team ? { mine: true } : {}),
						patch: patchBetween(views.get(team)!, view),
						...(watched ? { play: watched } : {}),
						...shownTo(team, blocks),
					})
					views.set(team, view)
				}
			} else if (id === since) {
				views = new Map(teams.map((team) => [team, viewFor(map, team, script)]))
			}
		}
		if (since === null) {
			for (const team of teams) {
				const view = viewFor(map, team, script)
				told.get(team)!.push({ id: last, after: last, view, ...shownTo(team, blocks) })
			}
		}
		return told
	})

export type FogTurn =
	{ status: 'legal'; action: SerializedAction; nextTeam: number | null } | { status: 'illegal' }

/**
 * What `entry` comes to on the real board: a walk stops at an enemy its player couldn't
 * see. Refused when the rules, or what they could see, don't allow it.
 */
export const resolveFogMove = (room: FogRoom, entry: LoggedAction): FogTurn =>
	onFogBoard(room, ({ map, play }): FogTurn => {
		for (const past of room.log) {
			if (isOver()) break
			play(past)
		}
		if (isOver() || entry.team !== get(gameState).currentTeam) return { status: 'illegal' }
		let { action } = entry
		if (action.kind === 'move') {
			const { blocked: _claimed, ...move } = action
			action = map.layers.units[move.from]?.team === entry.team ? walkBlind(map, move).action : move
		} else if (action.kind === 'wait') {
			action = { kind: 'wait', tile: action.tile }
		} else if (action.kind === 'attack') {
			if (concealedEnemyTiles(map, entry.team).has(action.to)) return { status: 'illegal' }
		}
		if (!play({ ...entry, action })) return { status: 'illegal' }
		return { status: 'legal', action, nextTeam: isOver() ? null : get(gameState).currentTeam }
	})

/** The whole turn a computer side plays from here, or null if it isn't `team`'s to play. */
export const playFogCpuTurn = (
	room: FogRoom,
	team: number
): { actions: SerializedAction[]; nextTeam: number | null } | null =>
	onFogBoard(room, ({ map, play }) => {
		for (const past of room.log) {
			if (isOver()) break
			play(past)
		}
		if (isOver() || get(gameState).currentTeam !== team) return null
		const script = parseMapScript(map.script)
		const { players, turnNumber } = get(gameState)
		if (script) map.scheduledSpawns = upcomingSpawns(script, players, team, turnNumber, map.cols)
		openCpuTurn(map, team)
		const actions = runGreedyTurn(map, team, {
			resolve: (action) =>
				action.kind === 'move' ? walkBlind(map, action) : { action, collided: false },
		})
		if (isOver()) return { actions, nextTeam: null }
		play({ action: { kind: 'end-turn' }, team })
		return {
			actions: [...actions, { kind: 'end-turn' }],
			nextTeam: isOver() ? null : get(gameState).currentTeam,
		}
	})

/** A still picture of the match as `team` sees it, in the shape asyncPreview.ts draws. */
export const fogSnapshot = (room: FogRoom, team: number) =>
	onFogBoard(room, ({ map, play }) => {
		for (const past of room.log) {
			if (isOver()) break
			play(past)
		}
		const { units, buildings, ground } = viewFor(map, team, undefined).board
		return {
			cols: map.cols,
			rows: map.rows,
			ground: ground.map(({ type }) => ({ type })),
			units,
			buildings,
			visible: [...computeTeamVisibility(map, team)],
		}
	})
