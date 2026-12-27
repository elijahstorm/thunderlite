// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createFogLink, type FogScreen } from '#lib/Components/Socket/fogLink.ts'
import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
import type { FogEvent, FogView } from '#lib/Game/fogView.ts'

type Reply = { status?: number; body?: object; headers?: Record<string, string> } | 'offline'

const match = (turnNumber: number) => ({ turnNumber }) as FogView['match']
const view = (turnNumber: number): FogView => ({
	board: { units: [null, null], buildings: [], ground: [], sky: [] },
	match: match(turnNumber),
})
const full = (id: number): FogEvent => ({ id, after: id, view: view(id) })
const event = (id: number, extra: Partial<FogEvent> = {}): FogEvent => ({
	id,
	after: id - 1,
	patch: { match: match(id) },
	...extra,
})
const answer = (events: FogEvent[], extra: object = {}): Reply => ({
	body: { events, lastEventId: events.at(-1)?.id ?? -1, ...extra },
})

let replies: Reply[]
let sent: { method: string; query: string; body?: { event: SerializedAction; clientSeq: number } }[]
let log: string[]
let watched: boolean

const open = () => {
	const screen: FogScreen = {
		idle: async () => {},
		play: async (play) => void log.push(`play ${play.kind}`),
		install: (seen) => void log.push(`board ${seen.match.turnNumber}`),
		show: () => void log.push('show'),
		watched: () => watched,
		hold: (held) => void log.push(held ? 'hold' : 'free'),
		owed: () => {},
		busy: () => void log.push('busy'),
		deadline: () => {},
		outdated: () => void log.push('outdated'),
	}
	return createFogLink({
		url: '/fog',
		screen,
		wait: () => new Promise((resolve) => setTimeout(resolve, 0)),
		fetch: (async (url: string, init?: RequestInit) => {
			sent.push({
				method: init?.method ?? 'GET',
				query: url.split('?')[1] ?? '',
				...(init?.body ? { body: JSON.parse(init.body as string) } : {}),
			})
			const reply = replies.shift() ?? answer([])
			if (reply === 'offline') throw new Error('offline')
			return new Response(JSON.stringify(reply.body ?? {}), {
				status: reply.status ?? 200,
				headers: reply.headers,
			})
		}) as typeof fetch,
	})
}
const boards = () => log.filter((line) => line.startsWith('board'))
const settle = () => new Promise((resolve) => setTimeout(resolve, 40))
const wait1: SerializedAction = { kind: 'wait', tile: 1 }

beforeEach(() => {
	replies = []
	sent = []
	log = []
	watched = true
	vi.useRealTimers()
})

describe('listening', () => {
	it('starts from a full view and follows on from it', async () => {
		const link = open()
		replies = [answer([full(4)])]
		await link.poll()
		link.hear([event(5, { play: { kind: 'blasts', tiles: [1] } })])
		await settle()
		expect(log.filter((l) => l !== 'free')).toEqual(['board 4', 'play blasts', 'board 5'])
	})

	it('takes in nothing twice', async () => {
		const link = open()
		replies = [answer([full(4)])]
		await link.poll()
		link.hear([event(5)])
		link.hear([event(5)])
		await settle()
		expect(boards()).toEqual(['board 4', 'board 5'])
	})

	it('asks for what it missed when something in between is missing', async () => {
		const link = open()
		replies = [answer([full(4)]), answer([full(7)])]
		await link.poll()
		link.hear([event(7)])
		await settle()
		expect(sent.map(({ query }) => query)).toEqual(['', 'since=4'])
		expect(boards().at(-1)).toBe('board 7')
	})

	it('jumps ahead instead of acting it out when nobody is looking', async () => {
		const link = open()
		replies = [answer([full(4)])]
		await link.poll()
		watched = false
		link.hear([event(5, { play: { kind: 'blasts', tiles: [1] } })])
		await settle()
		expect(log).not.toContain('play blasts')
		expect(boards().at(-1)).toBe('board 5')
	})
})

describe('sending', () => {
	const ready = async () => {
		const link = open()
		replies = [answer([full(4)], { clientSeq: 2 })]
		await link.poll()
		await settle()
		sent = []
		log = []
		return link
	}

	it('sends one at a time, in order, and says what a move came to', async () => {
		const link = await ready()
		const went = { kind: 'move', from: 0, to: 1, path: [0, 1], blocked: 2 }
		replies = [
			answer([event(5, { mine: true })], { action: went, clientSeq: 3 }),
			answer([event(6, { mine: true })], { action: wait1, clientSeq: 4 }),
		]
		link.send({ kind: 'move', from: 0, to: 3, path: [0, 1, 2, 3] })
		const ruling = link.ruling()
		link.send(wait1)
		expect(await ruling).toEqual(went)
		await settle()
		expect(sent.map((s) => s.body?.clientSeq)).toEqual([2, 3])
		// Not between the two: the board on screen was already ahead of the first answer.
		expect(boards()).toEqual(['board 6'])
	})

	it.each<[string, Reply]>([
		['a dropped connection', 'offline'],
		['a server error', { status: 503 }],
		['a busy server', { status: 429, headers: { 'retry-after': '1' } }],
	])('sends the same move again after %s', async (_, first) => {
		const link = await ready()
		replies = [first, answer([event(5, { mine: true })], { action: wait1, clientSeq: 3 })]
		link.send(wait1)
		expect(await link.ruling()).toEqual(wait1)
		expect(sent.map((s) => s.body?.clientSeq)).toEqual([2, 2])
	})

	it('picks up the count the server gives it', async () => {
		const link = await ready()
		replies = [
			{ status: 409, body: { expected: 9 } },
			answer([event(5, { mine: true })], { action: wait1, clientSeq: 10 }),
		]
		link.send(wait1)
		await settle()
		expect(sent.map((s) => s.body?.clientSeq)).toEqual([2, 9])
	})

	it.each([403, 422])('drops everything and starts over on a %s', async (status) => {
		const link = await ready()
		replies = [{ status }, answer([full(5)])]
		link.send(wait1)
		const first = link.ruling()
		link.send({ kind: 'end-turn' })
		expect(await first).toBeNull()
		await settle()
		expect(sent.map((s) => s.method)).toEqual(['POST', 'GET'])
		expect(sent[1].query).toBe('')
		expect(boards()).toEqual(['board 5'])
		expect(log.at(-1)).toBe('free')
	})

	it("doesn't take another tab's move for its own", async () => {
		const link = await ready()
		const other = { kind: 'attack', from: 5, to: 6 }
		replies = [answer([], { action: other, clientSeq: 3 }), answer([full(5)])]
		link.send({ kind: 'attack', from: 7, to: 8 })
		expect(await link.ruling()).toBeNull()
		await settle()
		expect(boards()).toEqual(['board 5'])
	})

	it('holds the board from ending the turn until the next one is on it', async () => {
		const link = await ready()
		replies = [
			answer([event(5, { mine: true }), event(6)], { action: { kind: 'end-turn' }, clientSeq: 3 }),
		]
		link.send({ kind: 'end-turn' })
		await settle()
		expect(log).toEqual(['hold', 'board 5', 'free', 'board 6', 'free'])
	})
})
