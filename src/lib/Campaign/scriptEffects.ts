import { get } from 'svelte/store'
import { gameState } from '#lib/Engine/gameState.ts'
import { runModifiers } from '#lib/Engine/modifiers/index.ts'
import { validTerrain } from '#lib/Engine/Interactor/Pathing/movement.ts'
import { unitData } from '#lib/GameData/unit.ts'

/** What a script does to the board, with no animation: shared by every way a script runs. */

export type OnDeath = (tile: number) => void

/** A scripted death reads like a combat one: the tile clears, then Death modifiers run. */
export const destroyUnit = (map: MapObject, tile: number, onDeath?: OnDeath): void => {
	const unit = map.layers.units[tile]
	if (!unit) return
	onDeath?.(tile)
	map.layers.units[tile] = null
	runModifiers(unit, 'Death', { kind: 'unit', tile, state: get(gameState), map })
}

/**
 * Land a reinforcement. Ground it can't stand on, or its own side's unit in the way,
 * forfeits it; an enemy in the way is ambushed.
 */
export const landUnit = (
	map: MapObject,
	team: number,
	type: number,
	tile: number,
	onDeath?: OnDeath
): boolean => {
	const incoming: UnitObject = { type, state: 0, team, health: unitData[type].health }
	const ground = map.layers.ground[tile]
	if (!ground || !validTerrain(ground, incoming)) return false
	const occupant = map.layers.units[tile]
	if (occupant?.team === team) return false
	destroyUnit(map, tile, onDeath)
	map.layers.units[tile] = incoming
	return true
}

/** Swap the ground, drowning or crushing a unit it can no longer hold. True if one died. */
export const reshapeGround = (
	map: MapObject,
	type: number,
	tile: number,
	onDeath?: OnDeath
): boolean => {
	const ground: GroundObject = { type, state: 0 }
	map.layers.ground[tile] = ground
	const occupant = map.layers.units[tile]
	if (!occupant || validTerrain(ground, occupant)) return false
	destroyUnit(map, tile, onDeath)
	return true
}

/** Injure only: a script batters a unit down to 1, never kills it this way. */
export const hurtUnit = (map: MapObject, tile: number, health: number): void => {
	const unit = map.layers.units[tile]
	if (!unit) return
	const max = unitData[unit.type]?.health ?? health
	unit.health = Math.max(1, Math.min(max, Math.round(health)))
}
