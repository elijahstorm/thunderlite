import { get } from 'svelte/store'
import { applyAction } from '#lib/Engine/applyAction.ts'
import {
	animateBlocked,
	animateExplosion,
	animateHealthBar,
	animateRoute,
	repaintSignal,
} from '#lib/Engine/Animator/animator.ts'
import { animateAttackSequence } from '#lib/Engine/attackSequence.ts'
import { animateTeamDefeat } from '#lib/Engine/defeat.ts'
import { fogOfWarEnabled, releaseSight } from '#lib/Engine/fogState.ts'
import { gameState } from '#lib/Engine/gameState.ts'
import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
import { recordMatchStat, resetMatchStats } from '#lib/Engine/matchStats.ts'
import { recordTimelineStart } from '#lib/Engine/matchTimeline.ts'
import { withoutReferee } from '#lib/Engine/referee.ts'
import { smokeTiles } from '#lib/Engine/smokeState.ts'
import { invalidateThreatOverlay } from '#lib/Engine/threatOverlay.ts'
import { playActionSfx } from '#lib/Audio/playActionSfx.ts'
import type { FogPlay, FogView } from '#lib/Game/fogView.ts'
import { createReplay, onOpenBoard } from '#lib/Game/matchVerdict.ts'
import { unitData } from '#lib/GameData/unit.ts'

/** fogBoard: puts what the server says one player can see onto the board on screen. */

/** What the browser keeps for itself on a unit or a building: its pose and its bar. */
const ON_SCREEN = new Set(['state', 'animating', 'displayHealth'])

/** Bring `live` to what `next` says without replacing it: overlays hold on to the object. */
const adopt = <T extends object>(live: T, next: T): T => {
	const to = live as Record<string, unknown>
	for (const key of Object.keys(to)) if (!ON_SCREEN.has(key) && !(key in next)) delete to[key]
	for (const [key, value] of Object.entries(next)) if (!ON_SCREEN.has(key)) to[key] = value
	return live
}

const isSame = (a: UnitObject, b: UnitObject): boolean => a.team === b.team && a.type === b.type

const healthOf = (unit: UnitObject): number => unit.health ?? unitData[unit.type]?.health ?? 0

const installUnits = (map: MapObject, next: (UnitObject | null)[], animate: boolean): void => {
	const { units } = map.layers
	const settle = (tile: number, live: UnitObject, seen: UnitObject) => {
		const before = healthOf(live)
		units[tile] = adopt(live, seen)
		if (animate && before !== healthOf(live)) void animateHealthBar(live, before, healthOf(live))
	}

	const moved: UnitObject[] = []
	const arrivals: number[] = []
	next.forEach((seen, tile) => {
		const live = units[tile]
		if (live && seen && isSame(live, seen)) return settle(tile, live, seen)
		if (live) moved.push(live)
		units[tile] = null
		if (seen) arrivals.push(tile)
	})
	for (const tile of arrivals) {
		const seen = next[tile]!
		const from = moved.findIndex((unit) => isSame(unit, seen))
		if (from >= 0) settle(tile, moved.splice(from, 1)[0], seen)
		else units[tile] = structuredClone(seen)
	}
}

/**
 * Make the board on screen what `view` says it is. The match store goes last, so whoever
 * hears of a new turn finds the board that goes with it.
 */
export const installView = (map: MapObject, view: FogView, animate = false): void => {
	const { board, match } = view
	const before = get(gameState)
	for (const { team, hasLost } of match.players) {
		const known = before.players.find((p) => p.team === team)
		if (animate && hasLost && known && !known.hasLost) void animateTeamDefeat(map, team)
	}

	installUnits(map, board.units, animate)
	const { ground, sky, buildings } = map.layers
	board.ground.forEach(({ type }, tile) => {
		if (ground[tile]?.type !== type) ground[tile] = { type, state: 0 }
	})
	board.sky.forEach((seen, tile) => {
		if (sky[tile]?.type !== seen?.type) sky[tile] = seen && { type: seen.type, state: 0 }
	})
	board.buildings.forEach((seen, tile) => {
		const live = buildings[tile]
		if (live && seen && live.type === seen.type) adopt(live, seen)
		else buildings[tile] = seen && { ...seen, state: 0 }
	})

	map.scheduledSpawns = match.spawns
	smokeTiles.set(new Map(match.smoke))
	fogOfWarEnabled.set(match.fog)
	if (before.currentTeam !== match.currentTeam || before.turnNumber !== match.turnNumber) {
		releaseSight()
	}
	gameState.set({
		players: match.players.map((player) => ({ ...player })),
		currentTeam: match.currentTeam,
		turnNumber: match.turnNumber,
		actedTiles: new Set(match.acted),
		phase: match.phase,
		...(match.winner === null ? {} : { winner: match.winner }),
	})
	invalidateThreatOverlay()
	repaintSignal.update((n) => n + 1)
}

/** Act out something another side did. The view that follows settles the board. */
export const playOut = async (map: MapObject, play: FogPlay): Promise<void> => {
	const { units } = map.layers
	if (play.kind === 'attack') {
		await animateAttackSequence(map, play.from, play.to, (action, options) =>
			applyAction(map, action, { live: true, ...options })
		)
		return
	}
	if (play.kind === 'blasts') {
		for (const tile of play.tiles) units[tile] = null
		playActionSfx('death')
		await Promise.all(play.tiles.map((tile) => animateExplosion(map, tile)))
		return
	}

	const start = play.stretches[0][0]
	const known = units[start]
	const unit = known && isSame(known, play.unit) ? known : structuredClone(play.unit)
	if (known === unit) units[start] = null
	let at = start
	for (const stretch of play.stretches) {
		at = stretch[stretch.length - 1]
		if (stretch.length < 2) continue
		playActionSfx('move', unit)
		await animateRoute(map, unit, stretch[0], at, stretch)
	}
	if (units[at]) return
	units[at] = unit
	if (play.blocked !== undefined) await animateBlocked(map, unit, at, play.blocked)
}

/**
 * Fill in the results screen. While the match was on this browser saw only its own side
 * of it, so the stats and the chart come from playing the finished log through.
 */
export const recountMatch = (
	mapHash: string,
	seed: number,
	actions: readonly SerializedAction[]
): void =>
	withoutReferee(() => {
		onOpenBoard(mapHash, seed, (map) => {
			const play = createReplay(map, {
				apply: (board, action) =>
					applyAction(board, action, {
						simulated: true,
						live: true,
						recordStat: recordMatchStat,
						playSfx: () => {},
					}),
			})
			resetMatchStats()
			recordTimelineStart(map)
			for (const action of actions) play({ action, team: null })
		})
	})
