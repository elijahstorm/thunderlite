import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { flushSync, mount, unmount } from 'svelte'
import { syncLocked } from '#lib/Engine/desync.ts'
import GameStateManager from '#lib/Engine/GameStateManager.svelte'
import { gameState } from '#lib/Engine/gameState.ts'
import { turnTransitionActive } from '#lib/Engine/HUD/turnTransitionStore.ts'

let view: ReturnType<typeof mount>
const endTurn = vi.fn()

beforeEach(() => {
	vi.useFakeTimers()
	endTurn.mockClear()
})
afterEach(async () => {
	await unmount(view)
	syncLocked.set(false)
	vi.useRealTimers()
})

const waitingBoard = () => {
	syncLocked.set(true)
	const map = {
		cols: 2,
		rows: 1,
		layers: {
			ground: [
				{ type: 0, state: 0 },
				{ type: 0, state: 0 },
			],
			sky: [null, null],
			units: [null, null],
			buildings: [null, null],
		},
		highlights: [],
		route: [],
	} as unknown as MapObject
	view = mount(GameStateManager, {
		target: document.body,
		props: {
			interactor: undefined,
			map,
			gameSession: 'room',
			fogged: true,
			endTurnAction: endTurn,
		},
	})
	gameState.update((state) => ({
		...state,
		phase: 'playing',
		currentTeam: 0,
		players: [0, 1].map((team) => ({
			team,
			name: `${team}`,
			money: 0,
			hasLost: false,
			hasFielded: true,
		})) as typeof state.players,
	}))
	turnTransitionActive.set(false)
	flushSync()
	return map
}
const unlock = () => {
	turnTransitionActive.set(false)
	syncLocked.set(false)
	flushSync()
}

it('never ends a turn on a board that is still waiting for its units', async () => {
	waitingBoard()
	await vi.advanceTimersByTimeAsync(60_000)
	expect(endTurn).not.toHaveBeenCalled()

	// The real board turns up with nothing left to do on it.
	unlock()
	await vi.advanceTimersByTimeAsync(1000)
	expect(endTurn).toHaveBeenCalledTimes(1)
})

it('starts the idle clock once there is a board to play on', async () => {
	const map = waitingBoard()
	await vi.advanceTimersByTimeAsync(60_000)
	map.layers.units[0] = { type: 0, state: 0, team: 0 }
	unlock()
	await vi.advanceTimersByTimeAsync(25_000)
	expect(endTurn).not.toHaveBeenCalled()
	await vi.advanceTimersByTimeAsync(6000)
	expect(endTurn).toHaveBeenCalledTimes(1)
})
