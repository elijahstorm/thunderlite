import type { GameEvent, SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
import { realtime } from '#lib/dontcode/server.ts'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'
import { settleTurn } from './asyncTurn.server'
import { followFog, playFogCpuTurn, type FogRoom } from './fogMatch'
import type { FogEvent } from './fogView'
import { gameStore, MAX_RUN_ACTIONS, roomSeed } from './store.server'

/**
 * fogRoom: rooms whose players are only told what they can see. The log holds every
 * move; nothing read from it leaves the server except through `tell` and `publish`.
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
	/** Who holds the turn. */
	current: string | null
	deadline: number | null
}

/** Each player listens to their own: the game channel reaches everybody. */
export const seatChannel = (session: string, userSession: string): string =>
	`seat:${session}:${userSession}`

/** Larger than this, the browser is told to come and ask. */
const MAX_FRAME_BYTES = 32_000

const fogRoomOf = ({ mapHash, room, seats, events }: OpenRoom): FogRoom => ({
	mapHash,
	seed: roomSeed(room),
	log: gameStore.asLogged(seats, events),
})

export const loadFogRoom = async (
	session: string,
	mapHash: string,
	seats: Seats,
	room: Room
): Promise<OpenRoom> => {
	const { events, lastRow } = await gameStore.history(session, '')
	return {
		session,
		mapHash,
		seats,
		room,
		events,
		current: lastRow?.next_turn ?? room.current_turn,
		deadline: room.turn_deadline == null ? null : Number(room.turn_deadline),
	}
}

/** Put a run at the end of the log. In these rooms a seat's actions are always its own. */
export const record = async (
	open: OpenRoom,
	actor: string,
	actions: SerializedAction[],
	nextTurn: string | null
): Promise<GameEvent[]> => {
	const own = open.events.filter((e) => e.userSession === actor).length
	const { events } = await gameStore.appendEvents(open.session, actor, actions, {
		senderSession: actor,
		clientSeq: own,
		expectedSeq: own,
		nextTurn,
	})
	const last = open.events[open.events.length - 1]?.id ?? -1
	// Somebody else's got in first (a clock running out, the same CPU turn): start over
	// from the log rather than work from a board that isn't it.
	if (events[0]?.id !== last + 1) throw new RoomMovedError()
	open.events.push(...events)
	open.current = nextTurn
	return events
}

/** The log is not where this request thought it was. Asking again settles it. */
export class RoomMovedError extends Error {}

const MAX_CPU_TURNS = 8

/**
 * Play every computer side whose turn it is. Any request that finds one waiting does it,
 * so a request that died halfway can't leave a match stuck.
 */
export const playCpuSeats = async (open: OpenRoom): Promise<void> => {
	for (let turn = 0; turn < MAX_CPU_TURNS; turn++) {
		const seat = open.seats.find((s) => s.userSession === open.current)
		if (!seat?.isAi || seat.team == null) return
		const played = playFogCpuTurn(fogRoomOf(open), seat.team)
		if (!played) return
		const handedTo =
			played.nextTeam === null
				? null
				: await gameStore.resolveNextTurn(open.session, seat.userSession, played.nextTeam, open)
		const nextTurn = handedTo?.userSession ?? seat.userSession
		const { actions } = played
		for (let at = 0; at < actions.length; at += MAX_RUN_ACTIONS) {
			const last = at + MAX_RUN_ACTIONS >= actions.length
			await record(
				open,
				seat.userSession,
				actions.slice(at, at + MAX_RUN_ACTIONS),
				last ? nextTurn : seat.userSession
			)
		}
		const closing = actions[actions.length - 1]
		if (played.nextTeam === null || closing.kind !== 'end-turn') return
		open.deadline = await settleTurn({
			...open,
			actor: seat.userSession,
			closing,
			eventId: open.events[open.events.length - 1].id,
			nextTurn,
			handedTo,
		})
	}
}

const teamOf = (open: OpenRoom, userSession: string): number | null =>
	open.seats.find((s) => s.userSession === userSession)?.team ?? null

/** What one player learns after event `since`; null for everything, from nothing. */
export const tell = (open: OpenRoom, userSession: string, since: number | null): FogEvent[] => {
	const team = teamOf(open, userSession)
	if (team === null) return []
	const last = open.events.length - 1
	const from = since !== null && since <= last ? since : null
	if (from === last && from !== -1) return []
	return followFog(fogRoomOf(open), [team], from).get(team) ?? []
}

/** Send every other player their own account of what came after event `since`. */
export const publish = async (open: OpenRoom, since: number, except: string): Promise<void> => {
	if (open.events.length - 1 <= since) return
	const seats = open.seats.filter((s) => !s.isAi && s.team != null && s.userSession !== except)
	if (seats.length === 0) return
	const told = followFog(
		fogRoomOf(open),
		seats.map((s) => s.team!),
		since
	)
	await Promise.all(
		seats.map((seat) => {
			const frame = { events: told.get(seat.team!) ?? [] }
			const fits = JSON.stringify(frame).length <= MAX_FRAME_BYTES
			return realtime.tryPublish(
				seatChannel(open.session, seat.userSession),
				fits ? frame : { events: [] }
			)
		})
	)
}

/** `playCpuSeats` and tell everyone but `except`, who gets it in their answer. */
export const catchUp = async (open: OpenRoom, except: string, since: number): Promise<void> => {
	try {
		await playCpuSeats(open)
	} catch (msg) {
		// The next request picks up where this one stopped.
		if (!(msg instanceof RoomMovedError)) {
			await logToErrorDb(msg, `Could not play a computer side in ${open.session}`)
		}
	}
	await publish(open, since, except)
}
