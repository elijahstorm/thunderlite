/**
 * Replays finished online matches through the rule check the server runs on every
 * turn, and counts what it would have refused. Reads only: it changes nothing.
 *
 *   vercel env pull .env.production.local
 *   pnpm check:matches .env.production.local
 *
 * Add `--why` for the reason behind each refusal.
 *
 * Prints match numbers and kinds of move, never who played them.
 */
import { illegalActions, judgeMatch, type LoggedAction } from '#lib/Game/matchVerdict.ts'
import { get } from 'svelte/store'
import { gameState, hasTileActed } from '#lib/Engine/gameState.ts'
import { resolveMatchSeed } from '#lib/Engine/matchSeed.ts'
import { canAirLift, canShipOut } from '#lib/Engine/modifiers/transport.ts'
import { unitData } from '#lib/GameData/unit.ts'
import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
import { loadEnv, makeClient } from './_dontcode'

type Match = {
	id: number
	session_id: string | null
	map_id: string | null
	winner_team: number | null
	ended_at: string
	seed: number | string | null
}
type Run = {
	seq: number
	user_session: string
	action: unknown
	actions?: unknown
	client_seq?: number | null
	ts: number | string
}
type Seat = { user_session: string; team: number | null; is_ai: boolean | null }

const PAGE = 1000
/** Matches a minute, at about four reads each, well inside what the live game needs. */
const PACE_MS = 600

const args = process.argv.slice(2)
const why = args.includes('--why')
loadEnv(args.find((arg) => arg !== '--why'))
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

/** A time from the database, which leaves its zone (UTC) off. */
const utc = (time: string | null): number =>
	time ? Date.parse(/Z|[+-]\d\d:?\d\d$/.test(time) ? time : `${time.replace(' ', 'T')}Z`) : 0

const boardOf = async (
	match: Match,
	startedAt: number
): Promise<{ board: string; seed: number | null } | 'edited' | null> => {
	const kept = await table<{ map_data: string }>('game_board')
		.findFirst({ where: { session: match.session_id } } as never)
		.catch(() => null)
	if (kept) {
		const seed = resolveMatchSeed({
			seed: match.seed == null ? null : Number(match.seed),
			gameSession: match.session_id,
		})
		return { board: kept.map_data, seed }
	}
	const map = await table<{ map_data: string; updated_at: string | null }>('maps').findFirst({
		where: { public_id: match.map_id },
	} as never)
	if (!map) return null
	return utc(map.updated_at) > startedAt ? 'edited' : { board: map.map_data, seed: null }
}

const unitAt = (map: MapObject, tile: number | undefined): string => {
	const unit = tile === undefined ? null : map.layers.units[tile]
	if (!unit) return `${tile} empty`
	const { name, health, movement } = unitData[unit.type]
	const spent = hasTileActed(tile!) ? ', acted' : ''
	const cargo = unit.rescuedUnit ? ', carrying' : ''
	return `${tile} ${name} side ${unit.team} hp ${unit.health ?? health}/${health} moves ${movement}${spent}${cargo}`
}

const describe = (map: MapObject, { action, team }: LoggedAction): string => {
	const { currentTeam } = get(gameState)
	const named = action as unknown as Record<string, number | undefined>
	const from = named.from ?? named.tile ?? named.transport ?? named.builder ?? named.passenger
	const unit = from === undefined ? null : map.layers.units[from]
	const reason =
		team !== null && team !== currentTeam
			? 'not their turn'
			: from !== undefined && !unit
				? 'no unit there'
				: unit && unit.team !== currentTeam
					? "another side's unit"
					: from !== undefined && hasTileActed(from)
						? 'unit already acted'
						: 'not allowed from there'
	return `${reason} | side ${team}, turn of ${currentTeam} | ${JSON.stringify(action)} | ${unitAt(map, from)}${
		named.to === undefined ? '' : ` | ${unitAt(map, named.to)}`
	}`
}

/** Until this release a unit boarding its own carrier was never sent to the log. */
const LIFTS_LOGGED_FROM = Date.parse('2026-09-02T15:00:00Z')

/** Puts a missing lift back wherever a unit then moves or unloads as the carrier it became. */
const restoreLifts = (board: string, seed: number | null, log: LoggedAction[]): LoggedAction[] => {
	const out = [...log]
	const tried = new Set<LoggedAction>()
	for (;;) {
		const lifts = new Map<LoggedAction, { kind: 'air-lift' | 'ship-out'; tile: number }>()
		const illegal = illegalActions(board, out, seed, (map, entry) => {
			const { action } = entry
			const tile =
				action.kind === 'move'
					? action.from
					: action.kind === 'transport-unload'
						? action.transport
						: null
			if (tile !== null && canAirLift(map, tile)) lifts.set(entry, { kind: 'air-lift', tile })
			else if (tile !== null && canShipOut(map, tile)) lifts.set(entry, { kind: 'ship-out', tile })
			return ''
		})
		const next = illegal?.find(({ index }) => lifts.has(out[index]) && !tried.has(out[index]))
		if (!next) return out
		const entry = out[next.index]
		tried.add(entry)
		const lift = lifts.get(entry)!
		// Landing straight after a move means it was already flying when it moved.
		const before = out[next.index - 1]?.action
		const flown = entry.action.kind === 'transport-unload' && before?.kind === 'move'
		if (flown && before.to === entry.action.transport) {
			out.splice(next.index - 1, 0, { ...entry, action: { kind: lift.kind, tile: before.from } })
		} else out.splice(next.index, 0, { ...entry, action: lift })
	}
}

const logOf = async (
	session: string
): Promise<{ log: LoggedAction[]; numbered: boolean; startedAt: number }> => {
	const [seats, runs] = await Promise.all([
		table<Seat>('game_member').find({ where: { session } } as never) as Promise<Seat[]>,
		pages<Run>('game_event', { session }, 'seq'),
	])
	const bySession = new Map(seats.map((seat) => [seat.user_session, seat]))
	const numbered = runs.every((run) => run.client_seq != null)
	const log = runs.flatMap((run) => {
		const many = parse<SerializedAction[] | null>(run.actions ?? null)
		const actions = many?.length ? many : [parse<SerializedAction>(run.action)]
		const seat = bySession.get(run.user_session)
		return actions.map((action) => ({ action, team: seat?.team ?? null, cpu: !!seat?.is_ai }))
	})
	return { log, numbered, startedAt: Number(runs[0]?.ts ?? 0) }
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
let lifts = 0
const reasons = new Map<string, number>()
/** Refusals shown per match: the first is the cause as often as not. */
const SHOWN = 12
const count = (tally: Map<string, number>, key: string) => tally.set(key, (tally.get(key) ?? 0) + 1)

for (const match of matches) {
	await new Promise((done) => setTimeout(done, PACE_MS))
	try {
		const { log: recorded, numbered, startedAt } = await logOf(match.session_id!)
		const found = recorded.length ? await boardOf(match, startedAt) : null
		if (recorded.length === 0) count(skipped, 'no moves kept')
		else if (!found) count(skipped, 'map deleted')
		else if (found === 'edited') count(skipped, 'map edited since')
		else {
			const { board, seed } = found
			const log = startedAt < LIFTS_LOGGED_FROM ? restoreLifts(board, seed, recorded) : recorded
			const illegal = illegalActions(board, log, seed, why ? describe : undefined)
			if (!illegal) {
				count(skipped, 'map has a script')
				continue
			}
			checked += 1
			moves += recorded.length
			lifts += log.length - recorded.length
			for (const { index, why } of illegal) {
				if (why) count(reasons, why.split(' | ')[0])
				count(kinds, log[index].action.kind + (log[index].cpu ? ' (computer)' : ''))
			}
			if (illegal.length) {
				const first = illegal[0].index
				flagged.push(`#${match.id}: ${illegal.length}, first at ${first} of ${log.length}`)
				if (why) {
					flagged.push(`  played ${match.ended_at}, moves numbered: ${numbered ? 'yes' : 'no'}`)
					for (const { index, why } of illegal.slice(0, SHOWN)) {
						flagged.push(`  ${index} ${why}`)
						if (index) flagged.push(`    after ${JSON.stringify(log[index - 1].action)}`)
					}
				}
			}
			const verdict = judgeMatch(board, log, seed)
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
if (lifts) console.log(`Lifts put back into matches from before they were logged: ${lifts}.`)
list(
	'Skipped',
	[...skipped].map(([why, n]) => `${why}: ${n}`)
)
list(
	'Moves it would refuse',
	[...kinds].map(([kind, n]) => `${kind}: ${n}`)
)
if (why)
	list(
		'Why',
		[...reasons].map(([reason, n]) => `${reason}: ${n}`)
	)
list('Matches with one', flagged)
list('Different winner', winners)
