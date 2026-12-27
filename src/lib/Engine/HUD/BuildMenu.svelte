<script lang="ts">
	import { onDestroy, onMount } from 'svelte'
	import { addToast } from 'as-toast'
	import { gameState } from '../gameState'
	import { spriteStore } from '#lib/Sprites/spriteStore.ts'
	import { buildableUnits, canDeployFromFactory, type BuildableUnit } from '../build'
	import { buildableAdjacentTiles } from '../modifiers/builder'
	import { beginBuildPlacement, commitFactoryBuild } from '../Interactor/interactor'
	import { walletOf } from '../wallet'
	import { buildMenuState, closeBuildMenu } from './buildMenuStore'
	import UnitSpritePreview from './UnitSpritePreview.svelte'

	interface Props {
		map?: MapObject | undefined
	}

	let { map = undefined }: Props = $props()

	// The unit currently hovered in the grid — its preview cycles through the four
	// facing directions while pointed at, idle (front-facing still) otherwise.
	let hoveredType = $state<number | null>(null)

	const menu = $derived($buildMenuState)
	const game = $derived($gameState)
	const currentPlayer = $derived(game.players.find((p) => p.team === game.currentTeam))
	// In builder mode the funds come from the Warmachine's own wallet, and it can
	// build any unit type regardless of which factories the player owns.
	const builderUnit = $derived(
		menu.open && menu.mode === 'builder' && map && menu.buildingTile != null
			? (map.layers.units[menu.buildingTile] ?? null)
			: null
	)
	const isBuilder = $derived(menu.mode === 'builder')
	const budget = $derived(
		isBuilder ? (builderUnit ? walletOf(builderUnit) : 0) : (currentPlayer?.money ?? 0)
	)
	// Whether a chosen unit type actually has somewhere to land: for a Warmachine
	// that's any legal adjacent tile; for a factory it's the factory tile itself
	// (so a ship needs a Shore factory, and an occupied factory can't build). Plain
	// function (not a derived): it reads `map`/`menu`/`isBuilder` at call time, and
	// because `buildableUnits` calls it synchronously while `entries` is computed,
	// those reads are tracked as dependencies of the `entries` derived below.
	const hasSpaceFor = (type: number): boolean => {
		if (!map || menu.buildingTile == null) return false
		return isBuilder
			? buildableAdjacentTiles(map, menu.buildingTile, type).length > 0
			: canDeployFromFactory(map, menu.buildingTile, type)
	}
	const entries = $derived(
		menu.open && currentPlayer
			? buildableUnits(
					currentPlayer,
					isBuilder ? { budget, ignoreControls: true, hasSpaceFor } : { hasSpaceFor }
				)
			: []
	)

	const typeOrder = ['ground', 'air', 'sea'] as const
	const typeLabel: Record<(typeof typeOrder)[number], string> = {
		ground: 'Ground',
		air: 'Air',
		sea: 'Sea',
	}
	const columns = $derived(
		typeOrder
			.map((type) => ({
				type,
				label: typeLabel[type],
				units: entries.filter((entry) => entry.data.type === type),
			}))
			.filter((column) => column.units.length > 0)
	)

	const handleSelect = (entry: BuildableUnit) => {
		if (!entry.buildable) return
		if (!map) return
		if (menu.buildingTile == null || menu.team == null) return

		// Builder (Warmachine): don't deploy immediately. Close the menu and hand off
		// to the board's directional picker, which highlights every adjacent tile the
		// chosen unit can legally stand on and lets the player pick a cardinal
		// direction. The build chime fires there once a tile is confirmed.
		if (menu.mode === 'builder') {
			closeBuildMenu()
			if (!beginBuildPlacement(map, menu.buildingTile, menu.team, entry.type)) {
				addToast('No space to deploy unit', 'warn')
			}
			return
		}

		// Committed as an action (not a bare `spawnBuiltUnit`) so the build relays to
		// an online opponent and picks up applyAction's chime, "Built" stat, stealth
		// bookkeeping and win-condition pass — the direct spawn this used to do
		// applied only to this client's board.
		if (!commitFactoryBuild(map, menu.buildingTile, entry.type)) {
			addToast('No space to deploy unit', 'warn')
			return
		}
		closeBuildMenu()
	}

	const handleCancel = () => closeBuildMenu()

	const onKey = (evt: KeyboardEvent) => {
		if (!menu.open) return
		if (evt.key === 'Escape') {
			evt.preventDefault()
			handleCancel()
		}
	}

	onMount(() => {
		if (typeof window !== 'undefined') window.addEventListener('keydown', onKey)
	})
	onDestroy(() => {
		if (typeof window !== 'undefined') window.removeEventListener('keydown', onKey)
	})
</script>

{#if menu.open}
	<div
		class="fixed inset-0 z-[60] flex items-center justify-center bg-black/60"
		data-testid="build-menu"
		role="dialog"
		aria-modal="true"
	>
		<!-- Backdrop: clicking the dimmed area outside the panel dismisses the menu,
		     same as Cancel/Escape. A button (rather than a click handler on the
		     overlay div) so it is a real interactive element; tabindex -1 keeps it
		     out of the tab order since Escape and Cancel already cover keyboards. -->
		<button
			type="button"
			class="absolute inset-0 cursor-default"
			aria-label="Close build menu"
			tabindex="-1"
			data-testid="build-menu-backdrop"
			onclick={handleCancel}
		></button>

		<div class="relative bg-neutral-900 text-white rounded p-4 max-w-3xl w-auto shadow-2xl">
			<div class="flex items-center justify-between mb-3">
				<h2 class="text-base font-mono">Build Unit</h2>
				<button
					type="button"
					class="px-2 py-1 rounded bg-neutral-700 text-sm font-mono hover:bg-neutral-600"
					data-testid="build-menu-cancel"
					onclick={handleCancel}
				>
					Cancel
				</button>
			</div>

			<div class="text-xs font-mono mb-2 opacity-75">
				{isBuilder ? 'Holdings' : 'Money'}: ${budget}
			</div>

			{#if entries.length === 0}
				<div class="text-sm font-mono opacity-75 py-4 text-center">
					No buildable units available.
				</div>
			{:else}
				<div class="flex gap-3 max-h-96 overflow-y-auto">
					{#each columns as column (column.type)}
						<div class="flex flex-col gap-2 w-[16rem] shrink-0">
							<div
								class="text-xs font-mono uppercase tracking-wide opacity-60 px-1 sticky top-0 bg-neutral-900 py-1"
							>
								{column.label}
							</div>
							{#each column.units as entry (entry.type)}
								<button
									type="button"
									class="flex items-center gap-2 px-2 py-2 rounded bg-neutral-800 text-left font-mono text-sm border border-neutral-700 hover:border-white disabled:opacity-40 disabled:cursor-not-allowed disabled:hover:border-neutral-700"
									data-testid={`build-option-${entry.type}`}
									disabled={!entry.buildable}
									title={!entry.controlled
										? `Requires ${entry.data.type} control`
										: !entry.affordable
											? `Need $${entry.cost}`
											: !entry.hasSpace
												? entry.data.type === 'sea'
													? 'Needs a shore factory to launch'
													: 'No room to deploy'
												: entry.data.name}
									onclick={() => handleSelect(entry)}
									onmouseenter={() => (hoveredType = entry.type)}
									onmouseleave={() => {
										if (hoveredType === entry.type) hoveredType = null
									}}
									onfocus={() => (hoveredType = entry.type)}
									onblur={() => {
										if (hoveredType === entry.type) hoveredType = null
									}}
								>
									<div
										class="w-10 h-10 overflow-hidden bg-black/40 flex items-center justify-center shrink-0"
									>
										<UnitSpritePreview
											image={$spriteStore['units']?.[entry.type]?.[menu.team ?? 0]}
											type={entry.type}
											size={40}
											rotate={hoveredType === entry.type}
										/>
									</div>
									<div class="flex flex-col">
										<span>{entry.data.name}</span>
										<span class="text-xs opacity-75">
											${entry.cost}{#if entry.cost < entry.data.cost}
												<span class="ml-1 line-through opacity-60">${entry.data.cost}</span>
											{/if}{#if !entry.controlled}
												<span class="ml-1 uppercase">· locked</span>
											{/if}
										</span>
									</div>
								</button>
							{/each}
						</div>
					{/each}
				</div>
			{/if}
		</div>
	</div>
{/if}
