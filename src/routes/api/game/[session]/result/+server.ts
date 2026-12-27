import { error } from '@sveltejs/kit'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'
import { db } from '#lib/dontcode/server.ts'
import { gameStore } from '#lib/Game/store.server.ts'
import { settleOnlineMatch } from '#lib/Game/matchSettlement.server.ts'
import {
	isRateable,
	judgeMatch,
	type LoggedAction,
	type MatchVerdict,
} from '#lib/Game/matchVerdict.ts'
import { pinnedBoard, roomBoard } from '#lib/Game/roomBoard.server.ts'
import { resolveMatchSeed } from '#lib/Engine/matchSeed.ts'
import { notify, profileName, rememberEmail } from '#lib/Notifications/email.server.ts'
import { matchResult } from '#lib/Notifications/templates.ts'

/**
 * POST /api/game/[session]/result — persist a finished match (J3).
 *
 * This is the server side of `recordMatch`. Two shapes flow through it:
 *
 *  - mode 'online': the caller must be a member of the H2 game session. Who won
 *    is worked out here by replaying the room's event log (see matchVerdict.ts);
 *    the caller's own `winner` is only compared against it. A log that hasn't
 *    reached an end answers 409 `{ pending: true }` and records nothing. Only a
 *    match the log can't settle (a map since deleted) still takes the first caller's
 *    word, and that never moves a rating.
 *  - mode 'hotseat' | 'campaign': there is no shared session, so we record only
 *    the signed-in caller's own row. The `session` path segment is ignored.
 *
 * Idempotent: the `matches.session_id` unique constraint collapses repeat
 * online POSTs to one match row, and `match_players (match_id, user_auth)`
 * collapses repeat per-player POSTs to one player row.
 *
 * The winner-locking writer additionally settles the match once (see
 * matchSettlement.server.ts): player rows for every human seat and elo for
 * rated 1v1s, so absent opponents still get their result recorded.
 */

type Outcome = 'win' | 'loss' | 'draw'
const isOutcome = (v: unknown): v is Outcome => v === 'win' || v === 'loss' || v === 'draw'

const asTeam = (v: unknown): number | null => (Number.isInteger(v) ? (v as number) : null)
/** A 32-bit match seed from an untrusted body, or null. */
const asSeed = (v: unknown): number | null =>
	typeof v === 'number' && Number.isFinite(v) ? Math.trunc(v) >>> 0 : null
const outcomeFor = (winner: number | null, team: number): Outcome =>
	winner === null ? 'draw' : winner === team ? 'win' : 'loss'

const lockedMatch = (session: string) =>
	db.findOne<{ id: number; winner_team: number | null }>('matches', {
		where: { session_id: session },
		select: ['id', 'winner_team'],
	})

const judge = async (
	session: string,
	mapId: string | null,
	storedSeed: number | null,
	entries: LoggedAction[]
): Promise<MatchVerdict> => {
	if (!mapId) return { status: 'unverifiable' }
	// A room from before boards were kept may have run its script the old way.
	const pinned = await pinnedBoard(session)
	const seed = pinned ? resolveMatchSeed({ seed: storedSeed, gameSession: session }) : null
	const board = pinned ?? (await roomBoard(session, mapId))
	try {
		return judgeMatch(board, entries, seed)
	} catch (msg) {
		await logToErrorDb(msg, `Could not replay ${session}`)
		return { status: 'unverifiable' }
	}
}

export const POST = async ({ request, params, locals }) => {
	const userSession = locals.session
	const userAuth = locals.user
	if (!userSession || !userAuth) throw error(401, 'User not logged in')

	const session = params.session
	if (!session) throw error(400, 'Missing session')

	let parsed: unknown
	try {
		parsed = await request.json()
	} catch {
		throw error(400, 'Invalid JSON body')
	}
	const body = (parsed ?? {}) as Record<string, unknown>

	const mode = body.mode
	if (mode !== 'online' && mode !== 'hotseat' && mode !== 'campaign') {
		throw error(400, 'Invalid mode')
	}

	let team = asTeam(body.team)
	if (team === null) throw error(400, 'Invalid team')

	// The caller's own round count. Only ever a FALLBACK online (see below): it is
	// this client's `gameState.turnNumber`, which no other client can verify.
	const turnsNum = Number(body.turns)
	const claimedTurns = Number.isFinite(turnsNum) ? Math.max(0, Math.trunc(turnsNum)) : 0
	const mapSha = typeof body.mapSha === 'string' ? body.mapSha : null
	const claimedWinner = body.winner === null ? null : asTeam(body.winner)

	try {
		let winnerTeam: number | null
		let outcome: Outcome
		let matchId: number | undefined
		let isAsyncMatch = false
		let turns = claimedTurns

		if (mode === 'online') {
			const seat = (await gameStore.roster(session)).find((m) => m.userSession === userSession)
			if (!seat) throw error(403, 'Not a member of this game session')
			// The seat's own team wins over the claimed one, which decides who won.
			if (seat.team !== null) team = seat.team

			// The played map, read from the room row (which outlives its logical
			// TTL) and pinned onto the match so the replay viewer can rebuild the
			// board long after the room itself is gone. The room's own mode rides
			// along: only async matches get a result email (see below).
			const room = await db.findOne<{
				map_id: string | null
				mode: string | null
				seed: number | null
			}>('game_room', {
				where: { session },
				select: ['map_id', 'mode', 'seed'],
			})
			isAsyncMatch = room?.mode === 'async'

			const locked = await lockedMatch(session)
			if (locked) {
				matchId = locked.id
				winnerTeam = locked.winner_team
			} else {
				const summary = await gameStore.logSummary(session)
				turns = summary.rounds
				const verdict = await judge(
					session,
					room?.map_id ?? null,
					room?.seed == null ? null : Number(room.seed),
					summary.entries
				)
				if (verdict.status === 'undecided') {
					// The deciding turn may still be on its way; the client asks again.
					return Response.json({ pending: true }, { status: 409 })
				}
				if (
					verdict.status === 'unverifiable' &&
					claimedWinner !== null &&
					summary.surrendered.has(claimedWinner)
				) {
					throw error(409, 'That result contradicts the match log')
				}
				winnerTeam = verdict.status === 'decided' ? verdict.winner : claimedWinner
				if (claimedWinner !== winnerTeam) {
					await logToErrorDb(
						`Result conflict for ${session}: the log says ${winnerTeam}, team ${team} claims ${claimedWinner}`
					)
				}
				if (verdict.status === 'decided' && verdict.offenders.size > 0) {
					await logToErrorDb(
						`Match ${session} has moves the rules don't allow, by team ${[...verdict.offenders].join(', ')}`
					)
				}

				// `matches.session_id` is unique, so two players finishing at once still
				// make one row, and only the writer that made it settles the match.
				const inserted = await db.insertIgnoreConflict('matches', {
					session_id: session,
					map_sha: mapSha,
					map_id: room?.map_id ?? null,
					mode,
					winner_team: winnerTeam,
					turns,
					last_event_id: summary.lastEventId,
					// The seed the room was played under, read from the room row rather
					// than the payload. Legacy rooms carry NULL; a replay of one
					// re-derives the seed from the session id (see Engine/matchSeed).
					seed: room?.seed == null ? null : Number(room.seed),
				})
				if (inserted) {
					matchId = inserted.id as number | undefined
					// Best-effort: a settlement failure must not 500 an already-recorded
					// result (the caller's own row still lands via the insert below, and
					// stats degrade to unrated).
					if (typeof matchId === 'number') {
						try {
							await settleOnlineMatch({
								matchId,
								session,
								winnerTeam,
								rateable: isRateable(verdict),
							})
						} catch (msg) {
							await logToErrorDb(msg)
						}
					}
				} else {
					const existing = await lockedMatch(session)
					matchId = existing?.id
					winnerTeam = existing?.winner_team ?? null
				}
			}
			outcome = outcomeFor(winnerTeam, team)
		} else {
			// Hot-seat / campaign: trust the local client and store its own row only.
			if (!isOutcome(body.outcome)) throw error(400, 'Invalid outcome')
			outcome = body.outcome
			winnerTeam = claimedWinner
			const inserted = await db.insert('matches', {
				map_sha: mapSha,
				mode,
				winner_team: winnerTeam,
				turns,
				// No room to read from, so the client's own seed is all there is. It
				// only ever describes that client's private match, so a bad value costs
				// nobody anything.
				seed: asSeed(body.seed),
			})
			matchId = inserted.id as number | undefined
		}

		if (matchId === undefined) throw error(500, 'Could not persist match')

		await db.insertIgnoreConflict('match_players', {
			match_id: matchId,
			user_auth: userAuth,
			team,
			outcome,
		})

		// Read the ladder movement back off the player rows settlement just stamped
		// — every human seat, not only the caller's — so the end-of-game report can
		// show both sides' "1212 → 1224" instead of making anyone go find it on a
		// profile. `elo` stays the caller's own movement for callers that only care
		// about themselves. Empty for anything unrated, and empty too in the rare
		// race where a non-locking writer arrives before the locking writer's
		// settlement lands — the profile still shows it either way, so this is a
		// bonus, not a source of truth.
		let elo: { before: number; delta: number } | null = null
		let ratings: { team: number; before: number; delta: number }[] = []
		if (mode === 'online') {
			type SettledRow = {
				user_auth: string
				team: number | null
				elo_before: number | null
				elo_delta: number | null
			}
			const settled = await db
				.find<SettledRow>('match_players', {
					where: { match_id: matchId },
					select: ['user_auth', 'team', 'elo_before', 'elo_delta'],
				})
				.catch(() => [] as SettledRow[])

			ratings = settled
				.filter((row) => row.elo_before != null && row.team != null)
				.map((row) => ({
					team: Number(row.team),
					before: Number(row.elo_before),
					delta: Number(row.elo_delta ?? 0),
				}))

			const own = settled.find((row) => row.user_auth === userAuth)
			if (own?.elo_before != null) {
				elo = { before: Number(own.elo_before), delta: Number(own.elo_delta ?? 0) }
			}
		}

		// The match is over — release this player's "current room" pointer so the
		// finished game stops showing as their active session and they can start a
		// new one. Only clears if it still points here (a rematch already moved it).
		if (mode === 'online') await gameStore.clearPlayerGame(userSession, session)
		// An async room also stops its turn clock now, so the deadline enforcement
		// (cron and lazy checks) never resigns anyone in an already-decided game.
		if (mode === 'online') await gameStore.finishAsyncRoom(session)

		await rememberEmail(userAuth, locals.userEmail)

		// Match summary email, async matches only. A live game ends with both
		// players watching the game-over screen, so mailing them the result they
		// just saw is noise; an async opponent may be days away from opening the
		// app, and the result is genuinely news to them. Each participant records
		// their own result row, so this reaches every player once (deduped per
		// match + player).
		if (isAsyncMatch) {
			const others = await gameStore.roster(session)
			const other = others.find((m) => m.userAuth && m.userAuth !== userAuth && !m.isAi)
			const opponentName = other?.userAuth ? await profileName(other.userAuth) : null
			await notify({
				userAuth,
				category: 'game',
				dedupKey: `match-result:${matchId}:${userAuth}`,
				email: locals.userEmail,
				content: matchResult(outcome, opponentName, matchId),
			})
		}

		return Response.json({ matchId, outcome, elo, ratings })
	} catch (msg) {
		if (msg && typeof msg === 'object' && 'status' in msg) throw msg
		await logToErrorDb(msg)
		throw error(500, 'Could not persist match result')
	}
}
