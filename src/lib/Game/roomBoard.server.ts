import { db } from '#lib/dontcode/server.ts'
import { getMapData } from '#lib/Map/hashLoader.ts'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'
import { hasFog } from './fogMatch'
import { FOG_ON_SERVER } from './refusal'

type Board = { mapHash: string; fogged: boolean }

// A kept board never changes, and every turn of a match asks for it.
const KEPT_BOARDS = 100
const kept = new Map<string, Board>()

const readBoard = async (session: string): Promise<Board | null> => {
	const known = kept.get(session)
	if (known) return known
	const row = await db.findOne<{ map_data: string; fogged?: boolean }>('game_board', {
		where: { session },
		select: ['map_data', ...(FOG_ON_SERVER ? ['fogged'] : [])],
	})
	if (!row?.map_data) return null
	if (kept.size >= KEPT_BOARDS) kept.delete(kept.keys().next().value!)
	const board = { mapHash: row.map_data, fogged: FOG_ON_SERVER && !!row.fogged }
	kept.set(session, board)
	return board
}

/** The board kept when the match opened, or null if none was. */
export const pinnedBoard = async (session: string): Promise<string | null> => {
	try {
		return (await readBoard(session))?.mapHash ?? null
	} catch (msg) {
		await logToErrorDb(msg, 'Could not read the room board')
		return null
	}
}

const beforeFogColumn = (msg: unknown): boolean =>
	`${msg} ${JSON.stringify((msg as { body?: unknown })?.body ?? '')}`.includes('fogged')

/**
 * The room's board if its players may only be told what they can see, else null. Throws
 * when it can't tell: guessing "no" would hand out the whole match.
 */
export const foggedBoard = async (session: string): Promise<string | null> => {
	if (!FOG_ON_SERVER) return null
	try {
		const board = await readBoard(session)
		return board?.fogged ? board.mapHash : null
	} catch (msg) {
		if (beforeFogColumn(msg)) return null
		throw msg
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
		const inserted = await db.insertIgnoreConflict('game_board', {
			session,
			map_data: mapHash,
			...(FOG_ON_SERVER ? { fogged: hasFog(mapHash) } : {}),
		})
		if (!inserted) return (await pinnedBoard(session)) ?? mapHash
	} catch (msg) {
		await logToErrorDb(msg, 'Could not keep the room board')
	}
	return mapHash
}
