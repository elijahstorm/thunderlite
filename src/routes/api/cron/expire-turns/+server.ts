import { error } from '@sveltejs/kit'
import { CRON_SECRET } from '$app/env/private'
import { secretMatches } from '#lib/Security/secrets.ts'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'
import { gameStore } from '#lib/Game/store.server.ts'
import { budgetPressure } from '#lib/Security/rateLimit.ts'
import { notifyAsyncTimeout } from '#lib/Game/asyncNotify.server.ts'
import { clampAsyncTimeout } from '#lib/Game/asyncConfig.ts'

/**
 * Hourly sweep of async games whose turn deadline passed: the current player
 * is auto-resigned and both sides get an email. This is the backstop for games
 * NOBODY has open — the same enforcement also runs lazily on the move/events/
 * heartbeat endpoints, so anyone actually looking at a game resolves it sooner.
 * With turn clocks of half a day and up, hourly resolution is plenty.
 *
 * Auth matches the other cron: Vercel attaches `Authorization: Bearer
 * ${CRON_SECRET}` when CRON_SECRET is set in the project env; `/api/cron` is
 * intentionally NOT a session-protected route.
 */
export const GET = async ({ request }) => {
	const secret = CRON_SECRET && `Bearer ${CRON_SECRET}`
	if (!secretMatches(request.headers.get('authorization'), secret)) {
		throw error(401, 'Unauthorized')
	}

	try {
		const rooms = await gameStore.expiredAsyncTurns()
		let resigned = 0
		let skipped = 0
		for (const room of rooms) {
			// Each room costs a handful of database calls to resign and notify — reads
			// and writes both — and this sweep runs unattended against the same budgets
			// live matches are using. Either one getting tight is reason enough to
			// stop: nobody is watching this run, these games have already waited half a
			// day, and the next sweep is an hour away. A live match has none of those
			// luxuries.
			if (budgetPressure('db/write') || budgetPressure('db/read')) {
				skipped = rooms.length - resigned
				break
			}
			try {
				const enforced = await gameStore.enforceTurnDeadline(room.session, room)
				if (!enforced) continue
				resigned++
				await notifyAsyncTimeout(room.session, enforced, clampAsyncTimeout(room.turn_timeout_ms))
			} catch (msg) {
				// One broken room must not stall the rest of the sweep.
				await logToErrorDb(msg)
			}
		}
		return Response.json({ checked: rooms.length, resigned, skipped })
	} catch (msg) {
		await logToErrorDb(msg)
		throw error(500, 'Could not sweep expired turns')
	}
}
