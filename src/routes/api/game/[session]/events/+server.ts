import { error, isHttpError } from '@sveltejs/kit'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'
import { foggedBoard } from '#lib/Game/roomBoard.server.ts'
import { gameStore } from '#lib/Game/store.server.ts'
import { notifyAsyncTimeout } from '#lib/Game/asyncNotify.server.ts'
import { clampAsyncTimeout } from '#lib/Game/asyncConfig.ts'
import { pollAfterMs } from '#lib/Security/pollPacing.ts'

export const GET = async ({ url, params, locals }) => {
	const userSession = locals.session
	if (!userSession) throw error(401, 'User not logged in')

	const session = params.session
	if (!session) throw error(400, 'Missing session')

	const sinceRaw = url.searchParams.get('since')
	const since = sinceRaw === null ? -1 : parseInt(sinceRaw, 10)
	if (!Number.isFinite(since)) throw error(400, 'Invalid since parameter')

	// The cheap question first. A client on a trusted socket that believes it is
	// caught up asks `?cursor=1`: has the log moved past what I hold? The answer
	// comes from the room's cache cursor, written at each turn boundary (see
	// `writeCursor`), and costs one `cache` call instead of the three `db/read`
	// calls below. Only a "no" is answered here; a "yes", a miss, or a client
	// that wants its counter falls through to the full read.
	//
	// No membership check on this path, deliberately: the only thing it can say
	// is "nothing new since N", and a room's session id already lets anyone join
	// it. Everything that carries events still 403s a non-member below.
	const wantsClientSeq = url.searchParams.get('seq') === '1'
	if (url.searchParams.get('cursor') === '1' && !wantsClientSeq) {
		const cursor = await gameStore.readCursor(session)
		if (cursor && cursor.lastEventId <= since) {
			return Response.json({ events: [], lastEventId: since, pollAfterMs: pollAfterMs() })
		}
	}

	// These are the moves themselves. See /fog for a match that hides them.
	if (await foggedBoard(session)) {
		throw error(426, 'This version of the game is out of date. Reload to keep playing.')
	}

	try {
		// The membership gate, the event read, and the room row hit different
		// tables and don't depend on each other, so fetch them in one barrier —
		// this is the hot poll path. The events are discarded (never returned)
		// if the 403 fires.
		// Where this caller's own request stream resumes, answered only when asked
		// (`?seq=1`). A client needs this once — on the first poll after a load, and
		// again after the server refuses an ordinal — not forty times a minute for
		// the rest of the match. It is a `count` on the event table, so on the app's
		// hottest path it was a fifth of the poll's gateway budget spent restating
		// something the client already knew.
		const [seats, page, room, clientSeq] = await Promise.all([
			gameStore.roster(session),
			gameStore.events(session, since),
			gameStore.getRoom(session),
			wantsClientSeq ? gameStore.nextClientSeq(session, userSession) : Promise.resolve(null),
		])
		if (seats.length === 0 || !seats.some((m) => m.userSession === userSession)) {
			throw error(403, 'Not a member of this game session')
		}

		// Who is playing the CPU sides, re-answered on every poll rather than only
		// at page load. The driver is the lowest-seat human (see gameStore.aiDriver)
		// and the absence sweep can REMOVE that human mid-match — on a board with
		// CPU sides that would leave the AI with nobody to run it, and the match
		// would sit on the CPU's turn forever. Derived from the roster we already
		// read here, so the poll costs no extra queries.
		const aiTeams = seats.filter((m) => m.isAi && m.team != null).map((m) => m.team as number)
		const isAiDriver = seats.find((m) => !m.isAi)?.userSession === userSession

		// Async rooms enforce the turn clock lazily on the poll too, so a viewer
		// with the game open sees the timeout resolve without waiting for the
		// hourly cron. The resulting surrender lands in the log; re-read the page
		// so THIS response already carries it.
		let events = page.events
		let lastEventId = page.lastEventId
		let turnDeadline: number | null = null
		if (room?.mode === 'async') {
			const enforced = await gameStore.enforceTurnDeadline(session, room)
			if (enforced) {
				await notifyAsyncTimeout(session, enforced, clampAsyncTimeout(room.turn_timeout_ms))
				const refreshed = await gameStore.events(session, since)
				events = refreshed.events
				lastEventId = refreshed.lastEventId
				turnDeadline = enforced.turnDeadline
			} else {
				turnDeadline = room.turn_deadline == null ? null : Number(room.turn_deadline)
			}
		}

		return Response.json({
			events,
			lastEventId,
			turnDeadline,
			aiTeams,
			isAiDriver,
			// How soon to ask again, from the budget this poll spends. See pollPacing.
			pollAfterMs: pollAfterMs(),
			// Omitted rather than null when it wasn't asked for, so a client reading
			// `typeof clientSeq === 'number'` can't mistake "not answered" for zero.
			...(clientSeq === null ? {} : { clientSeq }),
		})
	} catch (msg) {
		// See the note on the same line in `move/+server.ts`: the SDK's
		// `DontCodeError` also carries `status`, so a duck-typed check re-threw
		// gateway failures on the sync path without ever logging them.
		if (isHttpError(msg)) throw msg
		await logToErrorDb(msg)
		throw error(500, 'Could not load game events')
	}
}
