import { error } from '@sveltejs/kit'
import { gameStore, roomSeed } from '#lib/Game/store.server.ts'
import { foggedBoard, roomBoard } from '#lib/Game/roomBoard.server.ts'
import { fogSnapshot } from '#lib/Game/fogMatch.ts'

/**
 * Read-only ingredients for a static board preview: the map hash and the raw
 * action log. The client folds these itself (see `#lib/Engine/asyncPreview.ts`) —
 * this never runs the engine, so it can't affect the match. A match that hides its
 * moves gets the finished picture instead.
 */
export const GET = async ({ params, locals }) => {
	const userSession = locals.session
	if (!userSession) throw error(401, 'User not logged in')

	const session = params.session
	if (!session) throw error(400, 'Missing session')

	const [room, seats] = await Promise.all([gameStore.getRoom(session), gameStore.roster(session)])
	if (!room) throw error(404, 'Game session not found')

	const seat = seats.find((m) => m.userSession === userSession)
	if (!seat) throw error(403, 'Not a member of this game session')

	const fogged = await foggedBoard(session)
	if (fogged && seat.team != null) {
		const { events } = await gameStore.events(session, -1)
		const match = { mapHash: fogged, seed: roomSeed(room), log: gameStore.asLogged(seats, events) }
		return Response.json({ snapshot: fogSnapshot(match, seat.team) })
	}

	const [mapHash, log] = await Promise.all([
		roomBoard(session, room.map_id),
		gameStore.events(session, -1),
	])

	return Response.json({
		mapHash,
		seed: roomSeed(room),
		actions: log.events.map((e) => e.action),
		localTeam: seat.team ?? 0,
	})
}
