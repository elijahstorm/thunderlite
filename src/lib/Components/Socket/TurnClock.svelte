<script lang="ts">
	import { onMount } from 'svelte'
	import { formatTimeLeft } from '#lib/Game/asyncConfig.ts'

	/** The async turn clock: how long the side on turn has left. */
	let { deadline }: { deadline: number } = $props()

	let now = $state(Date.now())
	const left = $derived(deadline - now)

	onMount(() => {
		const timer = setInterval(() => (now = Date.now()), 1000)
		return () => clearInterval(timer)
	})
</script>

<div
	class="fixed top-2 left-1/2 -translate-x-1/2 flex items-center gap-1.5 text-xs font-mono px-3 py-1.5 rounded-full shadow z-40 pointer-events-none {left <
	3 * 60 * 60 * 1000
		? 'bg-red-600 text-white'
		: 'bg-black/70 text-white'}"
	data-testid="turn-clock"
	title="Time left to finish the current turn"
>
	<svg viewBox="0 0 24 24" width="12" height="12" fill="currentColor" aria-hidden="true">
		<path
			d="M6 2h12v2l-4.5 4.5a2 2 0 0 0 0 3L18 16v2h.5a1 1 0 1 1 0 2h-13a1 1 0 1 1 0-2H6v-2l4.5-4.5a2 2 0 0 0 0-3L6 4V2z"
		/>
	</svg>
	{formatTimeLeft(left)}
</div>
