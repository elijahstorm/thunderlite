import { afterEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { isRunReady } from '#lib/Components/Socket/relayRun.ts'
import { recordMatch } from '#lib/Database/recordMatch.ts'
import { recordedMatchId } from '#lib/Game/matchRecord.ts'
import { get } from 'svelte/store'
import type { MatchResult } from '#lib/Engine/matchEnd.ts'

const live = { asyncGame: false, matchOver: false, maxBatch: 50 }
const hit = { kind: 'attack', from: 0, to: 1 } as const

describe('when a turn goes to the log', () => {
	it('waits for the handover while the match is on', () => {
		expect(isRunReady([hit], live)).toBe(false)
		expect(isRunReady([hit, { kind: 'end-turn' }], live)).toBe(true)
		expect(isRunReady([hit], { ...live, maxBatch: 1 })).toBe(true)
		expect(isRunReady([hit], { ...live, asyncGame: true })).toBe(true)
	})

	it('goes at once when it ended the match', () => {
		expect(isRunReady([hit], { ...live, matchOver: true })).toBe(true)
		expect(isRunReady([], { ...live, matchOver: true })).toBe(false)
	})

	it('is pumped by the match ending, since no later action will do it', () => {
		const source = readFileSync('src/lib/Components/Socket/GameSocket.svelte', 'utf-8')
		expect(source).toMatch(/gameState\.subscribe\([^}]*'gameOver'\) pumpRelay\(\)/)
	})
})

describe('reporting a result', () => {
	const result = {
		mode: 'online',
		sessionId: 'room',
		winner: 0,
		turns: 3,
		players: [{ team: 0, isLocal: true, isCpu: false, outcome: 'win' }],
	} as unknown as MatchResult
	const answer = (status: number, body: unknown) => new Response(JSON.stringify(body), { status })

	afterEach(() => {
		vi.useRealTimers()
		vi.unstubAllGlobals()
	})

	it('asks again until the deciding turn is in the log', async () => {
		vi.useFakeTimers()
		const fetch = vi
			.fn()
			.mockResolvedValueOnce(answer(409, { pending: true }))
			.mockResolvedValueOnce(answer(409, { pending: true }))
			.mockResolvedValueOnce(answer(200, { matchId: 12 }))
		vi.stubGlobal('fetch', fetch)
		recordMatch(result)
		await vi.advanceTimersByTimeAsync(5_000)
		expect(fetch).toHaveBeenCalledTimes(3)
		expect(get(recordedMatchId)).toBe(12)
	})

	it('gives up on a refusal, and on a log that never ends', async () => {
		vi.useFakeTimers()
		const refused = vi.fn(async () => answer(409, { message: 'no' }))
		vi.stubGlobal('fetch', refused)
		recordMatch(result)
		await vi.advanceTimersByTimeAsync(60_000)
		expect(refused).toHaveBeenCalledTimes(1)

		const never = vi.fn(async () => answer(409, { pending: true }))
		vi.stubGlobal('fetch', never)
		recordMatch(result)
		await vi.advanceTimersByTimeAsync(120_000)
		expect(never).toHaveBeenCalledTimes(6)
	})
})
