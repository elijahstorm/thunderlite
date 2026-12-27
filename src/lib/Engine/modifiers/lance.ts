import { get } from 'svelte/store'
import { unitData } from '#lib/GameData/unit.ts'
import { calculateDamage } from '../combat'
import { gameState } from '../gameState'
import { canAttackTarget, hasModifier } from './canAttack'
import { resetCaptureProgress } from './capture'
import { runModifiers } from './index'

export type LancePassthroughResult = {
	tile: number
	target: UnitObject
	damage: number
	killed: boolean
}

export const computeBehindTile = (
	map: Pick<MapObject, 'cols' | 'rows'>,
	attackerTile: number,
	targetTile: number
): number | null => {
	const ax = attackerTile % map.cols
	const ay = Math.floor(attackerTile / map.cols)
	const tx = targetTile % map.cols
	const ty = Math.floor(targetTile / map.cols)
	const bx = tx + (tx - ax)
	const by = ty + (ty - ay)
	if (bx < 0 || bx >= map.cols || by < 0 || by >= map.rows) return null
	return by * map.cols + bx
}

export const applyLancePassthrough = (
	map: MapObject,
	attackerTile: number,
	targetTile: number
): LancePassthroughResult | null => {
	const attacker = map.layers.units[attackerTile]
	if (!attacker || !hasModifier(attacker, 'Attack.Lance')) return null

	const behind = computeBehindTile(map, attackerTile, targetTile)
	if (behind === null) return null

	const passthrough = map.layers.units[behind]
	if (!passthrough) return null
	// The shaft only strikes what the lance could aim at in the first place: a unit
	// type it can't target (an air unit behind a ground target, say) is simply
	// overflown — the shot misses it rather than clipping it for full damage.
	if (!canAttackTarget(attacker, passthrough)) return null

	const damage = calculateDamage(attacker, passthrough, {
		map,
		defenderTile: behind,
		attackerTile,
		role: 'attack',
	})
	const maxHealth = unitData[passthrough.type].health
	passthrough.health = Math.max((passthrough.health ?? maxHealth) - damage, 0)

	const killed = passthrough.health === 0
	if (killed) {
		map.layers.units[behind] = null
		resetCaptureProgress(map.layers.buildings[behind], passthrough.team)
		runModifiers(passthrough, 'Death', {
			kind: 'unit',
			tile: behind,
			state: get(gameState),
			map,
		})
	}

	return { tile: behind, target: passthrough, damage, killed }
}
