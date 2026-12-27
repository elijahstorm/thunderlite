<script lang="ts">
	import { fly } from 'svelte/transition'

	/** A deploy has landed since this tab loaded, and the match may need the new code. */
	let { onReload = () => location.reload() }: { onReload?: () => void } = $props()
</script>

<div
	class="fixed bottom-16 left-1/2 -translate-x-1/2 flex items-center gap-3 bg-sky-700 text-white text-sm px-4 py-2 rounded shadow-lg z-50"
	in:fly={{ y: 10 }}
	data-testid="stale-build-toast"
>
	<span>A new version of the game is out.</span>
	<button class="underline font-semibold" onclick={onReload} data-testid="stale-build-reload"
		>Reload</button
	>
</div>
