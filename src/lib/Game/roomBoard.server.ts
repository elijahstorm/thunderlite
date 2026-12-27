import { db } from '#lib/dontcode/server.ts'
import { getMapData } from '#lib/Map/hashLoader.ts'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'

// A kept board never changes, and every turn of a match asks for it.
const KEPT_BOARDS = 100
const kept = new Map<string, string>()

/** The board kept when the match opened, or null if none was. */
export const pinnedBoard = async (session: string): Promise<string | null> => {
	const known = kept.get(session)
	if (known) return known
	try {
		const row = await db.findOne<{ map_data: string }>('game_board', {
			where: { session },
			select: ['map_data'],
		})
		if (!row?.map_data) return null
		if (kept.size >= KEPT_BOARDS) kept.delete(kept.keys().next().value!)
		kept.set(session, row.map_data)
		return row.map_data
	} catch (msg) {
		await logToErrorDb(msg, 'Could not read the room board')
		return null
	}
}

/** The board this room is played on. Rooms from before boards were kept use the map as it is now. */
export const roomBoard = async (session: string, mapId: string): Promise<string> =>
	(await pinnedBoard(session)) ?? (await getMapData(mapId)).mapHash

/** `roomBoard`, keeping the map as it is now if this room has no board yet. */
export const pinRoomBoard = async (session: string, mapId: string): Promise<string> => {
	const board = await pinnedBoard(session)
	if (board) return board
	const { mapHash } = await getMapData(mapId)
	try {
		const inserted = await db.insertIgnoreConflict('game_board', { session, map_data: mapHash })
		if (!inserted) return (await pinnedBoard(session)) ?? mapHash
	} catch (msg) {
		await logToErrorDb(msg, 'Could not keep the room board')
	}
	return mapHash
}
