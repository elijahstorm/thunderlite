import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'

/**
 * Whether the queued actions are ready to go to the room's log. In a live room
 * the run is the turn: it leaves at the handover (or at the size cap), as one
 * request the server stores as one row. A turn that ENDS the match has no
 * handover, so game over sends it too; without that the winning move never
 * reached the log and the server had no way to see who won. Async rooms relay
 * each action at once: the opponent is offline and a closed tab must not lose a
 * move there.
 */
export const isRunReady = (
	queued: readonly SerializedAction[],
	room: { asyncGame: boolean; matchOver: boolean; maxBatch: number }
): boolean => {
	if (queued.length === 0) return false
	if (room.asyncGame || room.matchOver) return true
	if (queued.length >= room.maxBatch) return true
	return queued.some((action) => action.kind === 'end-turn' || action.kind === 'surrender')
}
