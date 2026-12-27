import { get } from 'svelte/store'
import { deriveFromHash } from '#lib/Map/Editor/mapExporter.ts'
import { gameState, initGameStateFromMap } from '#lib/Engine/gameState.ts'
import { startBoardScript, type ScriptWatch } from '#lib/Campaign/boardScript.ts'
import { withMatchSeed } from '#lib/Engine/matchSeed.ts'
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
	/** The log can't settle it: a scripted map whose seed isn't known. */
	| { status: 'unverifiable' }

/**
 * Run `fn` on the room's board as the match opened, private to one synchronous replay.
 * Null for a scripted map without a seed: what its script does can't be known.
 */
export const onOpenBoard = <T>(
	mapHash: string,
	seed: number | null,
	fn: (map: MapObject) => T
): T | null => {
	const start = deriveFromHash(mapHash)
	if (seed === null && start.script?.trim()) return null
	const board = {
		map: { ...start, layers: structuredClone(start.layers) } as MapObject,
		state: get(gameState),
		smoke: new Map<number, number>(),
	}
	return withMatchSeed(seed ?? 0, () => withSimulated(board, fn))
}

/**
 * Plays logged actions onto `map`, answering whether the rules allow each one.
 * An action that breaks them is still applied when it can be: it is in the log, so
 * it is on both players' boards.
 */
export const createReplay = (
	map: MapObject,
	{
		watch,
		apply = applySimulated,
	}: { watch?: ScriptWatch; apply?: (map: MapObject, action: SerializedAction) => void } = {}
) => {
	const cleared = new Set<number>()
	const ledger = newTurnLedger()
	const clearDefeated = () => {
		if (get(gameState).phase === 'gameOver') return
		for (const player of get(gameState).players) {
			if (!player.hasLost || cleared.has(player.team)) continue
			cleared.add(player.team)
			resolveTeamDefeat(map, player.team)
		}
	}

	initGameStateFromMap(map)
	startBoardScript(map, { watch })
	clearDefeated()

	return ({ action, team, cpu }: LoggedAction): boolean => {
		if (!isOnBoard(map, action)) return false
		const onTurn = get(gameState).currentTeam
		let legal: boolean
		try {
			legal =
				(action.kind === 'surrender' || (team ?? onTurn) === onTurn) &&
				isLegalAction(map, action, ledger, cpu)
			apply(map, action)
			noteApplied(map, action, ledger)
		} catch {
			return false
		}
		clearDefeated()
		return legal
	}
}

export const judgeMatch = (
	mapHash: string,
	log: readonly LoggedAction[],
	seed: number | null = null
): MatchVerdict =>
	onOpenBoard(mapHash, seed, (map): MatchVerdict => {
		const play = createReplay(map)
		const offenders = new Set<number>()
		for (const entry of log) {
			if (get(gameState).phase === 'gameOver') break
			const onTurn = get(gameState).currentTeam
			if (!play(entry)) offenders.add(entry.team ?? onTurn)
		}
		const { phase, winner } = get(gameState)
		return phase === 'gameOver'
			? { status: 'decided', winner: winner ?? null, offenders }
			: { status: 'undecided' }
	}) ?? { status: 'unverifiable' }

export type TurnCheck =
	/** `nextTeam`: who the engine says plays after the run, null once the match is over. */
	| { status: 'legal'; nextTeam: number | null }
	| { status: 'illegal'; index: number }
	/** Nothing to judge it by: a scripted map without its seed, or a log that disagrees about whose turn it is. */
	| { status: 'unknown' }

/** Would the rules allow `run` as the next thing to happen in this room? */
export const checkTurn = (
	mapHash: string,
	log: readonly LoggedAction[],
	run: readonly LoggedAction[],
	seed: number | null = null
): TurnCheck =>
	onOpenBoard(mapHash, seed, (map): TurnCheck => {
		const play = createReplay(map)
		const isOver = () => get(gameState).phase === 'gameOver'
		for (const entry of log) {
			if (isOver()) break
			play(entry)
		}
		if (isOver()) return { status: 'legal', nextTeam: null }
		if (run[0]?.team !== get(gameState).currentTeam) return { status: 'unknown' }
		for (const [index, entry] of run.entries()) {
			if (!play(entry)) return { status: 'illegal', index }
			if (isOver()) return { status: 'legal', nextTeam: null }
		}
		return { status: 'legal', nextTeam: get(gameState).currentTeam }
	}) ?? { status: 'unknown' }

/**
 * Where in a finished log the rules were broken, or null for a map that can't be
 * replayed. `describe` reads the board as it stood before each action.
 */
export const illegalActions = (
	mapHash: string,
	log: readonly LoggedAction[],
	seed: number | null = null,
	describe: (map: MapObject, entry: LoggedAction) => string = () => ''
): { index: number; why: string }[] | null =>
	onOpenBoard(mapHash, seed, (map) => {
		const play = createReplay(map)
		const found: { index: number; why: string }[] = []
		for (const [index, entry] of log.entries()) {
			if (get(gameState).phase === 'gameOver') break
			const why = describe(map, entry)
			if (!play(entry)) found.push({ index, why })
		}
		return found
	})

/**
 * Whether the ladder may move on this verdict. A side that broke the rules can't
 * gain from it, but its loss still counts, or breaking them would be the way out
 * of a lost game.
 */
export const isRateable = (verdict: MatchVerdict): boolean =>
	verdict.status === 'decided' &&
	(verdict.winner === null ? verdict.offenders.size === 0 : !verdict.offenders.has(verdict.winner))
