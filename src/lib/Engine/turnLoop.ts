import { get } from 'svelte/store'
import { skyData } from '#lib/GameData/sky.ts'
import { terrainData } from '#lib/GameData/terrain.ts'
import { unitData } from '#lib/GameData/unit.ts'
import { animateExplosion } from './Animator/animator'
import { gameState, type GameState, type Player } from './gameState'
import { runModifiers, type ModifierContext, type ModifierPhase } from './modifiers'
import { applySkyHiding } from './visibility'
import { releaseSight } from './fogState'
import { resetCaptureProgress } from './modifiers/capture'
import { applyWinConditions } from './winConditions'
import { decaySmoke } from './smokeState'

export const STORM_DAMAGE = 10

export type NextTeamResult = {
	team: number
	wrapped: boolean
}

export const nextActiveTeam = (
	players: readonly Player[],
	currentTeam: number
): NextTeamResult | null => {
	if (players.length === 0) return null
	const eligible = players.filter((p) => !p.hasLost)
	if (eligible.length === 0) return null

	const currentIndex = players.findIndex((p) => p.team === currentTeam)
	const startIndex = currentIndex >= 0 ? currentIndex : -1

	for (let step = 1; step <= players.length; step++) {
		const idx = (((startIndex + step) % players.length) + players.length) % players.length
		const candidate = players[idx]
		if (candidate.hasLost) continue
		const wrapped = startIndex < 0 ? false : idx <= startIndex
		return { team: candidate.team, wrapped }
	}
	return null
}

const forEachTileTarget = (
	layer: readonly (UnitObject | null)[] | readonly (BuildingObject | null)[],
	team: number,
	cb: (target: UnitObject | BuildingObject, tile: number) => void
): void => {
	for (let tile = 0; tile < layer.length; tile++) {
		const entry = layer[tile]
		if (!entry) continue
		if (entry.team !== team) continue
		cb(entry, tile)
	}
}

const runPhaseForTeam = (
	map: MapObject | MapProcesser,
	team: number,
	phase: ModifierPhase,
	kinds: readonly ('unit' | 'building')[],
	state: GameState
): void => {
	for (const kind of kinds) {
		const layer = kind === 'unit' ? map.layers.units : map.layers.buildings
		forEachTileTarget(layer, team, (target, tile) => {
			const ctx: ModifierContext = { kind, tile, state, map }
			runModifiers(target, phase, ctx)
		})
	}
}

export type TerrainDamageEvent = {
	tile: number
	unit: UnitObject
	damage: number
	died: boolean
}

export const applyTerrainEndOfTurnDamage = (
	map: MapObject | MapProcesser,
	team: number
): TerrainDamageEvent[] => {
	const events: TerrainDamageEvent[] = []
	for (let tile = 0; tile < map.layers.units.length; tile++) {
		const unit = map.layers.units[tile]
		if (!unit) continue
		if (unit.team !== team) continue
		// Hostile ground (Wasteland cinders, Rock Formation) only chips what actually
		// rests ON it — an air unit hovers above and takes nothing. Its own end-of-turn
		// hazard is the sky layer (applySkyEndOfTurnDamage).
		if (unitData[unit.type]?.type === 'air') continue
		const ground = map.layers.ground[tile]
		if (!ground) continue
		const damage = terrainData[ground.type]?.damage ?? 0
		if (damage <= 0) continue
		const maxHealth = unitData[unit.type]?.health ?? 0
		const current = unit.health ?? maxHealth
		const next = Math.max(0, current - damage)
		unit.health = next
		const died = next <= 0
		if (died) {
			map.layers.units[tile] = null
			resetCaptureProgress(map.layers.buildings[tile], unit.team)
			runModifiers(unit, 'Death', { kind: 'unit', tile, state: get(gameState), map })
		}
		events.push({ tile, unit, damage, died })
	}
	return events
}

export const applySkyEndOfTurnDamage = (
	map: MapObject | MapProcesser,
	team: number
): TerrainDamageEvent[] => {
	const events: TerrainDamageEvent[] = []
	for (let tile = 0; tile < map.layers.units.length; tile++) {
		const unit = map.layers.units[tile]
		if (!unit) continue
		if (unit.team !== team) continue
		if (unitData[unit.type]?.type !== 'air') continue
		const sky = map.layers.sky[tile]
		if (!sky) continue
		if (!skyData[sky.type]?.modifiers.includes('treacherous')) continue
		if (unitData[unit.type]?.modifiers.includes('Storm_Rider')) continue
		const maxHealth = unitData[unit.type]?.health ?? 0
		const current = unit.health ?? maxHealth
		const next = Math.max(0, current - STORM_DAMAGE)
		unit.health = next
		const died = next <= 0
		if (died) {
			map.layers.units[tile] = null
			resetCaptureProgress(map.layers.buildings[tile], unit.team)
			runModifiers(unit, 'Death', { kind: 'unit', tile, state: get(gameState), map })
		}
		events.push({ tile, unit, damage: STORM_DAMAGE, died })
	}
	return events
}

export type EndTurnOptions = {
	map?: MapObject | MapProcesser
	/** No explosion animations: the turn is ending on a simulated board (cpuAi/sim.ts). */
	silent?: boolean
}

export const endTurn = ({ map, silent = false }: EndTurnOptions = {}): void => {
	const before = get(gameState)
	if (before.phase !== 'playing') return

	if (map) {
		runPhaseForTeam(map, before.currentTeam, 'End_Turn', ['unit'], before)
		const damageEvents = applyTerrainEndOfTurnDamage(map, before.currentTeam)
		const skyEvents = applySkyEndOfTurnDamage(map, before.currentTeam)
		if (!silent) {
			for (const event of damageEvents) {
				if (event.died) {
					void animateExplosion(map as MapObject, event.tile)
				}
			}
			for (const event of skyEvents) {
				if (event.died) {
					void animateExplosion(map as MapObject, event.tile)
				}
			}
		}
		applySkyHiding(map, before.currentTeam)
	}

	const advance = nextActiveTeam(before.players, before.currentTeam)
	if (!advance) return

	// Nothing is mid-decision across a turn handover: drop any pre-move sight
	// freeze so the outgoing side's fog settles on the live board.
	releaseSight()
	gameState.update((state) => ({
		...state,
		currentTeam: advance.team,
		turnNumber: advance.wrapped ? state.turnNumber + 1 : state.turnNumber,
		actedTiles: new Set<number>(),
	}))

	// Smoke screens thin out one step per turn handover; expired tiles clear. A
	// Shroud re-lays its own at the start of its turn (Move phase, below).
	decaySmoke()

	if (map) {
		const after = get(gameState)
		runPhaseForTeam(map, advance.team, 'Start_Turn', ['unit', 'building'], after)
		runPhaseForTeam(map, advance.team, 'Each_Turn', ['unit', 'building'], after)
		runPhaseForTeam(map, advance.team, 'Move', ['unit'], after)
		applyWinConditions(map)

		// The side we just handed the turn to can be declared lost by that very
		// evaluation — its last unit drowned on a scripted spawn, a Start_Turn
		// modifier finished it off. With two sides that IS the end of the match, so
		// it never mattered; from three sides up the game continues, and it would
		// continue sitting on a dead side's turn that no client will ever play. Hand
		// it on. `nextActiveTeam` skips anyone already out, so each hop lands on a
		// live side (or the match is over and the phase check stops us) — the
		// recursion can't revisit a team and is bounded by the player count.
		const settled = get(gameState)
		if (
			settled.phase === 'playing' &&
			settled.players.find((p) => p.team === settled.currentTeam)?.hasLost
		) {
			endTurn({ map, silent })
		}
	}
}
