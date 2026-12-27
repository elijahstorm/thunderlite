import { get } from 'svelte/store'
import { REFUSE_ILLEGAL_MOVES } from '#lib/Game/refusal.ts'
import { gameState } from '#lib/Engine/gameState.ts'
import { isLegalAction, isOnBoard, newTurnLedger, noteApplied } from '#lib/Engine/legality.ts'
import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'

/**
 * Judges what another player's browser says it just did, before it touches this
 * board. The log needs no such check: the server refused anything illegal.
 */
export const createLiveReferee = (seats: {
	/** The side a member commands, or null for someone without one. */
	teamOf: (userSession: string) => number | null
	/** CPU sides, whose moves a human's browser relays. */
	cpuTeams: () => readonly number[]
}) => {
	const ledger = newTurnLedger()

	return {
		allows(map: MapObject, sender: string, action: SerializedAction): boolean {
			if (!REFUSE_ILLEGAL_MOVES) return true
			const team = seats.teamOf(sender)
			if (team === null || !isOnBoard(map, action)) return false
			if (action.kind === 'surrender') return action.team === team
			const { currentTeam, phase } = get(gameState)
			if (phase !== 'playing') return false
			const cpu = seats.cpuTeams().includes(currentTeam)
			if (currentTeam !== team && !cpu) return false
			return isLegalAction(map, action, ledger, cpu)
		},
		/** Tell it about every action another side takes, however it arrived. */
		applied: (map: MapObject, action: SerializedAction): void => noteApplied(map, action, ledger),
	}
}

export type LiveTurn = { key: string; nextIndex: number; gap: boolean; closed: boolean }

/**
 * Whether a frame of turn `key` means its sender threw away the turn we were
 * watching: they reloaded, or the server refused it. Those moves will never be in
 * the log, so a board holding them has to be rebuilt.
 */
export const isTurnAbandoned = (
	watching: LiveTurn | null,
	key: string,
	unconfirmed: number
): boolean => {
	if (!watching || watching.key === key || watching.closed || unconfirmed === 0) return false
	return watching.key.split(':')[0] === key.split(':')[0]
}
