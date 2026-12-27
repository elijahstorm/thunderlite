<script lang="ts">
	import { browser } from '$app/env'
	import PoweredByDontCode from '#lib/Components/Branding/PoweredByDontCode.svelte'
	import ChatSocket from '#lib/Components/Socket/ChatSocket.svelte'
	import ChatList from '#lib/Components/Widgets/Social/Chat/ChatList.svelte'
	import ChatRoom from '#lib/Components/Widgets/Social/Chat/ChatRoom.svelte'
	import { openDmWith } from '#lib/Stores/openDm.ts'
	// Width the in-game HUD rail is currently occupying (0 outside a match). The
	// chat dock lives in the same bottom-right corner the rail owns, so it slides
	// clear of it rather than parking a white slab over the turn controls. We take
	// the painted width when it is wider than the reserved gutter — a rail that
	// overlays the board on a narrow viewport reserves only its collapsed width.
	import { hudGutter, hudRailWidth } from '#lib/Engine/HUD/hudInsets.ts'
	import { onDestroy } from 'svelte'
	import { writable } from 'svelte/store'
	interface Props {
		children?: import('svelte').Snippet
	}

	let { children }: Props = $props()

	let railInset = $derived(Math.max($hudGutter, $hudRailWidth))

	let auth = $state(writable<string | null>(null))

	let showChatList = $state(false)
	let showChat = $state(false)
	let chattingWith: string | null = $state(null)

	const openChat = (auth: string) => {
		chattingWith = auth
		showChat = true
	}

	// Any descendant (game roster, group chat, profile) can request a DM by
	// setting the shared store; we pop it open and clear the request.
	const stopDmRequests = openDmWith.subscribe((target) => {
		if (target) {
			openChat(target)
			openDmWith.set(null)
		}
	})
	onDestroy(stopDmRequests)

	if (browser) {
		import('#lib/dontcode/client.ts').then((session) => (auth = session.userAuth))
	}
</script>

{@render children?.()}

<div class="fixed bottom-3 left-3 z-40 hidden sm:block">
	<PoweredByDontCode variant="badge" />
</div>

<ChatSocket>
	{#snippet children({ socketMessages })}
		<section
			class="fixed sm:block right-4 mr-[var(--hud-gutter)] z-50 rounded-t-xl overflow-clip transition-all border border-border border-b-0 bg-surface shadow-lg"
			style="--hud-gutter: {railInset}px"
			class:-bottom-96={!showChatList}
			class:bottom-0={showChatList}
			class:hidden={showChat}
		>
			<ChatList
				{socketMessages}
				highlight={!showChatList}
				ontoggle={() => (showChatList = !showChatList)}
				onchat={(auth) => openChat(auth)}
			/>
		</section>

		{#if chattingWith && $auth}
			<section
				class="fixed sm:right-96 sm:mr-[var(--hud-gutter)] z-50 translate-y-1 w-full max-w-full sm:max-w-[440px] sm:w-[440px] rounded-t-xl overflow-clip transition-all border border-border border-b-0 bg-surface shadow-lg"
				style="--hud-gutter: {railInset}px"
				class:hidden={!showChat}
				class:sm:block={!showChat}
				class:sm:-bottom-96={!showChat}
				class:bottom-0={showChat}
				class:sm:right-4={showChat}
				class:right-0={showChat}
			>
				{#key chattingWith}
					<ChatRoom
						{socketMessages}
						source={$auth}
						target={chattingWith}
						highlight={!showChat}
						ontoggle={() => (showChat = !showChat)}
					/>
				{/key}
			</section>
		{/if}
	{/snippet}
</ChatSocket>
