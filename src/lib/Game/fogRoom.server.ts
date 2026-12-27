import type { GameEvent, SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
import { realtime } from '#lib/dontcode/server.ts'
import { settleTurn } from './asyncTurn.server'
import { runFog, type FogRoom, type FogTurn } from './fogMatch'
import type { FogEvent } from './fogView'
import { gameStore, MAX_RUN_ACTIONS, roomSeed } from './store.server'

/**
 * fogRoom: rooms whose players are only told what they can see. The log holds every
 * move; nothing read from it leaves the server except through `advance`.
 */

type Seats = Awaited<ReturnType<typeof gameStore.roster>>
type Room = NonNullable<Awaited<ReturnType<typeof gameStore.getRoom>>>

/** A room as one request found it, kept in step with what the request adds. */
export type OpenRoom = {
	session: string
	mapHash: string
	seats: Seats
	room: Room
	events: GameEvent[]
	deadline: number | null
}

/** Each player listens to their own: the game channel reaches everybody. */
export const seatChannel = (session: string, userSession: string): string =>
	`seat:${session}:${userSession}`

/** Larger than this, the browser is told to come and ask. */
const MAX_FRAME_BYTES = 32_000

/** The log is not where this request thought it was. Asking again settles it. */
export class RoomMovedError extends Error {}

export const fogRoomOf = ({ mapHash, room, seats, events }: OpenRoom): FogRoom => ({
	mapHash,
	seed: roomSeed(room),
	log: gameStore.asLogged(seats, events),
})

export const loadFogRoom = async (
	session: string,
	mapHash: string,
	seats: Seats,
	room: Room
): Promise<OpenRoom> => ({
	session,
	mapHash,
	seats,
	room,
	events: (await gameStore.history(session, '')).events,
	deadline: room.turn_deadline == null ? null : Number(room.turn_deadline),
})

/** Put a run at the end of the log. In these rooms a seat's actions are always its own. */
const append = async (
	open: OpenRoom,
	actor: string,
	actions: SerializedAction[],
	nextTurn: string | null
): Promise<void> => {
	const own = open.events.filter((e) => e.userSession === actor).length
	const { events } = await gameStore.appendEvents(open.session, actor, actions, {
		senderSession: actor,
		clientSeq: own,
		expectedSeq: own,
		nextTurn,
	})
	// Somebody else's got in first (a clock running out, the same computer turn), so what
	// was worked out from the old log no longer holds.
	if (events[0]?.id !== lastIdOf(open) + 1) throw new RoomMovedError()
	open.events.push(...events)
}

export const lastIdOf = (open: OpenRoom): number => open.events.at(-1)?.id ?? -1

/** Record a turn, with the clock and the emails it brings. */
const record = async (open: OpenRoom, { team, actions, nextTeam }: FogTurn): Promise<void> => {
	const actor = open.seats.find((s) => s.team === team)!.userSession
	const handedTo = open.seats.find((s) => s.team === nextTeam) ?? null
	const nextTurn = handedTo?.userSession ?? actor
	for (let at = 0; at < actions.length; at += MAX_RUN_ACTIONS) {
		const isLast = at + MAX_RUN_ACTIONS >= actions.length
		await append(open, actor, actions.slice(at, at + MAX_RUN_ACTIONS), isLast ? nextTurn : actor)
	}
	const closing = actions[actions.length - 1]
	if (nextTeam === null && closing.kind !== 'surrender') return
	open.deadline = await settleTurn({
		...open,
		actor,
		closing,
		eventId: lastIdOf(open),
		nextTurn,
		handedTo,
	})
}

export type FogAnswer =
	| { status: 'waiting' }
	| { status: 'illegal' }
	| { status: 'played'; events: FogEvent[]; action: SerializedAction | null }

/**
 * Make `wanted` for `userSession` if there is one, play every computer side whose turn it
 * then is, and tell each player what they saw of it. Any request plays a waiting computer
 * side, so one that died halfway can't leave a match stuck.
 */
export const advance = async (
	open: OpenRoom,
	userSession: string,
	since: number | null,
	wanted: SerializedAction | null
): Promise<FogAnswer> => {
	const me = open.seats.find((s) => s.userSession === userSession)?.team ?? null
	const last = lastIdOf(open)
	const others = open.seats.filter(
		(s) => !s.isAi && s.team != null && s.userSession !== userSession
	)
	const asked = new Map<number, number | null>(others.map((s) => [s.team!, last]))
	if (me !== null) asked.set(me, since !== null && since <= last ? since : null)
	const run = runFog(fogRoomOf(open), {
		since: asked,
		cpuTeams: open.seats.flatMap((s) => (s.isAi && s.team != null ? [s.team] : [])),
		...(wanted && me !== null ? { act: { team: me, action: wanted } } : {}),
	})
	if (run.status !== 'played') return { status: run.status }

	for (const turn of run.turns) await record(open, turn)
	if (run.turns.length > 0) {
		await Promise.all(
			others.map((seat) => {
				const frame = { events: run.told.get(seat.team!) ?? [] }
				const fits = JSON.stringify(frame).length <= MAX_FRAME_BYTES
				return realtime.tryPublish(
					seatChannel(open.session, seat.userSession),
					fits ? frame : { events: [] }
				)
			})
		)
	}
	return {
		status: 'played',
		events: me === null ? [] : (run.told.get(me) ?? []),
		action: wanted ? run.turns[0].actions[0] : null,
	}
}
