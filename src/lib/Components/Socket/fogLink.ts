import {
	actionFingerprint,
	type SerializedAction,
} from '#lib/Engine/Interactor/serializedAction.ts'
import { patched, type FogEvent, type FogPlay, type FogView } from '#lib/Game/fogView.ts'

/**
 * fogLink: one player's line to a match the server runs. Sends their moves one at a time
 * and in order, and plays back what they are told they saw. Knows nothing of the board
 * itself, which it reaches through `screen`.
 */

export type FogScreen = {
	/** Resolves once nothing is moving on the board. */
	idle: () => Promise<void>
	play: (play: FogPlay) => Promise<void>
	install: (view: FogView, animate: boolean) => void | Promise<void>
	show: (events: FogEvent['show'] & object) => void
	/** Worth acting out, or is nobody looking? */
	watched: () => boolean
	/** The player's own moves have to wait for the server. */
	hold: (held: boolean) => void
	owed: (moves: number) => void
	busy: (seconds: number) => void
	deadline: (at: number | null) => void
	/** The site has moved on; this page has to be reloaded. */
	outdated: () => void
}

type Answer = {
	events: FogEvent[]
	lastEventId: number
	clientSeq?: number
	turnDeadline?: number | null
	pollAfterMs?: number
	action?: SerializedAction | null
}

type Entry = { action: SerializedAction; settle: (ruling: SerializedAction | null) => void }

const RETRY_MS = [250, 750, 2000, 5000]
const MAX_WAIT_MS = 20_000
/** This far behind, the board jumps to where the match is instead of acting it out. */
const MAX_PLAYS = 24

const isAnswerTo = (asked: SerializedAction, ruled: SerializedAction): boolean => {
	if (asked.kind === 'move') {
		return (
			(ruled.kind === 'move' && ruled.from === asked.from) ||
			(ruled.kind === 'wait' && ruled.tile === asked.from)
		)
	}
	if (asked.kind === 'end-turn' || asked.kind === 'surrender') return ruled.kind === asked.kind
	return actionFingerprint(ruled) === actionFingerprint(asked)
}

export const createFogLink = ({
	url,
	screen,
	fetch,
	wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
}: {
	url: string
	screen: FogScreen
	fetch: typeof globalThis.fetch
	wait?: (ms: number) => Promise<unknown>
}) => {
	let view: FogView | null = null
	/** The last event taken in, on screen or waiting to be. Null: ask for everything. */
	let last: number | null = null
	let clientSeq = 0
	let closed = false
	let polling: Promise<void> | null = null
	let sending = false
	let playing: Promise<void> | null = null
	let stale = false
	let pollAfterMs = 0
	const outbox: Entry[] = []
	const queue: FogEvent[] = []
	let lastRuling: Promise<SerializedAction | null> = Promise.resolve(null)

	/** Take in what follows what we have. False if something in between is missing. */
	const accept = (events: readonly FogEvent[]): boolean => {
		for (const event of events) {
			if (event.view) {
				queue.length = 0
				last = event.id
			} else {
				if (last === null || event.after > last) return false
				if (event.id <= last) continue
				last = event.id
			}
			queue.push(event)
		}
		if (queue.length > 0) playing ??= playQueue().finally(() => (playing = null))
		return true
	}

	/** The board on screen can be replaced: nothing moves, and nothing is owed. */
	const settled = async (): Promise<void> => {
		do {
			while (outbox.length > 0 && !closed) await wait(30)
			await screen.idle()
		} while (outbox.length > 0 && !closed)
	}

	const install = async (animate: boolean): Promise<void> => {
		if (!view || !stale || closed) return
		stale = false
		await screen.install(view, animate)
		screen.hold(false)
	}

	const playQueue = async (): Promise<void> => {
		while (queue.length > 0 && !closed) {
			const acted = queue.filter((event) => event.play).length <= MAX_PLAYS && screen.watched()
			const [event] = queue
			if (event.view) {
				await settled()
				if (queue[0] !== event) continue
				view = event.view
				stale = true
				await install(false)
			} else if (view && !event.mine) {
				await settled()
				// The moves before this one, if they haven't been put on the board yet.
				await install(acted)
				await screen.idle()
				if (queue[0] !== event) continue
				if (event.play && acted) await screen.play(event.play)
				if (queue[0] !== event) continue
				view = patched(view, event.patch!)
				stale = true
				await install(acted)
			} else if (view) {
				view = patched(view, event.patch!)
				stale = true
			}
			if (event.show) screen.show(event.show)
			if (queue[0] === event) queue.shift()
		}
		await settled()
		if (queue.length > 0) return playQueue()
		await install(screen.watched())
	}

	const take = (answer: Answer): void => {
		// An answer that was overtaken on the way must not wind the count back.
		clientSeq = Math.max(clientSeq, answer.clientSeq ?? 0)
		if (answer.turnDeadline !== undefined) screen.deadline(answer.turnDeadline)
		pollAfterMs = answer.pollAfterMs ?? pollAfterMs
		if (!accept(answer.events)) {
			last = null
			void poll()
		}
	}

	const read = async (cheap: boolean): Promise<void> => {
		const since = last === null ? '' : `since=${last}${cheap ? '&cursor=1' : ''}`
		const res = await fetch(`${url}?${since}`).catch(() => null)
		if (closed || !res) return
		if (res.status === 426 || res.status === 404) return screen.outdated()
		if (res.status === 429) {
			screen.busy(Number(res.headers.get('retry-after')) || 2)
			return
		}
		if (!res.ok) return
		const answer = (await res.json()) as Answer
		// A move made meanwhile brings its own news, with a newer count.
		if (outbox.length > 0) return
		take(answer)
	}

	const poll = (cheap = false): Promise<void> => {
		if (closed || outbox.length > 0) return Promise.resolve()
		return (polling ??= read(cheap).finally(() => (polling = null)))
	}

	/** The server's board isn't ours: drop what was built on it and start over from theirs. */
	const startOver = (): void => {
		for (const entry of outbox.splice(0)) entry.settle(null)
		screen.owed(0)
		last = null
		void poll()
	}

	/** One attempt at the oldest unsent move. Answers how long to wait before the next. */
	const attempt = async (entry: Entry, tries: number): Promise<number> => {
		const backoff = RETRY_MS[Math.min(tries, RETRY_MS.length - 1)]
		const res = await fetch(url, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ event: entry.action, clientSeq, since: last }),
			keepalive: entry.action.kind === 'surrender',
		}).catch(() => null)
		if (!res) return backoff
		if (res.status === 409) {
			clientSeq = ((await res.json()) as { expected: number }).expected
			return 0
		}
		if (res.status === 429) {
			const seconds = Number(res.headers.get('retry-after')) || 2
			screen.busy(seconds)
			return Math.min(seconds * 1000, MAX_WAIT_MS)
		}
		if (res.status >= 500) return backoff
		if (!res.ok) {
			if (res.status === 426) screen.outdated()
			startOver()
			return 0
		}
		const answer = (await res.json()) as Answer
		const ruled = answer.action ?? null
		if (ruled && !isAnswerTo(entry.action, ruled)) {
			// Another tab's move sits where this one was meant to go.
			clientSeq = answer.clientSeq ?? clientSeq
			startOver()
			return 0
		}
		outbox.shift()
		screen.owed(outbox.length)
		entry.settle(ruled)
		take(answer)
		return 0
	}

	const pump = async (): Promise<void> => {
		if (sending) return
		sending = true
		for (let tries = 0; outbox.length > 0 && !closed; tries++) {
			const [entry] = outbox
			const pause = await attempt(entry, tries)
			if (pause > 0) await wait(pause)
			if (outbox[0] !== entry) tries = -1
		}
		sending = false
	}

	return {
		send: (action: SerializedAction): void => {
			lastRuling = new Promise((settle) => outbox.push({ action, settle }))
			screen.owed(outbox.length)
			if (action.kind === 'end-turn') screen.hold(true)
			void pump()
		},
		ruling: () => lastRuling,
		/** What the server pushed: news if it follows on from what we have, else a nudge. */
		hear: (events: readonly FogEvent[] | undefined): void => {
			if (outbox.length > 0) return
			if (!events?.length || last === null || !accept(events)) void poll()
		},
		poll,
		pollAfterMs: () => pollAfterMs,
		view: () => view,
		close: (): void => {
			closed = true
			for (const entry of outbox.splice(0)) entry.settle(null)
		},
	}
}
