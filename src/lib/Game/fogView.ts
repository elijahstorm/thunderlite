import type { CutsceneEvent } from '#lib/Campaign/cutsceneTypes.ts'
import type { GamePhase, Player } from '#lib/Engine/gameState.ts'

/**
 * What the server sends in a fog match: the board as one side can see it, never the
 * moves behind it. Shared by the server that makes these and the browser that shows them.
 */

export type FogBoard = {
	units: (UnitObject | null)[]
	buildings: (BuildingObject | null)[]
	ground: GroundObject[]
	sky: (SkyObject | null)[]
}

export type FogMatch = {
	players: Player[]
	currentTeam: number
	turnNumber: number
	acted: number[]
	phase: GamePhase
	winner: number | null
	fog: boolean
	smoke: [tile: number, turns: number][]
	/** Reinforcements this side is about to get. */
	spawns: SpawnTelegraph[]
}

export type FogView = { board: FogBoard; match: FogMatch }

type Cells<T> = [tile: number, value: T][]
export type FogPatch = {
	units?: Cells<UnitObject | null>
	buildings?: Cells<BuildingObject | null>
	ground?: Cells<GroundObject>
	sky?: Cells<SkyObject | null>
	match: FogMatch
}

/** What there was to watch. */
export type FogPlay =
	/** The stretches of a walk this side could see. `blocked`: the tile it ran into. */
	| { kind: 'walk'; unit: UnitObject; stretches: number[][]; blocked?: number }
	| { kind: 'attack'; from: number; to: number }
	/** Units seen to be lost some other way. */
	| { kind: 'blasts'; tiles: number[] }

export type FogEvent = {
	id: number
	/** The event this one follows. A browser that isn't there yet has missed something. */
	after: number
	/** The viewer's own move: their board has already played it. */
	mine?: boolean
	/** Everything, for a browser starting from nothing. */
	view?: FogView
	patch?: FogPatch
	play?: FogPlay
	show?: CutsceneEvent[][]
}

const LAYERS = ['units', 'buildings', 'ground', 'sky'] as const

const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b)

export const patchBetween = (before: FogView, after: FogView): FogPatch => {
	const patch: Record<string, unknown> = { match: after.match }
	for (const layer of LAYERS) {
		const cells = after.board[layer].flatMap((value, tile) =>
			same(before.board[layer][tile], value) ? [] : [[tile, value]]
		)
		if (cells.length) patch[layer] = cells
	}
	return patch as FogPatch
}

export const patched = (view: FogView, patch: FogPatch): FogView => {
	const board = { ...view.board }
	for (const layer of LAYERS) {
		const cells = patch[layer]
		if (!cells) continue
		const next = [...board[layer]] as unknown[]
		for (const [tile, value] of cells) next[tile] = value
		;(board as Record<string, unknown>)[layer] = next
	}
	return { board, match: patch.match }
}
