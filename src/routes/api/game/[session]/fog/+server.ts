import { error, isHttpError } from '@sveltejs/kit'
import { clampAsyncTimeout } from '#lib/Game/asyncConfig.ts'
import { notifyAsyncTimeout } from '#lib/Game/asyncNotify.server.ts'
import { settleTurn } from '#lib/Game/asyncTurn.server.ts'
import { resolveFogMove } from '#lib/Game/fogMatch.ts'
import {
	catchUp,
	loadFogRoom,
	record,
	RoomMovedError,
	tell,
	type OpenRoom,
} from '#lib/Game/fogRoom.server.ts'
import { judgeMatch } from '#lib/Game/matchVerdict.ts'
import { foggedBoard } from '#lib/Game/roomBoard.server.ts'
import { gameStore, PartialAppendError, roomSeed } from '#lib/Game/store.server.ts'
import { isValidSerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
import { pollAfterMs } from '#lib/Security/pollPacing.ts'
import { gatewayCooldownSeconds, noteRateLimit } from '#lib/Security/rateLimit.ts'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'

/**
 * Playing a match with fog. GET answers with what the caller has seen since event
 * `since`, POST plays one move for them. The moves themselves are never sent while the
 * match is on: `?full=1` hands them over once it has ended.
 */

const openRoom = async (session: string, userSession: string): Promise<OpenRoom> => {
	const [seats, room, mapHash] = await Promise.all([
		gameStore.roster(session),
		gameStore.getRoom(session),
		foggedBoard(session),
	])
	if (!seats.some((s) => s.userSession === userSession)) {
		throw error(403, 'Not a member of this game session')
	}
	if (!room || !mapHash) throw error(404, 'Game session not found')

	if (room.mode === 'async') {
		const enforced = await gameStore.enforceTurnDeadline(session, room)
		if (enforced) {
			await notifyAsyncTimeout(session, enforced, clampAsyncTimeout(room.turn_timeout_ms))
			const settled = (await gameStore.getRoom(session)) ?? room
			return loadFogRoom(session, mapHash, seats, settled)
		}
	}
	return loadFogRoom(session, mapHash, seats, room)
}

const readSince = (value: unknown): number | null => {
	const since = typeof value === 'string' && value !== '' ? Number(value) : value
	return typeof since === 'number' && Number.isInteger(since) && since >= -1 ? since : null
}

const lastIdOf = (open: OpenRoom): number => open.events.length - 1
const sentBy = (open: OpenRoom, userSession: string) =>
	open.events.filter((e) => e.userSession === userSession)

const answer = (open: OpenRoom, userSession: string, since: number | null) => ({
	events: tell(open, userSession, since),
	lastEventId: lastIdOf(open),
	turnDeadline: open.deadline,
	clientSeq: sentBy(open, userSession).length,
	pollAfterMs: pollAfterMs(),
})

export const GET = async ({ url, params, locals }) => {
	const userSession = locals.session
	if (!userSession) throw error(401, 'User not logged in')
	const { session } = params
	const since = readSince(url.searchParams.get('since'))

	// As in /events: on a socket that works, "anything new?" costs one cache read.
	if (since !== null && url.searchParams.get('cursor') === '1') {
		const cursor = await gameStore.readCursor(session)
		if (cursor && cursor.lastEventId <= since) {
			return Response.json({ events: [], lastEventId: since, pollAfterMs: pollAfterMs() })
		}
	}

	try {
		const open = await openRoom(session, userSession)
		if (url.searchParams.get('full') === '1') {
			const log = gameStore.asLogged(open.seats, open.events)
			const seed = roomSeed(open.room)
			if (judgeMatch(open.mapHash, log, seed).status !== 'decided') {
				throw error(403, 'The match is still being played')
			}
			return Response.json({ mapHash: open.mapHash, seed, actions: log.map((e) => e.action) })
		}
		await catchUp(open, userSession, lastIdOf(open))
		return Response.json(answer(open, userSession, since))
	} catch (msg) {
		return failed(msg)
	}
}

export const POST = async ({ request, params, locals }) => {
	const userSession = locals.session
	if (!userSession) throw error(401, 'User not logged in')
	const { session } = params

	const body = (await request.json().catch(() => null)) as {
		event?: unknown
		clientSeq?: unknown
		since?: unknown
	} | null
	const wanted = body?.event
	const clientSeq = body?.clientSeq
	if (!isValidSerializedAction(wanted)) throw error(400, 'Invalid action payload')
	if (typeof clientSeq !== 'number' || !Number.isInteger(clientSeq) || clientSeq < 0) {
		throw error(400, 'Invalid action number')
	}
	const since = readSince(body?.since)

	try {
		const open = await openRoom(session, userSession)
		const sent = sentBy(open, userSession)
		// Sent again because the first answer was lost, or by a tab that is behind: what
		// is in the log is the answer.
		if (clientSeq < sent.length) {
			const action = sent[clientSeq].action
			return Response.json({ action, ...answer(open, userSession, since) })
		}
		if (clientSeq > sent.length) {
			return Response.json({ expected: sent.length, received: clientSeq }, { status: 409 })
		}

		const seat = open.seats.find((s) => s.userSession === userSession)
		const team = seat?.team ?? null
		if (team === null) throw error(403, 'You have no side in this match')

		let action = wanted
		let nextTurn = open.current
		let handedTo: Awaited<ReturnType<typeof gameStore.resolveNextTurn>> = null
		if (wanted.kind === 'surrender') {
			action = { kind: 'surrender', team }
			if (await gameStore.hasSurrendered(session, team, open.room)) {
				return Response.json({ action, ...answer(open, userSession, since) })
			}
			if (open.current === userSession) {
				const next = await gameStore.resolveNextTurn(session, userSession, null, {
					...open,
					alsoSurrendered: [team],
				})
				nextTurn = next?.userSession ?? open.current
			}
		} else {
			if (open.current && open.current !== userSession) throw error(403, 'Not your turn')
			const log = gameStore.asLogged(open.seats, open.events)
			const turn = resolveFogMove(
				{ mapHash: open.mapHash, seed: roomSeed(open.room), log },
				{ action: wanted, team }
			)
			if (turn.status === 'illegal') {
				await logToErrorDb(
					`Refused a move in ${session}: ${JSON.stringify(wanted)} by team ${team}`
				)
				return Response.json({ refused: 0 }, { status: 422 })
			}
			action = turn.action
			if (action.kind === 'end-turn' && turn.nextTeam !== null) {
				handedTo = await gameStore.resolveNextTurn(session, userSession, turn.nextTeam, open)
				nextTurn = handedTo?.userSession ?? open.current
			}
		}

		const before = lastIdOf(open)
		const [event] = await record(open, userSession, [action], nextTurn)
		action = event.action
		open.deadline = await settleTurn({
			...open,
			actor: userSession,
			closing: action,
			eventId: event.id,
			nextTurn,
			handedTo,
		})
		await catchUp(open, userSession, before)
		return Response.json({ action, ...answer(open, userSession, since) })
	} catch (msg) {
		return failed(msg)
	}
}

const failed = async (msg: unknown): Promise<Response> => {
	if (isHttpError(msg)) throw msg
	if (msg instanceof RoomMovedError) {
		return Response.json({ error: 'The match moved on' }, { status: 503 })
	}
	const cause = msg instanceof PartialAppendError ? msg.cause : msg
	const limit = noteRateLimit(cause, 'db/write')
	await logToErrorDb(cause, 'Could not play a fog match')
	if (!limit.limited) throw error(500, 'Could not reach the match')
	const retryAfter = Math.max(1, gatewayCooldownSeconds(limit.scope ?? 'db/write'))
	return Response.json(
		{ error: 'Server is busy', rateLimited: true, retryAfter },
		{ status: 429, headers: { 'retry-after': `${retryAfter}` } }
	)
}
