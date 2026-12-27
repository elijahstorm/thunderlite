import { addToast } from 'as-toast'
import {
	highlightActionsList,
	generateActionsList,
	generatePreviewList,
	findActionAtTile,
} from '#lib/Layers/tileHighlighter.ts'
import { computeThreatSeverity } from './Pathing/threat'
import { toggleThreatUnit, viewerTeam } from '../threatOverlay'
import { get } from 'svelte/store'
import {
	animateRoute,
	animateHealthBar,
	animateBlocked,
	beginAnimationBeat,
	endAnimationBeat,
} from '../Animator/animator'
import { animateAttackSequence } from '../attackSequence'
import { interactionSource, interactionState } from './interactionState'
import { buildingData } from '#lib/GameData/building.ts'
import { unitData } from '#lib/GameData/unit.ts'
import { pathFinder } from './Pathing/pathFinder'
import { truncateRouteAtCollision } from './Pathing/movement'
import { concealedEnemyTiles, freezeSight, isUnitStealthed } from '../visibility'
import { releaseSight } from '../fogState'
import { recordStealthPassthrough } from '../cpuAi/stealthMemory'
import { canSelectUnit, gameState } from '../gameState'
import { openBuildMenu, closeBuildMenu } from '../HUD/buildMenuStore'
import { applyAction, type CommitOptions } from '../applyAction'
import { emitOutgoingAction } from '../outgoingActions'
import { currentReferee, type Referee } from '../referee'
import { isSyncLocked } from '../desync'
import { findFriendlyTransporters } from '../modifiers/transport'
import { buildableAdjacentTiles, resolveAdjacentBuild } from '../modifiers/builder'
import { canDeployFromFactory } from '../build'
import { playActionSfx } from '#lib/Audio/playActionSfx.ts'
import { computeAvailableActions, type ActionMenuItemId } from '../actions'
import {
	openActionMenu,
	closeActionMenu,
	peekActionMenu,
	actionMenuState,
} from '../HUD/actionMenuStore'
import { generateAttackList } from './Pathing/attack'
import type { SerializedAction } from './serializedAction'

const tilesAreAdjacent = (map: MapObject, a: number, b: number): boolean => {
	if (a === b) return false
	const ax = a % map.cols
	const bx = b % map.cols
	const ay = Math.floor(a / map.cols)
	const by = Math.floor(b / map.cols)
	return (Math.abs(ax - bx) === 1 && ay === by) || (Math.abs(ay - by) === 1 && ax === bx)
}

type Interaction = {
	map: MapObject
	tile: number
	choice?: number
	action?: keyof typeof actionsDecision
	callback?: VoidFunction
}

type Interactor = (interaction: Interaction) => void

export const interactor: Interactor = (interaction) =>
	!isSyncLocked() &&
	verifyInteraction(interaction) &&
	actionsDecision[interaction.action ?? get(interactionState)](interaction)

const verifyInteraction = (obj: object) => Object.hasOwn(obj, 'tile') && Object.hasOwn(obj, 'map')

const commit = (map: MapObject, action: SerializedAction, opts?: CommitOptions): void => {
	// Last line of defence for the sync lock. Every local action lands here, and a
	// locked client must not mutate its board OR relay: it is already holding state
	// the room never accepted, and one more action only widens the gap. Surrender
	// is exempt — quitting must always be possible, and the server attributes it to
	// the sender's own team rather than trusting the board it came from.
	if (action.kind !== 'surrender' && isSyncLocked()) return
	// What giving up does to the board is the referee's to say.
	if (action.kind === 'surrender' && currentReferee()) return emitOutgoingAction(action)
	// Every non-move local action settles whatever unit was mid-decision, so any
	// pre-move sight freeze is over (see `frozenSight`). The move itself never
	// lands here (it applies + relays inline once its walk finishes), which is what
	// lets the freeze it took survive until the post-move choice.
	releaseSight()
	// `live: true` — locally-initiated action, so fire its SFX. Replayed and
	// relayed actions go through `applyAction` directly and stay silent. Animated
	// actions (move / attack) voice their sound at the animation beat and pass
	// `suppressSfxActions` so the commit doesn't play it a second time.
	applyAction(map, action, { live: true, ...opts })
	emitOutgoingAction(action)
}

const select: Interactor = ({ map, tile }) => {
	const unit = map.layers.units[tile]
	if (!unit) {
		const building = map.layers.buildings[tile]
		if (building && buildingData[building.type]?.actable) {
			const state = get(gameState)
			if (
				state.phase === 'playing' &&
				building.team === state.currentTeam &&
				// ...and the side on turn is the one this client commands. Ownership by
				// itself isn't enough: on an opponent's (or an online CPU seat's) turn
				// their factory IS the current team's, so without this the menu opened
				// in their colours and spent their money on a unit only this client
				// could see. The board-input gate in GameStateManager stops those clicks
				// upstream; this keeps the engine honest on its own.
				state.currentTeam === get(viewerTeam) &&
				!state.actedTiles.has(tile)
			) {
				openBuildMenu(tile, building.team)
				return
			}
		}
		// Dead click — empty ground, or a building we can't act on. Wipe any selection
		// highlight / route arrows still painted from an interrupted selection so the
		// board never gets visually "stuck": without this, leftover move-tiles can't be
		// dismissed by clicking elsewhere — every empty-tile click just no-ops while the
		// stale overlay lingers. (The persistent enemy-threat overlay lives in its own
		// store, so this only clears the transient move/attack highlights.)
		highlightActionsList(map, [])
		map.route = []
		map.pathHistory = []
		return
	}
	const state = get(gameState)
	if (!canSelectUnit(unit, tile, state)) {
		if (state.phase !== 'playing') return
		// Enemy unit: toggle its attack reach in the persistent threat overlay, the
		// planning aid for seeing where you'd be exposed. Lets the player build up a
		// combined danger map across several enemies instead of inspecting them one
		// at a time. (Own already-acted units fall through to the transient preview.)
		if (unit.team !== get(viewerTeam)) {
			// A stealthed/cloaked enemy must stay invisible: clicking its tile reveals
			// neither that it's there nor its reach — it's a no-op, as if the player had
			// clicked empty ground. (Fogged tiles can't be meaningfully clicked.)
			if (isUnitStealthed(map, tile, unit)) return
			toggleThreatUnit(unit)
			return
		}
		// Own unit that has already acted — show a read-only preview of its
		// movement + attack reach rather than selecting it.
		highlightActionsList(map, generatePreviewList(map, tile, unit))
		interactionSource.set(null)
		interactionState.set('preview')
		map.pathHistory = []
		return
	}

	highlightActionsList(map, generateActionsList(map, tile, unit, computeThreatSeverity(map, unit)))
	interactionSource.set(tile)
	interactionState.set('choice')
	map.pathHistory = [tile]
}

const preview: Interactor = (interaction) => {
	// Any click dismisses the read-only preview, then re-runs selection on the
	// clicked tile so tapping another unit previews/selects it without a dead click.
	interactionState.set('select')
	highlightActionsList(interaction.map, [])
	interaction.map.route = []
	interaction.map.pathHistory = []
	select(interaction)
}

const choice: Interactor = ({ map, tile }) => {
	const source = get(interactionSource)
	interactionSource.set(null)
	interactionState.set('select')
	// `source === null` is the only "no selection" case — tile index 0 is a valid
	// source, so guard with an explicit null check rather than truthiness (the old
	// `source && …` evaluated to 0 for a unit on tile 0, making it un-commandable).
	const unit = source === null ? null : map.layers.units[source]
	if (source === null || !unit) {
		// The selection's unit is gone (moved, died, or a stale source carried over a
		// turn). Clear the leftover highlights/route too, not just the path history —
		// otherwise the orphaned move-tiles stay painted with nothing able to dismiss
		// them, which reads as a softlock.
		highlightActionsList(map, [])
		map.route = []
		map.pathHistory = []
		return
	}

	highlightActionsList(map, [])
	map.route = []
	if (tile === source) {
		map.pathHistory = []
		// Clicking the selected unit again offers its stationary actions (build,
		// capture, etc.) instead of just deselecting — this is the only way to build
		// without moving, which is what keeps a Warmachine from moving *and* building
		// in one turn. Falls through to a plain deselect when nothing can be done in
		// place.
		maybeOpenInPlaceMenu(map, source, unit)
		return
	}

	const action = findActionAtTile(generateActionsList(map, source, unit), tile)
	if (!action) {
		map.pathHistory = []
		return
	}

	// Hand off to move/attack. They read map.pathHistory (set during hover) to
	// drive the actual route the unit walks, then clear it once consumed.
	actionType[action.type]({ map, tile: source, choice: action.tile })
}

const move: Interactor = ({ map, tile, choice, callback }) => {
	const unit = map.layers.units[tile]
	// `choice` is the destination tile index; `=== undefined`, not `!choice`, because
	// tile 0 is a real destination and `!0` would silently abort a move onto the
	// board's top-left corner.
	if (!unit || choice === undefined) {
		map.pathHistory = []
		return
	}

	const destination = findActionAtTile(generateActionsList(map, tile, unit), choice)?.tile
	if (typeof destination !== 'number') {
		map.pathHistory = []
		return
	}

	// Walk the route the user actually drew with their cursor when it matches the
	// chosen destination. If the click somehow arrives without a matching history
	// (e.g. touch input, or the action came from the post-move menu), pathfind it.
	const concealed = concealedEnemyTiles(map, unit.team)
	const userPath = map.pathHistory
	const plannedRoute =
		userPath &&
		userPath.length > 1 &&
		userPath[0] === tile &&
		userPath[userPath.length - 1] === destination
			? userPath.slice()
			: pathFinder(map, unit, tile, destination, concealed)
	map.pathHistory = []

	const referee = currentReferee()
	if (referee) return void moveAsRuled(map, unit, plannedRoute, destination, referee, callback)

	// In fog / against stealth the planned route can run through an enemy the player
	// couldn't see. Stop on the last clear tile: the unit walks into the ambush,
	// halts, and its turn ends — no post-move menu, and any queued attack is aborted.
	const { route, collided, blocked } = truncateRouteAtCollision(map, plannedRoute, unit.team)
	const finalTile = route.length > 0 ? route[route.length - 1] : destination

	// Collided before taking a single step (a concealed enemy sits adjacent): the
	// unit forfeits its move in place. The wait carries the tile it ran into so
	// every board — this one included — plays the blocked lunge; otherwise the
	// player clicks a destination and simply nothing happens.
	if (collided && finalTile === tile) {
		const waitAction: SerializedAction = { kind: 'wait', tile }
		if (blocked !== undefined) waitAction.blocked = blocked
		commit(map, waitAction)
		if (blocked !== undefined) void animateBlocked(map, unit, tile, blocked)
		return
	}

	// Hold our side's sight as it stands right now, before the unit leaves. Until
	// the post-move menu resolves, fog and the attack list are judged from here, so
	// stepping up beside an enemy in the dark can't unveil and shoot it in one go.
	freezeSight(map, unit.team)
	// Relay the move to opponents at the START of our slide so they animate it
	// concurrently instead of only after our walk finishes. The authoritative state
	// is applied locally when the slide ends; the relayed action is deduped when its
	// own echo returns (see GameSocket.locallyEmitted).
	// Relay the route the unit ACTUALLY walked, not just its endpoints. The player
	// picked this line deliberately — around a suspected ambush, off a threatened
	// tile — and every other client used to re-derive its own route from from/to,
	// landing on whichever equal-cost line `pathFinder` settled first. Two boards
	// then showed the same tank taking two different roads.
	// A collision also relays the tile the unit ran into (`blocked`), so the other
	// boards play the same lunge this one does — see `animateBlocked`.
	const moveAction: Extract<SerializedAction, { kind: 'move' }> = {
		kind: 'move',
		from: tile,
		to: finalTile,
	}
	if (route.length > 1) moveAction.path = route.slice()
	if (blocked !== undefined) moveAction.blocked = blocked
	emitOutgoingAction(moveAction)
	walk(map, unit, moveAction, route, callback)
}

/**
 * The same move when only the server knows what stands in the dark: ask first, then walk
 * as far as the answer says. The board stays busy meanwhile, so nothing else can start.
 */
const moveAsRuled = async (
	map: MapObject,
	unit: UnitObject,
	route: number[],
	destination: number,
	referee: Referee,
	callback?: VoidFunction
) => {
	const tile = route[0]
	freezeSight(map, unit.team)
	beginAnimationBeat()
	try {
		emitOutgoingAction({ kind: 'move', from: tile, to: destination, path: route })
		const action = await referee.ruling()
		if (map.layers.units[tile] !== unit || (action?.kind !== 'move' && action?.kind !== 'wait')) {
			releaseSight()
			return
		}
		if (action.kind === 'move') {
			walk(map, unit, action, action.path ?? [tile, action.to], callback)
			return
		}
		applyAction(map, action, { live: true })
		releaseSight()
		if (action.blocked !== undefined) void animateBlocked(map, unit, tile, action.blocked)
	} finally {
		endAnimationBeat()
	}
}

const walk = (
	map: MapObject,
	unit: UnitObject,
	moveAction: Extract<SerializedAction, { kind: 'move' }>,
	route: number[],
	callback?: VoidFunction
) => {
	const { from: tile, to: finalTile, blocked } = moveAction
	map.layers.units[tile] = null
	// Footsteps roll *with* the walk, not after it: voice the movement sfx as the
	// slide starts.
	playActionSfx('move', unit)
	animateRoute(map, unit, tile, finalTile, route).then(() => {
		map.layers.units[tile] = unit
		// A stealth unit that slipped through an enemy jammer's radar mid-route is
		// logged so the watching CPU "remembers" a cloaked threat is about.
		recordStealthPassthrough(map, route, unit)
		applyAction(map, moveAction, { live: true, suppressSfxActions: ['move'] })
		// Walked into a concealed enemy mid-route: turn over, skip menu / callback.
		// The unit bumps the tile it hit so the halt reads as an ambush, not a stroll.
		// No decision left to make, so the held pre-move sight lifts here.
		if (blocked !== undefined) {
			releaseSight()
			void animateBlocked(map, unit, finalTile, blocked)
			return
		}
		if (callback) {
			callback()
		} else {
			openPostMoveMenu(map, finalTile, unit)
		}
	})
}

const openPostMoveMenu = (map: MapObject, tile: number, unit: UnitObject) => {
	const items = computeAvailableActions({ map, tile, unit, moved: true })
	// `wait` is always offered last, so a single item means it's the only choice —
	// skip the menu entirely and commit the wait so the unit just finishes in place.
	if (items.length === 1 && items[0].id === 'wait') {
		commit(map, { kind: 'wait', tile })
		return
	}
	openActionMenu(tile, unit.team, items)
}

const attack: Interactor = ({ map, tile, choice }) => {
	const attacker = map.layers.units[tile]
	// `choice === undefined` rather than `!choice` — tile index 0 is a valid target
	// reference, and `!0` would drop an attack resolved against the corner tile.
	if (!attacker || choice === undefined) {
		map.pathHistory = []
		return
	}

	const destination = findActionAtTile(generateActionsList(map, tile, attacker), choice)?.tile
	if (destination === undefined) {
		map.pathHistory = []
		return
	}
	const target = map.layers.units[destination]
	if (!target) {
		map.pathHistory = []
		return
	}

	// Honor the player's hovered approach when it lands on a walkable tile that's
	// already adjacent to the target. That lets them dictate which side of the
	// target the attacker ends up on, instead of inheriting the BFS tie-break.
	const isMelee = unitData[attacker.type].range[0] === 1
	const userPath = map.pathHistory
	const userEnd = userPath && userPath.length ? userPath[userPath.length - 1] : null
	const userPathUsable =
		isMelee &&
		userPath &&
		userPath.length >= 1 &&
		userPath[0] === tile &&
		userEnd !== null &&
		tilesAreAdjacent(map, userEnd, destination) &&
		(userEnd === tile || !map.layers.units[userEnd])

	const path = userPathUsable
		? userPath!.slice()
		: pathFinder(map, attacker, tile, destination, concealedEnemyTiles(map, attacker.team))
	const movementEndTile = path[path.length - 1] ?? tile

	if (path.length > 1) {
		// move() reads map.pathHistory to walk the exact route — make sure it sees
		// the path we just committed to, not a stale (or absent) history.
		map.pathHistory = path
		move({
			map,
			tile,
			choice: movementEndTile,
			callback: () => performAttack(map, movementEndTile, destination),
		})
	} else {
		map.pathHistory = []
		performAttack(map, movementEndTile, destination)
	}
}

const performAttack = (map: MapObject, attackerTile: number, targetTile: number) => {
	const attacker = map.layers.units[attackerTile]
	const target = map.layers.units[targetTile]
	if (!attacker || !target) {
		releaseSight()
		return
	}
	// Relay the attack to opponents at the START of our choreography so they animate
	// their copy concurrently, rather than waiting out our full swing + counter and
	// only then starting theirs. State is applied locally at the end of the sequence;
	// the relayed action is deduped when its echo returns.
	emitOutgoingAction({ kind: 'attack', from: attackerTile, to: targetTile })
	// The sequencer plays attack → (target bar / explosion) → counter → (attacker
	// bar / explosion), applying the authoritative result at the end.
	// The strike settles the unit's post-move decision: once the result is applied,
	// let the fog catch up to where it now stands (see `frozenSight`).
	void animateAttackSequence(map, attackerTile, targetTile, (action, opts) =>
		applyAction(map, action, { live: true, ...opts })
	).then(releaseSight, releaseSight)
}

const selectAttackTarget: Interactor = ({ map, tile }) => {
	const source = get(interactionSource)
	if (source === null) return
	const attacker = map.layers.units[source]
	if (!attacker) return

	// Only a highlighted target commits the strike — clicking anywhere else cancels
	// the attack prompt and frees the unit/selection, matching the land and build
	// flows. Previously this returned early WITHOUT resetting, leaving the red target
	// highlights painted and the state stuck on `selectAttackTarget`: every off-target
	// click was swallowed, so the player could neither attack nor click away — a hard
	// softlock until the turn ended.
	const valid = generateAttackList(map, source, attacker).includes(tile)

	interactionSource.set(null)
	interactionState.set('select')
	highlightActionsList(map, [])
	map.pathHistory = []

	// Backing out of the attack prompt after a move idles the unit where it stands
	// (its tile was marked acted by the move), so its decision is over: drop any
	// pre-move sight freeze and let the fog update.
	if (!valid) {
		releaseSight()
		return
	}

	performAttack(map, source, tile)
}

// Stationary actions a unit can take without moving (everything except the
// move-derived attack and the always-present wait). When the player re-clicks a
// selected unit, the menu only pops if one of these is genuinely available — so
// plain combat units still deselect on a second click as before.
const IN_PLACE_ACTION_IDS = new Set<ActionMenuItemId>([
	'mine',
	'build',
	'repair',
	'transport',
	'ship_out',
	'air_lift',
	'land',
])

const maybeOpenInPlaceMenu = (map: MapObject, tile: number, unit: UnitObject) => {
	const items = computeAvailableActions({ map, tile, unit, moved: false })
	if (!items.some((item) => IN_PLACE_ACTION_IDS.has(item.id))) return
	openActionMenu(tile, unit.team, items, false)
}

// Pending directional build: which builder, for which team, and what it's making.
// Set by `beginBuildPlacement` (after the player picks a unit in the build menu)
// and consumed by the `selectBuildTile` interaction when they click a direction.
type PendingBuild = { builderTile: number; team: number; unitType: number }
let pendingBuild: PendingBuild | null = null

// Direction arrow (`route` segment state 3 = arrowhead) oriented from the builder
// toward each candidate tile. rotate: 0=E, 1=S, 2=W, 3=N (canvas rotates CW).
const buildArrowRotate = (map: MapObject, builderTile: number, tile: number): number => {
	if (tile === builderTile + 1) return 0
	if (tile === builderTile + map.cols) return 1
	if (tile === builderTile - 1) return 2
	return 3
}

const clearBuildPlacement = (map: MapObject) => {
	pendingBuild = null
	interactionState.set('select')
	highlightActionsList(map, [])
	map.route = []
	map.pathHistory = []
}

// Paint the cardinal-direction picker for a unit the player chose in the build
// menu: a green highlight + outward arrow on every adjacent tile the unit can
// legally stand on. Returns false (and does nothing) when there's nowhere valid
// to deploy, so the caller can tell the player instead of silently no-op'ing.
export const beginBuildPlacement = (
	map: MapObject,
	builderTile: number,
	team: number,
	unitType: number
): boolean => {
	if (isSyncLocked()) return false
	const valid = buildableAdjacentTiles(map, builderTile, unitType)
	if (valid.length === 0) return false

	pendingBuild = { builderTile, team, unitType }
	interactionSource.set(builderTile)
	interactionState.set('selectBuildTile')
	highlightActionsList(
		map,
		valid.map((tile): TileHighlight => ({ tile, type: 0, tip: 0 }))
	)
	map.route = new Array(map.cols * map.rows)
	for (const tile of valid) {
		map.route[tile] = { state: 3, rotate: buildArrowRotate(map, builderTile, tile), index: 0 }
	}
	return true
}

const selectBuildTile: Interactor = ({ map, tile }) => {
	const pending = pendingBuild
	interactionSource.set(null)
	if (!pending) {
		clearBuildPlacement(map)
		return
	}

	const valid = buildableAdjacentTiles(map, pending.builderTile, pending.unitType)
	clearBuildPlacement(map)

	// Clicking anything that isn't a highlighted direction cancels the build and
	// frees the builder to act again (mirrors the attack-target / land flows).
	if (!valid.includes(tile)) return

	// Pre-flight against the board, THEN commit: `commit` relays, so a build that
	// would fail must never be sent (it would no-op on the opponent's client while
	// this one showed nothing either).
	const resolved = resolveAdjacentBuild(map, pending.builderTile, pending.unitType, tile)
	if (!resolved.ok) {
		if (resolved.reason === 'no-space') addToast('No space to deploy unit', 'warn')
		return
	}
	// Routed through `commit` like every other action rather than calling
	// `buildAdjacent` directly: that direct call applied the build locally and
	// nothing else, so online the deployed unit never reached the opponent's board
	// (and stealth memory / win conditions were skipped). `applyAction` fires the
	// build chime and the "Built" stat on the live path, so neither is done here.
	commit(map, {
		kind: 'build-adjacent',
		builder: pending.builderTile,
		unitType: pending.unitType,
		destination: tile,
	})
}

/**
 * Roll a unit out of a factory (the build menu's commit). Goes through `commit`
 * so the build applies, sounds, counts toward stats, feeds the CPU's stealth
 * memory, re-checks win conditions AND relays to an online opponent — a bare
 * `spawnBuiltUnit` did only the first of those, so online factory builds never
 * reached the other client and quietly desynced the match. Returns false (having
 * done nothing) when the factory has no legal tile to deploy onto.
 */
export const commitFactoryBuild = (
	map: MapObject,
	buildingTile: number,
	unitType: number
): boolean => {
	if (isSyncLocked()) return false
	if (!canDeployFromFactory(map, buildingTile, unitType)) return false
	commit(map, { kind: 'build', building: buildingTile, unitType })
	return true
}

/**
 * True while `team` is still a live participant — present in the engine's roster
 * and not already eliminated. What "can this side still act (or quit)" means.
 */
export const teamStillPlaying = (team: number, state = get(gameState)): boolean => {
	if (state.phase !== 'playing') return false
	const player = state.players.find((p) => p.team === team)
	return !!player && !player.hasLost
}

// Forfeit the match for `team`. Routed through `commit` like any other action so
// it applies locally (and fires its match-end flow) and relays to an online
// opponent. Safe in single-player too — the local interactor just applies it.
//
// A side that is already out cannot resign again. On a two-side board the first
// forfeit ends the match, so `phase` alone caught this; from three sides up the
// game continues without the quitter and their client sits on a live board as a
// spectator — with the give-up/exit paths still wired. Match 19 recorded a second
// `{surrender, team: 2}` 640 events after the first, which lands harmlessly on an
// already-lost team but is noise in the log the replay has to step through.
//
// A sync-locked client is exempt, for the same reason `commit` exempts it:
// quitting must always be possible, and a board that has diverged from the room
// is the last one whose "you are already out" is worth trusting. The relay
// refuses a genuinely duplicate forfeit server-side anyway.
export const surrender = (map: MapObject, team: number): void => {
	if (!isSyncLocked() && !teamStillPlaying(team)) return
	commit(map, { kind: 'surrender', team })
}

const hud: Interactor = () => {}

const actionsDecision = {
	select,
	choice,
	preview,
	move,
	attack,
	selectAttackTarget,
	selectBuildTile,
	hud,
} as const

const actionType = [move, attack] as const

export const performMenuAction = (map: MapObject, actionId: ActionMenuItemId): void => {
	if (isSyncLocked()) return
	const menu = get(actionMenuState)
	if (!menu.open || menu.unitTile === null) return
	const tile = menu.unitTile
	const unit = map.layers.units[tile]
	if (!unit) {
		closeActionMenu()
		return
	}

	switch (actionId) {
		case 'wait': {
			closeActionMenu()
			commit(map, { kind: 'wait', tile })
			return
		}
		case 'attack': {
			closeActionMenu()
			interactionSource.set(tile)
			interactionState.set('selectAttackTarget')
			const targets = generateAttackList(map, tile, unit)
			highlightActionsList(
				map,
				targets.map((t): TileHighlight => ({ tile: t, type: 1, tip: 1 }))
			)
			return
		}
		case 'mine': {
			closeActionMenu()
			commit(map, { kind: 'mine', tile })
			return
		}
		case 'build': {
			closeActionMenu()
			openBuildMenu(tile, unit.team, 'builder')
			return
		}
		case 'repair': {
			closeActionMenu()
			// Snapshot health before the heal so the bar can ease up to its new value
			// (same ease-out the combat bars use) rather than snapping.
			const before = unit.health ?? unitData[unit.type]?.health ?? 0
			commit(map, { kind: 'repair', tile })
			const healed = map.layers.units[tile]
			if (healed === unit) {
				void animateHealthBar(unit, before, unit.health ?? before)
			}
			return
		}
		case 'transport': {
			closeActionMenu()
			const transports = findFriendlyTransporters(map, tile, unit.team)
			const transport = transports[0]
			if (typeof transport !== 'number') return
			commit(map, { kind: 'transport-load', transport, passenger: tile })
			return
		}
		case 'ship_out': {
			closeActionMenu()
			// A unit that ships out *without* moving keeps its turn: the fresh Leviathan
			// can still sail this turn, so we don't end it. The transform happens in
			// place, so the new unit inherits the tile's acted state — already set if the
			// unit reached here by moving (post-move menu), still clear if it didn't.
			// Goes through `commit` like every other action so the transform is relayed:
			// applied directly, an online opponent never saw the Leviathan and their
			// board kept the tank until the next resync.
			commit(map, { kind: 'ship-out', tile })
			return
		}
		case 'air_lift': {
			closeActionMenu()
			// Same rule as ship_out: a commando that paraglides without moving may still
			// fly the new Transporter this turn. In-place transform inherits the tile's
			// acted state, so there's nothing to mark.
			commit(map, { kind: 'air-lift', tile })
			return
		}
		case 'land': {
			closeActionMenu()
			// Paragliders and sea transports always disembark onto their own tile — there's
			// no destination to choose, so commit the unload straight away. landUnload
			// re-checks that the tile is a legal drop for the carried unit.
			commit(map, { kind: 'transport-unload', transport: tile, tile })
			return
		}
	}
}

// Dismiss the post-move menu to "peek" at the board. The unit has already moved
// (the move committed before the menu opened), but we deliberately do NOT resolve
// it as a wait — the player is just looking around, and a tap re-summons the menu
// (see `reopenMenuFromPeek`) so they can still attack/capture/etc. This replaces
// the old "closing the menu silently waits the unit", which destroyed the choice.
export const peekMenu = (): void => {
	peekActionMenu()
}

// A tap while peeking brings the menu back for the same unit. Items are recomputed
// from the live board (cheap, and robust if anything shifted) and the menu reopens
// anchored to the unit again. Returns whether a peek was actually pending — the
// caller (the board's click handler) uses that to decide between re-summoning the
// menu and running a normal tile selection.
export const reopenMenuFromPeek = (map: MapObject): boolean => {
	if (isSyncLocked()) return false
	const menu = get(actionMenuState)
	if (!menu.peeking || menu.unitTile === null) return false
	const tile = menu.unitTile
	const unit = map.layers.units[tile]
	if (!unit) {
		closeActionMenu()
		return false
	}
	openActionMenu(tile, unit.team, computeAvailableActions({ map, tile, unit, moved: true }))
	return true
}

// Act-in-place (double-click): open a unit's action menu anchored to where it
// already stands, WITHOUT moving it first. Mirrors the post-move menu but with
// `moved: false`, so a stationary attack (including indirect fire, which forfeits
// its shot after moving), capture, build, etc. are all offered from the unit's
// current tile. Any in-progress selection highlight is cleared first.
//
// Returns false — so the caller leaves the unit selected for a normal move —
// unless the unit has a genuine stationary action to offer. Opening a menu whose
// only entry is `wait` (a plain unit with nowhere to capture/build/repair) is
// worse than useless: its full-screen backdrop swallows the player's next click,
// so they can't pick a move destination and the unit appears soft-locked on its
// tile. This bites hardest on a unit standing on its own Warfactory, the very
// case the player most wants to move off of.
export const openInPlaceMenu = (map: MapObject, tile: number): boolean => {
	if (isSyncLocked()) return false
	const unit = map.layers.units[tile]
	if (!unit) return false
	if (!canSelectUnit(unit, tile)) return false
	const items = computeAvailableActions({ map, tile, unit, moved: false })
	if (!items.some((item) => IN_PLACE_ACTION_IDS.has(item.id))) return false
	interactionSource.set(null)
	interactionState.set('select')
	highlightActionsList(map, [])
	map.route = []
	map.pathHistory = []
	openActionMenu(tile, unit.team, items, false)
	return true
}

// Cancel an in-place (not-yet-moved) action menu: close the panel and drop the
// selection entirely. Because nothing was committed, the unit is NOT idled — it
// stays free to act again this turn. The in-place menu always opens from a clean
// `select` state with no highlights/route, so closing the menu is all that's
// needed to fully deselect. (Contrast `peekMenu`, which keeps a moved unit's
// pending choice alive.)
export const cancelMenu = (): void => {
	closeActionMenu()
}

// Wipe every transient interaction + menu state. Called on each turn handoff so a
// selection, open/peeked menu, or stale move-highlight from the previous turn
// never bleeds into the next one. Without this, ending a turn mid-selection left
// `interactionState` stuck on `choice`/`preview` with a stale `interactionSource`,
// so the next turn's first board clicks were routed as moves/attacks for a unit
// the player wasn't pointing at — the board showed leftover green move tiles that
// couldn't actually be commanded.
export const resetInteraction = (map: MapObject): void => {
	interactionSource.set(null)
	interactionState.set('select')
	highlightActionsList(map, [])
	map.route = []
	map.pathHistory = []
	closeActionMenu()
	closeBuildMenu()
}
