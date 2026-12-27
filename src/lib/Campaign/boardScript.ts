import { get } from 'svelte/store'
import { terrainData } from '#lib/GameData/terrain.ts'
import { unitData } from '#lib/GameData/unit.ts'
import { buildingData } from '#lib/GameData/building.ts'
import { skyData } from '#lib/GameData/sky.ts'
import { gameState, refreshControlsFromMap } from '#lib/Engine/gameState.ts'
import { animateExplosion, repaintSignal } from '#lib/Engine/Animator/animator.ts'
import { beginMaterialize } from '#lib/Engine/materialize.ts'
import { invalidateThreatOverlay } from '#lib/Engine/threatOverlay.ts'
import { fogOfWarEnabled } from '#lib/Engine/fogState.ts'
import { applyWinConditions } from '#lib/Engine/winConditions.ts'
import { endTurn } from '#lib/Engine/turnLoop.ts'
import { setTurnHook } from '#lib/Engine/turnHook.ts'
import { conditionHolds } from './campaignRunner'
import { parseCutsceneScript } from './cutsceneScript'
import { resolveRandomSpawn } from './randomSpawn'
import { destroyUnit, hurtUnit, landUnit, reshapeGround } from './scriptEffects'
import { beginScriptedMutation, endScriptedMutation } from './scriptGate'
import type { CutsceneEvent, CutsceneScript } from './cutsceneTypes'

/**
 * boardScript: a map's script for boards that must agree. Everything it does to the
 * board happens at once, inside the action that started the turn, so two browsers, the
 * server and a replay all reach the same position. What is only for show (dialogue,
 * camera, pauses) is handed to the listener to play afterwards.
 *
 * The campaign plays its scripts through `campaignRunner` instead, one beat at a time.
 */

/** A malformed script never bricks a board; it plays as if it had none. */
export const parseMapScript = (source?: string): CutsceneScript | undefined => {
	if (!source?.trim()) return undefined
	try {
		return parseCutsceneScript(source)
	} catch {
		return undefined
	}
}

type Show = (events: CutsceneEvent[]) => void

/** For a board nobody looks at: told of each block that runs, and of each change of sight. */
export type ScriptWatch = {
	show: (events: readonly CutsceneEvent[]) => void
	fog: (on: boolean) => void
}
type Stage = {
	waiting: CutsceneEvent[][]
	listener: Show | null
	/** Up once the board has caught up with the match; dialogue waits for it. */
	open: boolean
	/** The last sight a script set, for a viewer who arrives after it did. */
	fog: boolean | null
	/** The script itself runs on the server. */
	remote?: boolean
}

const stages = new WeakMap<object, Stage>()

let quiet = false

const quietly = (apply: () => void): void => {
	const before = quiet
	quiet = true
	try {
		apply()
	} finally {
		quiet = before
	}
}

/**
 * Apply a move from before this viewer arrived. Its script lands without animation,
 * and only what the latest move set off is left to be shown.
 */
export const asPlayedMove = (map: MapObject, apply: () => void): void => {
	const stage = stages.get(map)
	if (stage) stage.waiting = []
	quietly(apply)
}

const flush = (stage: Stage): void => {
	if (!stage.open || !stage.listener) return
	for (const events of stage.waiting.splice(0)) stage.listener(events)
}

const newStage = (): Stage => ({ waiting: [], listener: null, open: false, fog: null })

/** A board whose script runs on the server: `showOn` plays the dialogue it sends. */
export const setRemoteStage = (map: MapObject): void =>
	void stages.set(map, { ...newStage(), remote: true })

export const runsElsewhere = (map: MapObject): boolean => !!stages.get(map)?.remote

export const showOn = (map: MapObject, events: CutsceneEvent[]): void => {
	const stage = stages.get(map)
	if (!stage) return
	stage.waiting.push(events)
	flush(stage)
}

/** The board has caught up with the match: its dialogue can start. */
export const openStage = (map: MapObject): void => {
	const stage = stages.get(map)
	if (!stage) return
	stage.open = true
	flush(stage)
}

const FOR_SHOW: ReadonlySet<CutsceneEvent['kind']> = new Set([
	'talk',
	'speakerColor',
	'camera',
	'highlight',
	'unhighlight',
	'wait',
])

/** The part of a block nobody's position depends on. */
export const showable = (
	events: readonly CutsceneEvent[],
	/** The side watching: the camera won't give away where another side's units land. */
	viewer?: number
): CutsceneEvent[] =>
	events.flatMap((event): CutsceneEvent[] => {
		if (FOR_SHOW.has(event.kind)) return [event]
		if (event.kind !== 'randomSpawn') return []
		if (viewer !== undefined && event.team !== viewer) return []
		const { x, y } = resolveRandomSpawn(event)
		return [{ kind: 'camera', x, y }]
	})

/** Play a board's dialogue as its turns come. Null for a board without a running script. */
export const listenToScript = (map: MapObject, listener: Show): (() => void) | null => {
	const stage = stages.get(map)
	if (!stage) return null
	stage.listener = listener
	if (stage.fog !== null) fogOfWarEnabled.set(stage.fog)
	flush(stage)
	return () => {
		if (stage.listener === listener) stage.listener = null
	}
}

const byName = (table: readonly { name: string }[], name: string): number =>
	table.findIndex((entry) => entry.name === name)

const applyEvent = (map: MapObject, event: CutsceneEvent, live: boolean): void => {
	const onDeath = live ? (tile: number) => void animateExplosion(map, tile) : undefined
	const tile = 'x' in event ? event.y * map.cols + event.x : -1
	if ('x' in event && (event.x >= map.cols || event.y >= map.rows)) return

	switch (event.kind) {
		case 'randomSpawn':
			return applyEvent(map, resolveRandomSpawn(event), live)
		case 'spawn': {
			const type = byName(unitData, event.unit)
			if (type < 0 || !landUnit(map, event.team, type, tile, onDeath)) return
			if (live) {
				beginScriptedMutation()
				beginMaterialize(tile, 'spawn', { onDone: endScriptedMutation })
			}
			applyWinConditions(map)
			return
		}
		case 'kill':
			destroyUnit(map, tile, onDeath)
			applyWinConditions(map)
			return
		case 'hurt':
			return hurtUnit(map, tile, event.health)
		case 'setTerrain': {
			const type = byName(terrainData, event.terrain)
			if (type >= 0 && reshapeGround(map, type, tile, onDeath)) applyWinConditions(map)
			return
		}
		case 'setWeather': {
			const type = byName(skyData, event.weather)
			if (type >= 0) map.layers.sky[tile] = { type, state: 0 }
			return
		}
		case 'clearWeather':
			map.layers.sky[tile] = null
			return
		case 'fog':
			// Sight is the viewer's own, so it isn't set here (see startBoardScript).
			return
		case 'funds':
			gameState.update((s) => ({
				...s,
				players: s.players.map((p) =>
					p.team === event.team ? { ...p, money: Math.max(0, p.money + event.amount) } : p
				),
			}))
			return
		case 'addBuilding': {
			const type = byName(buildingData, event.building)
			if (type < 0) return
			map.layers.buildings[tile] = { type, team: event.team, state: 0 }
			refreshControlsFromMap(map)
			applyWinConditions(map)
			return
		}
		case 'removeBuilding':
			map.layers.buildings[tile] = null
			refreshControlsFromMap(map)
			applyWinConditions(map)
			return
		case 'ownBuilding': {
			const building = map.layers.buildings[tile]
			if (!building) return
			building.team = event.team
			refreshControlsFromMap(map)
			applyWinConditions(map)
			return
		}
		case 'defeat':
			// The first side loses, whoever is looking.
			gameState.update((s) => ({
				...s,
				players: s.players.map((p, i) => (i === 0 ? { ...p, hasLost: true } : p)),
			}))
			applyWinConditions(map)
			return
	}
}

/**
 * Run `map`'s script from here on: its opening now, and each turn's part as the turn
 * starts. Call once the game state is set up for the board and the match seed is in.
 * `live` animates it and drives the viewer's fog.
 */
export const startBoardScript = (
	map: MapObject,
	{ live = false, watch }: { live?: boolean; watch?: ScriptWatch } = {}
): void => {
	setTurnHook(map, null)
	const script = parseMapScript(map.script)
	if (!script) return void stages.delete(map)

	const stage: Stage = stages.get(map) ?? newStage()
	stage.waiting = []
	stage.fog = null
	if (live) stages.set(map, stage)
	const pending = new Set(script.conditions)
	const playing = () => get(gameState).phase === 'playing'

	const run = (events: readonly CutsceneEvent[] | undefined): void => {
		if (!events?.length) return
		for (const event of events) {
			if (!playing()) break
			applyEvent(map, event, live && !quiet)
			if (event.kind === 'fog') watch?.fog(event.on)
			if (live && event.kind === 'fog') fogOfWarEnabled.set((stage.fog = event.on))
		}
		watch?.show(events)
		if (!live) return
		invalidateThreatOverlay()
		repaintSignal.update((n) => n + 1)
		const show = showable(events)
		if (show.length === 0) return
		stage.waiting.push(show)
		flush(stage)
	}

	const enterTurn = (): void => {
		let entered = ''
		while (playing()) {
			const { turnNumber, currentTeam } = get(gameState)
			const key = `${turnNumber}:${currentTeam}`
			if (key === entered) return
			entered = key
			run(script.turns[turnNumber - 1]?.[currentTeam])
			for (const block of script.conditions) {
				if (!playing()) return
				if (!pending.has(block) || !conditionHolds(block.condition, map)) continue
				pending.delete(block)
				run(block.events)
			}
			// The script may have finished off the side it was the turn of.
			const { players } = get(gameState)
			if (playing() && players.find((p) => p.team === currentTeam)?.hasLost) {
				endTurn({ map, silent: !live || quiet })
			}
		}
	}

	quietly(() => {
		run(script.start)
		enterTurn()
	})
	setTurnHook(map, enterTurn)
}
