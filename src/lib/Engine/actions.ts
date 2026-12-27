import { unitData } from '#lib/GameData/unit.ts'
import { generateAttackList } from './Interactor/Pathing/attack'
import { hasModifier, isRanged } from './modifiers/canAttack'
import { canMineAt } from './modifiers/miner'
import { passableAdjacentTiles } from './modifiers/builder'
import {
	canAirLift,
	canShipOut,
	findFriendlyTransporters,
	hasRescuedUnit,
	landTiles,
} from './modifiers/transport'

export type ActionMenuItemId =
	| 'attack'
	| 'capture'
	| 'mine'
	| 'build'
	| 'repair'
	| 'transport'
	| 'ship_out'
	| 'air_lift'
	| 'land'
	| 'wait'

export type ActionMenuItem = {
	id: ActionMenuItemId
	enabled: boolean
	reason?: string
}

export type AvailableActionsContext = {
	map: MapObject
	tile: number
	unit: UnitObject
	// True when the unit reached `tile` by moving this turn (the post-move menu).
	// Indirect units (range ≥ 2) can't move and fire in the same turn, so their
	// attack option is withheld here — stationary fire goes through the up-front
	// attack list instead, which is anchored to the unit's starting tile.
	moved?: boolean
}

const hasAttackableEnemy = (map: MapObject, tile: number, unit: UnitObject): boolean =>
	generateAttackList(map, tile, unit).length > 0

const isMineable = (map: MapObject, tile: number, unit: UnitObject): boolean => {
	if (!hasModifier(unit, 'Self_Action.Miner')) return false
	return canMineAt(map, tile)
}

const isBuilder = (map: MapObject, tile: number, unit: UnitObject): boolean => {
	if (!hasModifier(unit, 'Self_Action.Builder')) return false
	return passableAdjacentTiles(map, tile).length > 0
}

const isRepairable = (unit: UnitObject): boolean => {
	if (!hasModifier(unit, 'Self_Action.Repairable')) return false
	const max = unitData[unit.type]?.health ?? 0
	if (max <= 0) return false
	const current = typeof unit.health === 'number' ? unit.health : max
	return current < max
}

const canTransport = (map: MapObject, tile: number, unit: UnitObject): boolean => {
	if (!hasModifier(unit, 'Self_Action.Transport')) return false
	return findFriendlyTransporters(map, tile, unit.team).length > 0
}

const canShipOutHere = (map: MapObject, tile: number, _unit: UnitObject): boolean => {
	return canShipOut(map, tile)
}

const canAirLiftHere = (map: MapObject, tile: number, _unit: UnitObject): boolean => {
	return canAirLift(map, tile)
}

const canLand = (map: MapObject, tile: number, unit: UnitObject): boolean => {
	if (!hasModifier(unit, 'Self_Action.Land')) return false
	if (!hasRescuedUnit(unit)) return false
	return landTiles(map, tile).length > 0
}

export const computeAvailableActions = (ctx: AvailableActionsContext): ActionMenuItem[] => {
	const { map, tile, unit, moved } = ctx
	const items: ActionMenuItem[] = []

	// Indirect units forfeit their shot once they've moved this turn.
	if (!(moved && isRanged(unit)) && hasAttackableEnemy(map, tile, unit)) {
		items.push({ id: 'attack', enabled: true })
	}

	// Capture is no longer a menu action — it resolves automatically at the start of
	// the owning team's turn (see modifiers/capture + turnLoop). The unit just needs
	// to be standing on the enemy building when its turn begins.

	if (isMineable(map, tile, unit)) {
		items.push({ id: 'mine', enabled: true })
	}

	// A builder (Warmachine) deploys in place: it can't both move and build in the
	// same turn, so the build option is withheld once it has moved this turn — the
	// player must build before moving (from the stationary action menu).
	if (!moved && isBuilder(map, tile, unit)) {
		items.push({ id: 'build', enabled: true })
	}

	if (canTransport(map, tile, unit)) {
		items.push({ id: 'transport', enabled: true })
	}

	if (canShipOutHere(map, tile, unit)) {
		items.push({ id: 'ship_out', enabled: true })
	}

	if (canAirLiftHere(map, tile, unit)) {
		items.push({ id: 'air_lift', enabled: true })
	}

	if (canLand(map, tile, unit)) {
		items.push({ id: 'land', enabled: true })
	}

	if (isRepairable(unit)) {
		items.push({ id: 'repair', enabled: true })
	}

	items.push({ id: 'wait', enabled: true })

	return items
}
