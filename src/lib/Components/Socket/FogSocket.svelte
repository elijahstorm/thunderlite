<script lang="ts">
	import { onDestroy, onMount, untrack } from 'svelte'
	import { get } from 'svelte/store'
	import { fade } from 'svelte/transition'
	import { addToast } from 'as-toast'
	import { updated } from '$app/state'
	import { openStage, showOn } from '#lib/Campaign/boardScript.ts'
	import BoardSkeleton from '#lib/Components/Feedback/BoardSkeleton.svelte'
	import { boardBusy } from '#lib/Engine/Animator/animator.ts'
	import { resetDesync, syncLocked } from '#lib/Engine/desync.ts'
	import { gameState } from '#lib/Engine/gameState.ts'
	import { turnTransitionActive } from '#lib/Engine/HUD/turnTransitionStore.ts'
	import type { SerializedAction } from '#lib/Engine/Interactor/serializedAction.ts'
	import { emitOutgoingAction, outgoingActions } from '#lib/Engine/outgoingActions.ts'
	import { setReferee } from '#lib/Engine/referee.ts'
	import { resetRelayBacklog, setRelayBacklog } from '#lib/Engine/relayBacklog.ts'
	import { RealtimeConnection } from '#lib/dontcode/realtimeClient.ts'
	import type { FogEvent, FogView } from '#lib/Game/fogView.ts'
	import { noteServiceBusy } from '#lib/Stores/serviceHealth.ts'
	import { installView, playOut, recountMatch } from './fogBoard'
	import { createFogLink } from './fogLink'
	import StaleBuildToast from './StaleBuildToast.svelte'
	import TurnClock from './TurnClock.svelte'

	/**
	 * GameSocket's counterpart for a match with fog, which the server runs: this browser
	 * sends moves and shows what comes back, and never holds what its player can't see.
	 */
	interface Props {
		map: () => MapObject | undefined
		gameSession: string
		userSession: string
		asyncGame?: boolean
		turnDeadline?: number | null
		aiTeams?: number[]
		children?: import('svelte').Snippet<[any]>
	}

	let {
		map,
		gameSession,
		userSession,
		asyncGame = false,
		turnDeadline = null,
		aiTeams = [],
		children,
	}: Props = $props()

	const POLL_MS = 1500
	/** With a working socket, looking is only for what a push lost. */
	const QUIET_POLL_MS = 30_000
	const PRESENCE_MS = 90_000

	const url = untrack(() => `/api/game/${gameSession}/fog`)
	const channels = untrack(() => [`game:${gameSession}`, `seat:${gameSession}:${userSession}`])

	let requestRedraw = $state(0)
	let ready = $state(false)
	let outdated = $state(false)
	let deadline = $state(untrack(() => turnDeadline))
	let realtime: RealtimeConnection | null = null
	let socketUp = false
	let lastLook = Date.now()
	let lastHeard = Date.now()
	let toldBusy = false
	let warned: number[] = []
	let timer: ReturnType<typeof setInterval> | null = null
	let unsubscribe: (() => void) | null = null

	const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

	/** Nothing moving, and no turn banner over the board. */
	const idle = async () => {
		// A new turn raises its banner on the next tick.
		await pause(0)
		while (get(boardBusy) || get(turnTransitionActive)) await pause(30)
	}

	const showResults = async () => {
		const full = await fetch(`${url}?full=1`)
			.then((res) => (res.ok ? res.json() : null))
			.catch(() => null)
		if (full) recountMatch(full.mapHash, full.seed, full.actions)
	}

	const install = async (view: FogView, animate: boolean) => {
		const board = map()
		if (!board) return
		if (view.match.phase === 'gameOver' && get(gameState).phase !== 'gameOver') await showResults()
		installView(board, view, animate)
		requestRedraw = performance.now()
		if (ready) return
		ready = true
		openStage(board)
	}

	const link = createFogLink({
		url,
		fetch: (input, init) => fetch(input, init),
		screen: {
			idle,
			install,
			play: async (play) => {
				const board = map()
				if (board) await playOut(board, play)
				requestRedraw = performance.now()
			},
			show: (blocks) => {
				const board = map()
				if (board) for (const events of blocks) showOn(board, events)
			},
			watched: () => !document.hidden,
			hold: (held) => syncLocked.set(held),
			owed: (moves) => {
				setRelayBacklog(moves)
				if (moves === 0) toldBusy = false
			},
			busy: (seconds) => {
				noteServiceBusy(seconds)
				if (toldBusy) return
				toldBusy = true
				addToast('Servers are busy. Holding your move and retrying.', 'warn')
			},
			deadline: (at) => (deadline = at),
			outdated: () => (outdated = true),
		},
	})

	const look = (cheap: boolean) => {
		lastLook = Date.now()
		void link.poll(cheap)
	}

	const tick = () => {
		const now = Date.now()
		// A computer's turn is played by whoever asks, so don't settle for "nothing new".
		const waitingOnCpu = aiTeams.includes(get(gameState).currentTeam)
		const every = socketUp && !waitingOnCpu ? Math.max(QUIET_POLL_MS, link.pollAfterMs()) : POLL_MS
		if (get(gameState).phase === 'playing' && now - lastLook >= every) {
			look(socketUp && !waitingOnCpu)
		}
		if (socketUp && now - lastHeard >= PRESENCE_MS) {
			lastHeard = now
			void checkPresence()
		}
	}

	/** Who the room is waiting for, asked only once it has gone quiet. */
	const checkPresence = async () => {
		const data = (await fetch(`/api/game/${gameSession}/heartbeat`, { method: 'POST' })
			.then((res) => (res.ok ? res.json() : null))
			.catch(() => null)) as {
			waiting?: { team: number | null; sinceMs: number; graceMs: number }[]
		} | null
		for (const { team, sinceMs, graceMs } of data?.waiting ?? []) {
			if (team === null || warned.includes(team)) continue
			warned.push(team)
			const left = Math.max(1, Math.ceil((graceMs - sinceMs) / 1000))
			addToast(
				`A player lost connection. Their side forfeits in ${left}s unless they return.`,
				'warn'
			)
		}
	}

	const connect = async () => {
		const conn = new RealtimeConnection({
			channels,
			onStatus: (connected) => {
				socketUp = connected
				if (connected) look(false)
			},
		})
		// Any player can write here, so it says no more than "look again".
		conn.subscribe(channels[0], () => {
			if (Date.now() - lastLook >= 1000) look(false)
		})
		conn.subscribe(channels[1], ({ payload }) => {
			lastHeard = Date.now()
			link.hear((payload as { events?: FogEvent[] })?.events)
		})
		realtime = conn
		// Without realtime, looking every so often carries the match.
		await conn.open().catch(() => conn.close())
	}

	// Before the board below mounts: until the first view it has no units to act with.
	$effect.pre(() => {
		resetDesync()
		resetRelayBacklog()
		syncLocked.set(true)
	})

	onMount(() => {
		setReferee({ ruling: link.ruling })
		let primed = false
		unsubscribe = outgoingActions.subscribe((action: SerializedAction | null) => {
			// The store repeats its last value to a new subscriber: another match's move.
			if (!primed) return void (primed = true)
			if (!action) return
			lastHeard = Date.now()
			link.send(action)
		})
		look(false)
		timer = setInterval(tick, 500)
		void connect()
	})

	onDestroy(() => {
		link.close()
		setReferee(null)
		syncLocked.set(false)
		resetRelayBacklog()
		unsubscribe?.()
		if (timer) clearInterval(timer)
		realtime?.close()
	})

	const socket = { send: () => {} } as unknown as WebSocket
	const endTurn = () => emitOutgoingAction({ kind: 'end-turn' })
</script>

{#if !ready}
	<div out:fade={{ duration: 150 }}>
		<BoardSkeleton />
	</div>
{/if}

{@render children?.({ socket, requestRedraw, aiTeams, isAiDriver: false, endTurn })}

{#if asyncGame && deadline != null}
	<TurnClock {deadline} />
{/if}
{#if outdated || updated.current}
	<StaleBuildToast />
{/if}
