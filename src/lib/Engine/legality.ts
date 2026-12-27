import { get } from 'svelte/store'
import { gameState, hasTileActed } from './gameState'
import { floodMoveCosts } from './Interactor/Pathing/movement'
import { generateAttackList } from './Interactor/Pathing/attack'
import type { SerializedAction } from './Interactor/serializedAction'
import { hasModifier, isRanged } from './modifiers/canAttack'
import { canMineAt } from './modifiers/miner'
import { canRepair } from './modifiers/repair'
import { findFriendlyTransporters, hasRescuedUnit } from './modifiers/transport'
import { unitData } from '#lib/GameData/unit.ts'

/**
 * Would the interface have let the side on turn take this action?
 *
 * Judged on the full board, so anything that hinges on what the player could SEE
 * is allowed: a walk may cross a hidden enemy, a shot may land on one. Where the
 * engine already refuses an action on its own (funds, space, a missing Port) it
 * is left to: a no-op gains nobody anything.
 */
export type TurnLedger = {
	/** Units that have walked this turn and still have an action left. */
	moved: Set<UnitObject>
}

export const newTurnLedger = (): TurnLedger => ({ moved: new Set() })

const NOTHING_HIDDEN: ReadonlySet<number> = new Set()

/** Every tile an action names. One that is off the board must never be applied. */
const tilesOf = (action: SerializedAction): number[] => {
	switch (action.kind) {
		case 'move':
		case 'attack':
			return [action.from, action.to]
		case 'build':
			return [action.building]
		case 'build-adjacent':
			return action.destination === undefined
				? [action.builder]
				: [action.builder, action.destination]
		case 'transport-load':
			return [action.transport, action.passenger]
		case 'transport-unload':
			return [action.transport, action.tile]
		case 'end-turn':
		case 'surrender':
			return []
		default:
			return [action.tile]
	}
}

export const isOnBoard = (map: MapObject, action: SerializedAction): boolean =>
	tilesOf(action).every((tile) => tile < map.cols * map.rows)

const canReach = (map: MapObject, from: number, to: number, unit: UnitObject): boolean => {
	const enemies = new Set<number>()
	map.layers.units.forEach((other, tile) => {
		if (other && other.team !== unit.team) enemies.add(tile)
	})
	return floodMoveCosts(map, [from], unit, enemies, unitData[unit.type].movement).has(to)
}

/** Call before applying `action`; `noteApplied` after. */
export const isLegalAction = (
	map: MapObject,
	action: SerializedAction,
	ledger: TurnLedger,
	cpu = false
): boolean => {
	const team = get(gameState).currentTeam
	const own = (tile: number): UnitObject | null => {
		const unit = map.layers.units[tile]
		return unit && unit.team === team ? unit : null
	}
	const ready = (tile: number): UnitObject | null => {
		const unit = own(tile)
		return unit && (!hasTileActed(tile) || ledger.moved.has(unit)) ? unit : null
	}

	switch (action.kind) {
		case 'move': {
			const unit = own(action.from)
			if (!unit || hasTileActed(action.from)) return false
			const occupant = map.layers.units[action.to]
			if (occupant && occupant.team !== team) return false
			return canReach(map, action.from, action.to, unit)
		}
		case 'attack': {
			const unit = ready(action.from)
			if (!unit || (ledger.moved.has(unit) && isRanged(unit))) return false
			return generateAttackList(map, action.from, unit, NOTHING_HIDDEN).includes(action.to)
		}
		case 'mine': {
			const unit = ready(action.tile)
			return !!unit && hasModifier(unit, 'Self_Action.Miner') && canMineAt(map, action.tile)
		}
		case 'repair': {
			const unit = ready(action.tile)
			return !!unit && canRepair(unit)
		}
		case 'build':
			return map.layers.buildings[action.building]?.team === team
		case 'build-adjacent': {
			// A builder deploys before it walks. The CPU's own plans may walk first.
			const unit = cpu ? ready(action.builder) : own(action.builder)
			if (!unit || (!cpu && hasTileActed(action.builder))) return false
			return hasModifier(unit, 'Self_Action.Builder')
		}
		case 'transport-load':
			return (
				!!ready(action.passenger) &&
				findFriendlyTransporters(map, action.passenger, team).includes(action.transport)
			)
		case 'transport-unload': {
			const unit = ready(action.transport)
			return hasRescuedUnit(unit) && action.tile === action.transport
		}
		case 'ship-out':
		case 'air-lift':
			return !!ready(action.tile)
		// Captures resolve at the start of a turn; no interface offers one.
		case 'capture':
			return false
		case 'wait':
		case 'end-turn':
		case 'surrender':
			return true
	}
}

/** Keep the ledger in step with an action that has just been applied. */
export const noteApplied = (map: MapObject, action: SerializedAction, ledger: TurnLedger): void => {
	switch (action.kind) {
		case 'move': {
			const unit = map.layers.units[action.to]
			// A walk cut short by an unseen enemy ends the unit's turn.
			if (unit && action.blocked === undefined) ledger.moved.add(unit)
			return
		}
		case 'end-turn':
		case 'surrender':
			ledger.moved.clear()
			return
		default: {
			const unit = map.layers.units[tilesOf(action)[0]]
			if (unit) ledger.moved.delete(unit)
		}
	}
}
