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

export const judgeMatch = (mapHash: string, log: readonly LoggedAction[]): MatchVerdict => {
	const start = deriveFromHash(mapHash)
	if (start.script?.trim()) return { status: 'unverifiable' }
	const board = {
		map: { ...start, layers: structuredClone(start.layers) } as MapObject,
		state: get(gameState),
		smoke: new Map<number, number>(),
	}

	return withSimulated(board, (map): MatchVerdict => {
		initGameStateFromMap(map)
		const offenders = new Set<number>()
		const cleared = new Set<number>()
		const ledger = newTurnLedger()

		for (const { action, team, cpu } of log) {
			const onTurn = get(gameState).currentTeam
			const actor = team ?? onTurn
			if (!isOnBoard(map, action)) {
				offenders.add(actor)
				continue
			}
			// The action is still applied: both players' boards did, and the winner has
			// to be the one they saw.
			try {
				if (action.kind !== 'surrender' && actor !== onTurn) offenders.add(actor)
				else if (!isLegalAction(map, action, ledger, cpu)) offenders.add(actor)
				applySimulated(map, action)
				noteApplied(map, action, ledger)
			} catch {
				offenders.add(actor)
			}

			const state = get(gameState)
			if (state.phase === 'gameOver') {
				return { status: 'decided', winner: state.winner ?? null, offenders }
			}
			for (const player of state.players) {
				if (!player.hasLost || cleared.has(player.team)) continue
				cleared.add(player.team)
				resolveTeamDefeat(map, player.team)
			}
		}
		return { status: 'undecided' }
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
