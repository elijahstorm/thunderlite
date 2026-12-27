import type { SerializedAction } from './Interactor/serializedAction'
import { pathFinder } from './Interactor/Pathing/pathFinder'
import { drag, truncateRouteAtCollision, validTerrain } from './Interactor/Pathing/movement'
import { concealedEnemyTiles } from './visibility'
import { unitData } from '#lib/GameData/unit.ts'

type Move = Extract<SerializedAction, { kind: 'move' }>

const isStep = (map: MapObject, a: number, b: number): boolean =>
	Math.abs((a % map.cols) - (b % map.cols)) +
		Math.abs(Math.floor(a / map.cols) - Math.floor(b / map.cols)) ===
	1

/**
 * A walk the unit could really take, or null. A longer one would let a player feel out
 * more of the dark than the unit can cross.
 */
const walkable = (map: MapObject, unit: UnitObject, { from, to, path }: Move): number[] | null => {
	if (!path || path[0] !== from || path[path.length - 1] !== to) return null
	if (new Set(path).size !== path.length) return null
	let left = unitData[unit.type].movement
	for (let i = 1; i < path.length; i++) {
		const ground = map.layers.ground[path[i]]
		if (!ground || !isStep(map, path[i - 1], path[i]) || !validTerrain(ground, unit)) return null
		left -= drag(unit, ground, map.layers.sky[path[i]])
		if (left < 0) return null
	}
	return path
}

/**
 * What a planned move turns into on the real board: the walk stops short of an enemy the
 * mover couldn't see, and a unit stopped before its first step waits where it stands.
 */
export const walkBlind = (
	map: MapObject,
	move: Move
): { action: SerializedAction; collided: boolean } => {
	const unit = map.layers.units[move.from]
	if (!unit) return { action: move, collided: false }
	const planned =
		walkable(map, unit, move) ??
		pathFinder(map, unit, move.from, move.to, concealedEnemyTiles(map, unit.team))
	const { route, collided, blocked } = truncateRouteAtCollision(map, planned, unit.team)
	const to = route.length > 1 ? route[route.length - 1] : collided ? move.from : move.to
	const bump = blocked === undefined ? {} : { blocked }
	if (collided && to === move.from) {
		return { action: { kind: 'wait', tile: move.from, ...bump }, collided }
	}
	return {
		action: {
			kind: 'move',
			from: move.from,
			to,
			...(route.length > 1 ? { path: route.slice() } : {}),
			...bump,
		},
		collided,
	}
}
