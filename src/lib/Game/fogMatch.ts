import { get } from 'svelte/store'
import { parseMapScript, showable } from '#lib/Campaign/boardScript.ts'
import { upcomingSpawns } from '#lib/Campaign/spawnTelegraph.ts'
import type { CutsceneEvent } from '#lib/Campaign/cutsceneTypes.ts'
import { walkBlind } from '#lib/Engine/blindMove.ts'
import { simulateGreedyTurn, snapshot } from '#lib/Engine/cpuAi/sim.ts'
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
	return mapHasher({ ...map, layers: { ...map.layers, units } } as MapObject)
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
				watch: {
					show: (events) => shown.push(events),
					fog: (on) => fogOfWarEnabled.set(on),
				},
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

/** Nothing is hidden from a side that is out, or from anyone once the match is over. */
const isSpectating = (team: number): boolean =>
	isOver() || get(gameState).players.some((p) => p.team === team && p.hasLost)

const viewFor = (
	map: MapObject,
	team: number,
	script: ReturnType<typeof parseMapScript>
): FogView => {
	const state = get(gameState)
	const seesAll = isSpectating(team)
	const hidden = seesAll ? new Set<number>() : concealedEnemyTiles(map, team)
	const { units, buildings, ground, sky } = map.layers
	return {
		board: {
			units: cells(map, units, (unit, tile) =>
				hidden.has(tile) ? null : copyUnit(unit, seesAll || unit.team === team)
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
			fog: !isOver() && get(fogOfWarEnabled),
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
	const seesAll = isSpectating(team)
	const eyes = seesAll ? null : eyesOf(map, team)
	const sees = (tile: number, unit: UnitObject | null | undefined): boolean =>
		!!unit &&
		(seesAll ||
			unit.team === team ||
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
			unit: copyUnit(unit, seesAll),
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

export type FogAsk = {
	/** Each side to tell, and the last event it has: -1 for the opening, null for nothing. */
	since?: ReadonlyMap<number, number | null>
	/** The move a player wants to make now. */
	act?: { team: number; action: SerializedAction }
	/** The sides the server plays. Any whose turn comes up plays it out. */
	cpuTeams?: readonly number[]
}

/** Actions to add to the log, all by one side, and who plays after them (null: it's over). */
export type FogTurn = { team: number; actions: SerializedAction[]; nextTeam: number | null }

export type FogRun =
	| { status: 'played'; turns: FogTurn[]; told: Map<number, FogEvent[]> }
	/** Not that side's turn. */
	| { status: 'waiting' }
	| { status: 'illegal' }

const MAX_CPU_TURNS = 8

/**
 * One request's worth of a match: replay the log, make the move that was asked for, let
 * the computer sides answer, and say what each side saw of it. One pass, because a long
 * match on a big board takes a while to replay. Nothing is recorded here.
 */
export const runFog = (room: FogRoom, ask: FogAsk): FogRun =>
	onFogBoard(room, (match): FogRun => {
		const { map } = match
		const script = parseMapScript(map.script)
		const turns: FogTurn[] = []
		const teller = createTeller(match, script, ask.since ?? new Map())
		for (const entry of room.log) teller.step(entry)

		if (ask.act) {
			const { team, action: wanted } = ask.act
			const { currentTeam, players } = get(gameState)
			const quitting = wanted.kind === 'surrender'
			const isIn = players.some((p) => p.team === team && !p.hasLost)
			if (isOver() || !isIn || (!quitting && team !== currentTeam)) return { status: 'waiting' }
			const action = quitting ? { kind: 'surrender' as const, team } : asItGoes(map, team, wanted)
			if (!action || !teller.step({ team, action })) return { status: 'illegal' }
			turns.push({ team, actions: [action], nextTeam: onTurn() })
		}

		for (let played = 0; played < MAX_CPU_TURNS; played++) {
			const team = onTurn()
			if (team === null || !ask.cpuTeams?.includes(team)) break
			const actions = playCpuTurn(map, script, team, teller.step)
			turns.push({ team, actions, nextTeam: onTurn() })
		}
		return { status: 'played', turns, told: teller.told() }
	})

const onTurn = (): number | null => (isOver() ? null : get(gameState).currentTeam)

/**
 * What a wanted action comes to on the real board: a walk stops at an enemy its player
 * couldn't see. Null for an attack on something they can't.
 */
const asItGoes = (map: MapObject, team: number, wanted: SerializedAction) => {
	if (wanted.kind === 'move') {
		const { blocked: _claimed, ...move } = wanted
		return map.layers.units[move.from]?.team === team ? walkBlind(map, move).action : move
	}
	if (wanted.kind === 'wait') return { kind: 'wait' as const, tile: wanted.tile }
	if (wanted.kind === 'attack' && concealedEnemyTiles(map, team).has(wanted.to)) return null
	return wanted
}

const playCpuTurn = (
	map: MapObject,
	script: ReturnType<typeof parseMapScript>,
	team: number,
	step: (entry: LoggedAction) => boolean
): SerializedAction[] => {
	const played: SerializedAction[] = []
	const { turnNumber } = get(gameState)
	const stillOn = () => onTurn() === team && get(gameState).turnNumber === turnNumber
	const beaten = () => get(gameState).players.filter((p) => p.hasLost).length
	openCpuTurn(map, team)
	for (let done = false; !done && stillOn();) {
		const before = beaten()
		// Planned on a copy, so that playing it is watched like anybody else's turn.
		const board = snapshot(map)
		if (script) {
			const { players } = get(gameState)
			board.map.scheduledSpawns = upcomingSpawns(script, players, team, turnNumber, map.cols)
		}
		const plan = simulateGreedyTurn(board, team, {
			resolve: (action) =>
				action.kind === 'move' ? walkBlind(board.map, action) : { action, collided: false },
		})
		done = true
		for (const action of plan) {
			step({ team, action, cpu: true })
			played.push(action)
			if (!stillOn()) break
			// A side that fell took its units along: the rest of the plan is out of date.
			if (beaten() !== before) {
				done = false
				break
			}
		}
	}
	if (stillOn()) {
		step({ team, action: { kind: 'end-turn' }, cpu: true })
		played.push({ kind: 'end-turn' })
	}
	return played
}

/** Plays entries while keeping each side's account of them. */
const createTeller = (
	{ map, play, takeShown }: Play,
	script: ReturnType<typeof parseMapScript>,
	since: ReadonlyMap<number, number | null>
) => {
	const accounts = [...since].map(([team, from]) => ({
		team,
		from,
		view: from === -1 ? viewFor(map, team, script) : null,
		events: [] as FogEvent[],
	}))
	let blocks = takeShown()
	let last = -1
	const shownTo = (team: number) => {
		const show = blocks.map((block) => showable(block, team)).filter((block) => block.length > 0)
		return show.length ? { show } : {}
	}

	return {
		step: (entry: LoggedAction): boolean => {
			const id = ++last
			if (isOver()) return false
			const open = accounts.filter(({ view }) => view)
			const reads = open.map(({ team }) => watching(map, team, entry))
			const legal = play(entry)
			blocks = takeShown()
			for (const [i, account] of open.entries()) {
				const { team } = account
				const view = viewFor(map, team, script)
				const watched = reads[i]()
				account.events.push({
					id,
					after: id - 1,
					...(entry.team === team ? { mine: true } : {}),
					patch: patchBetween(account.view!, view),
					...(watched ? { play: watched } : {}),
					...shownTo(team),
				})
				account.view = view
			}
			for (const account of accounts) {
				if (account.from === id) account.view = viewFor(map, account.team, script)
			}
			return legal
		},
		told: () =>
			new Map(
				accounts.map(({ team, from, events }) => [
					team,
					from === null
						? [{ id: last, after: last, view: viewFor(map, team, script), ...shownTo(team) }]
						: events,
				])
			),
	}
}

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
