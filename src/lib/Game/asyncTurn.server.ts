import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
import { clampAsyncTimeout } from './asyncConfig'
import { notifyAsyncResignation, notifyAsyncYourTurn } from './asyncNotify.server'
import { gameStore } from './store.server'

type Seats = Awaited<ReturnType<typeof gameStore.roster>>
type Room = Awaited<ReturnType<typeof gameStore.getRoom>>

const clockOf = (room: Room): number | null =>
	room?.turn_deadline == null ? null : Number(room.turn_deadline)

/**
 * The turn clock and the emails an async room owes once `closing` is in the log. Nothing
 * for a live room. Answers the clock as it now stands.
 */
export const settleTurn = async (done: {
	session: string
	room: Room
	seats: Seats
	actor: string
	closing: SerializedAction
	eventId: number
	nextTurn: string | null
	handedTo: { userAuth: string | null } | null
}): Promise<number | null> => {
	const { session, room, seats, actor, closing, eventId } = done
	if (room?.mode !== 'async') return null
	const actorAuth = seats.find((seat) => seat.userSession === actor)?.userAuth ?? null

	if (closing.kind === 'surrender') {
		const settled = await gameStore.settleAsyncAfterSurrender(session, actor, room)
		if (!settled) return clockOf(room)
		if (!settled.gameOver) return clockOf(await gameStore.getRoom(session))
		if (settled.next) {
			await notifyAsyncResignation({
				session,
				eventId,
				resignedUserAuth: actorAuth,
				opponentUserAuth: settled.next.userAuth,
			})
		}
		return null
	}

	if (closing.kind === 'end-turn' && seats.length > 1) {
		const deadline = await gameStore.resetTurnDeadline(session, room, done.nextTurn)
		await notifyAsyncYourTurn({
			session,
			eventId,
			nextUserAuth: done.handedTo?.userAuth ?? null,
			opponentAuth: actorAuth,
			turnTimeoutMs: clampAsyncTimeout(room.turn_timeout_ms),
		})
		return deadline
	}
	return clockOf(room)
}
