/**
 * Replays finished online matches through the rule check the server runs on every
 * turn, and counts what it would have refused. Reads only: it changes nothing.
 *
 *   vercel env pull .env.production.local
 *   pnpm check:matches .env.production.local
 *
 * Prints match numbers and kinds of move, never who played them.
 */
import { illegalActions, judgeMatch, type LoggedAction } from '#lib/Game/matchVerdict.ts'
import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
import { loadEnv, makeClient } from './_dontcode'

type Match = {
	id: number
	session_id: string | null
	map_id: string | null
	winner_team: number | null
	created_at: string
}
type Run = { seq: number; user_session: string; action: unknown; actions?: unknown }
type Seat = { user_session: string; team: number | null; is_ai: boolean | null }

const PAGE = 1000
/** Matches a minute, at about four reads each, well inside what the live game needs. */
const PACE_MS = 600

loadEnv(process.argv[2])
const { client, host } = makeClient()
const table = <T>(name: string) => client.db<T & Record<string, unknown>>(name)
const parse = <T>(value: unknown): T => (typeof value === 'string' ? JSON.parse(value) : value) as T

const pages = async <T>(name: string, where: object, key: string): Promise<T[]> => {
	const out: T[] = []
	for (;;) {
		const after = out.length ? { [key]: { gt: Number((out.at(-1) as never)[key]) } } : {}
		const page = (await table<T>(name).find({
			where: { ...where, ...after },
			orderBy: { [key]: 'asc' },
			limit: PAGE,
		} as never)) as T[]
		out.push(...page)
		if (page.length < PAGE) return out
	}
}

const boardOf = async (match: Match): Promise<string | 'edited' | null> => {
	const kept = await table<{ map_data: string }>('game_board')
		.findFirst({ where: { session: match.session_id } } as never)
		.catch(() => null)
	if (kept) return kept.map_data
	const map = await table<{ map_data: string; updated_at: string }>('maps').findFirst({
		where: { public_id: match.map_id },
	} as never)
	if (!map) return null
	return new Date(map.updated_at) > new Date(match.created_at) ? 'edited' : map.map_data
}

const logOf = async (session: string): Promise<LoggedAction[]> => {
	const [seats, runs] = await Promise.all([
		table<Seat>('game_member').find({ where: { session } } as never) as Promise<Seat[]>,
		pages<Run>('game_event', { session }, 'seq'),
	])
	const bySession = new Map(seats.map((seat) => [seat.user_session, seat]))
	return runs.flatMap((run) => {
		const many = parse<SerializedAction[] | null>(run.actions ?? null)
		const actions = many?.length ? many : [parse<SerializedAction>(run.action)]
		const seat = bySession.get(run.user_session)
		return actions.map((action) => ({ action, team: seat?.team ?? null, cpu: !!seat?.is_ai }))
	})
}

console.log(`Checking matches on ${host} …`)
const matches = (await pages<Match>('matches', { mode: 'online' }, 'id')).filter(
	(m) => m.session_id
)
const skipped = new Map<string, number>()
const kinds = new Map<string, number>()
const flagged: string[] = []
const winners: string[] = []
let checked = 0
let moves = 0
const count = (tally: Map<string, number>, key: string) => tally.set(key, (tally.get(key) ?? 0) + 1)

for (const match of matches) {
	await new Promise((done) => setTimeout(done, PACE_MS))
	try {
		const board = await boardOf(match)
		if (!board) count(skipped, 'map deleted')
		else if (board === 'edited') count(skipped, 'map edited since')
		else {
			const log = await logOf(match.session_id!)
			if (log.length === 0) {
				count(skipped, 'no moves kept')
				continue
			}
			const illegal = illegalActions(board, log)
			if (!illegal) {
				count(skipped, 'map has a script')
				continue
			}
			checked += 1
			moves += log.length
			for (const index of illegal) {
				count(kinds, log[index].action.kind + (log[index].cpu ? ' (computer)' : ''))
			}
			if (illegal.length) {
				const first = illegal[0]
				flagged.push(`#${match.id}: ${illegal.length}, first at ${first} of ${log.length}`)
			}
			const verdict = judgeMatch(board, log)
			if (verdict.status === 'decided' && verdict.winner !== match.winner_team) {
				winners.push(`#${match.id}: recorded ${match.winner_team}, log says ${verdict.winner}`)
			}
		}
	} catch (err) {
		count(skipped, `failed: ${err instanceof Error ? err.message.slice(0, 80) : 'unknown'}`)
	}
	process.stdout.write('.')
}

const list = (title: string, lines: string[]) =>
	console.log(`${title}: ${lines.length ? `\n  ${lines.join('\n  ')}` : 'none'}`)
console.log(`\n\n${matches.length} online matches, ${checked} checked, ${moves} moves replayed.`)
list(
	'Skipped',
	[...skipped].map(([why, n]) => `${why}: ${n}`)
)
list(
	'Moves it would refuse',
	[...kinds].map(([kind, n]) => `${kind}: ${n}`)
)
list('Matches with one', flagged)
list('Different winner', winners)
