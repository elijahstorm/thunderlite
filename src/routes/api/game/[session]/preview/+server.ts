import { error } from '@sveltejs/kit'
import { gameStore, roomSeed } from '#lib/Game/store.server.ts'
import { roomBoard } from '#lib/Game/roomBoard.server.ts'

/**
 * Read-only ingredients for a static board preview: the map hash and the raw
 * action log. The client folds these itself (see `#lib/Engine/asyncPreview.ts`) —
 * this never runs the engine, so it can't affect the match.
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
