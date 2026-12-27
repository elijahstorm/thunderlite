import { get } from 'svelte/store'
import { deriveFromHash } from '#lib/Map/Editor/mapExporter.ts'
import { gameState, initGameStateFromMap } from '#lib/Engine/gameState.ts'
import { applySimulated, withSimulated } from '#lib/Engine/cpuAi/sim.ts'
import { resolveTeamDefeat } from '#lib/Engine/defeat.ts'
import { isLegalAction, isOnBoard, newTurnLedger, noteApplied } from '#lib/Engine/legality.ts'
import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'

/**
 * matchVerdict: who won, worked out by replaying the room's own event log through
 * the engine instead of asking a player.
 *
 * Synchronous on purpose. The engine keeps its state in module-wide stores and the
 * replay shadows them (see shadowStore.ts), so an `await` in here would let two
 * requests on one server instance read each other's match.
 */

/** One logged action and the seat it was recorded under. */
export type LoggedAction = { action: SerializedAction; team: number | null; cpu?: boolean }

export type MatchVerdict =
	/** `offenders`: teams with an action in the log that the rules don't allow. */
	| { status: 'decided'; winner: number | null; offenders: ReadonlySet<number> }
	/** The log stops before anyone has won. */
	| { status: 'undecided' }
	/** The log can't settle it: a scripted map changes the board without logging it. */
	| { status: 'unverifiable' }

/** The room's board as the match opened, private to one synchronous replay. */
const openBoard = (mapHash: string) => {
	const start = deriveFromHash(mapHash)
	if (start.script?.trim()) return null
	return {
		map: { ...start, layers: structuredClone(start.layers) } as MapObject,
		state: get(gameState),
		smoke: new Map<number, number>(),
	}
}

/**
 * Plays logged actions onto `map`, answering whether the rules allow each one.
 * An action that breaks them is still applied when it can be: it is in the log, so
 * it is on both players' boards.
 */
const createReplay = (map: MapObject) => {
	initGameStateFromMap(map)
	const cleared = new Set<number>()
	const ledger = newTurnLedger()

	return ({ action, team, cpu }: LoggedAction): boolean => {
		if (!isOnBoard(map, action)) return false
		const onTurn = get(gameState).currentTeam
		let legal: boolean
		try {
			legal =
				(action.kind === 'surrender' || (team ?? onTurn) === onTurn) &&
				isLegalAction(map, action, ledger, cpu)
			applySimulated(map, action)
			noteApplied(map, action, ledger)
		} catch {
			return false
		}
		if (get(gameState).phase === 'gameOver') return legal
		for (const player of get(gameState).players) {
			if (!player.hasLost || cleared.has(player.team)) continue
			cleared.add(player.team)
			resolveTeamDefeat(map, player.team)
		}
		return legal
	}
}

export const judgeMatch = (mapHash: string, log: readonly LoggedAction[]): MatchVerdict => {
	const board = openBoard(mapHash)
	if (!board) return { status: 'unverifiable' }

	return withSimulated(board, (map): MatchVerdict => {
		const play = createReplay(map)
		const offenders = new Set<number>()
		for (const entry of log) {
			const onTurn = get(gameState).currentTeam
			if (!play(entry)) offenders.add(entry.team ?? onTurn)
			const { phase, winner } = get(gameState)
			if (phase === 'gameOver') return { status: 'decided', winner: winner ?? null, offenders }
		}
		return { status: 'undecided' }
	})
}

export type TurnCheck =
	/** `nextTeam`: who the engine says plays after the run, null once the match is over. */
	| { status: 'legal'; nextTeam: number | null }
	| { status: 'illegal'; index: number }
	/** Nothing to judge it by: a scripted map, or a log that disagrees about whose turn it is. */
	| { status: 'unknown' }

/** Would the rules allow `run` as the next thing to happen in this room? */
export const checkTurn = (
	mapHash: string,
	log: readonly LoggedAction[],
	run: readonly LoggedAction[]
): TurnCheck => {
	const board = openBoard(mapHash)
	if (!board) return { status: 'unknown' }

	return withSimulated(board, (map): TurnCheck => {
		const play = createReplay(map)
		const isOver = () => get(gameState).phase === 'gameOver'
		for (const entry of log) {
			play(entry)
			if (isOver()) return { status: 'legal', nextTeam: null }
		}
		if (run[0]?.team !== get(gameState).currentTeam) return { status: 'unknown' }
		for (const [index, entry] of run.entries()) {
			if (!play(entry)) return { status: 'illegal', index }
			if (isOver()) return { status: 'legal', nextTeam: null }
		}
		return { status: 'legal', nextTeam: get(gameState).currentTeam }
	})
}

/**
 * Where in a finished log the rules were broken, or null for a map that can't be
 * replayed. `describe` reads the board as it stood before each action.
 */
export const illegalActions = (
	mapHash: string,
	log: readonly LoggedAction[],
	describe: (map: MapObject, entry: LoggedAction) => string = () => ''
): { index: number; why: string }[] | null => {
	const board = openBoard(mapHash)
	if (!board) return null
	return withSimulated(board, (map) => {
		const play = createReplay(map)
		const found: { index: number; why: string }[] = []
		for (const [index, entry] of log.entries()) {
			const why = describe(map, entry)
			if (!play(entry)) found.push({ index, why })
			if (get(gameState).phase === 'gameOver') break
		}
		return found
	})
}

/**
 * Whether the ladder may move on this verdict. A side that broke the rules can't
 * gain from it, but its loss still counts, or breaking them would be the way out
 * of a lost game.
 */
export const isRateable = (verdict: MatchVerdict): boolean =>
	verdict.status === 'decided' &&
	(verdict.winner === null ? verdict.offenders.size === 0 : !verdict.offenders.has(verdict.winner))
