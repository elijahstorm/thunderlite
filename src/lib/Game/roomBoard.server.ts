import { db } from '#lib/dontcode/server.ts'
import { getMapData } from '#lib/Map/hashLoader.ts'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'

const pinned = async (session: string): Promise<string | null> => {
	try {
		const row = await db.findOne<{ map_data: string }>('game_board', {
			where: { session },
			select: ['map_data'],
		})
		return row?.map_data ?? null
	} catch (msg) {
		await logToErrorDb(msg, 'Could not read the room board')
		return null
	}
}

/** The board this room is played on. Rooms from before boards were kept use the map as it is now. */
export const roomBoard = async (session: string, mapId: string): Promise<string> =>
	(await pinned(session)) ?? (await getMapData(mapId)).mapHash

/** `roomBoard`, keeping the map as it is now if this room has no board yet. */
export const pinRoomBoard = async (session: string, mapId: string): Promise<string> => {
	const kept = await pinned(session)
	if (kept) return kept
	const { mapHash } = await getMapData(mapId)
	try {
		const inserted = await db.insertIgnoreConflict('game_board', { session, map_data: mapHash })
		if (!inserted) return (await pinned(session)) ?? mapHash
	} catch (msg) {
		await logToErrorDb(msg, 'Could not keep the room board')
	}
	return mapHash
}
