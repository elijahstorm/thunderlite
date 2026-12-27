<script lang="ts">
	import { onMount } from 'svelte'
	import { ANIMATION_TIME } from '#lib/Engine/Animator/animator.ts'
	import { unitData } from '#lib/GameData/unit.ts'
	import { animationData, ANIMATION_EXPLOSION } from '#lib/GameData/animation.ts'
	import { createImageLoader } from '#lib/Sprites/images.ts'
	import { imageColorizer } from '#lib/Sprites/imageColorizer.ts'
	import { audioEngine } from '#lib/Audio/audioEngine.ts'
	import { sfxForAction } from '#lib/Audio/sfxMap.ts'

	// ── Animation clock — same beat the in-game renderer ticks on ─────────────
	let frame = $state(0)

	// ── Sprite loading: the exact loader + team colorizer the game uses ───────
	let makeImage: ReturnType<typeof createImageLoader> | null = $state(null)
	let colorize: ReturnType<typeof imageColorizer> | null = null
	const spriteCache = new Map<string, string>()
	let cacheVersion = $state(0)

	const ensureSprite = (url: string, team: number) => {
		const key = `${url}|${team}`
		if (!makeImage || spriteCache.has(key)) return
		spriteCache.set(key, '')
		makeImage(url)((image) => {
			const colored = colorize ? colorize(team)(image) : image
			spriteCache.set(key, colored.src)
			cacheVersion += 1
		})
	}

	const spriteSrc = (url: string, team: number, _version: number): string | null =>
		spriteCache.get(`${url}|${team}`) || null

	// ── Unit viewer state ──────────────────────────────────────────────────────
	const teams = ['Red', 'Blue', 'Green', 'Yellow', 'Grey']
	const directions = ['→', '↓', '←', '↑', 'Pose 5', 'Pose 6']
	let team = $state(0)
	let direction = $state(1) // facing down

	$effect(() => {
		if (makeImage) {
			team
			for (const unit of unitData) {
				ensureSprite(unit.url, team)
				if (unit.attackSprite) ensureSprite(unit.attackSprite.url, team)
			}
			for (const fx of animationData) ensureSprite(fx.url, 0)
		}
	})

	const explosion = animationData[ANIMATION_EXPLOSION]
	let attacking: Record<number, { start: number } | undefined> = $state({})
	let exploding: Record<number, { start: number } | undefined> = $state({})

	const playAttack = (index: number) => {
		const sprite = unitData[index].attackSprite
		if (!sprite || attacking[index]) return
		const sfx = sfxForAction('attack', { type: index })
		if (sfx) audioEngine.playSfx(sfx)
		attacking[index] = { start: frame }
		setTimeout(() => (attacking[index] = undefined), ANIMATION_TIME * sprite.frames)
	}

	const playDeath = (index: number) => {
		if (exploding[index]) return
		audioEngine.playSfx('explosion')
		exploding[index] = { start: frame }
		setTimeout(() => (exploding[index] = undefined), ANIMATION_TIME * (explosion.frames - 1))
	}

	const playMoveSfx = (index: number) => {
		const sfx = sfxForAction('move', { type: index })
		if (sfx) audioEngine.playSfx(sfx)
	}

	type PreviewSprite = {
		source: string
		frames: number
		states: number
		state: number
		xOffset: number
		yOffset: number
		width?: number
		height?: number
	}

	// Mirror of Animator.svelte's `render` math at cell size 60 / scale 1, with
	// the sprite anchored to a single tile at the origin — what you see here is
	// exactly what the game draws.
	const renderStyle = (sprite: PreviewSprite, frame: number) => {
		const width = sprite.width ?? 60 + sprite.xOffset
		const height = sprite.height ?? 60 + sprite.yOffset
		return `
			left: ${-sprite.xOffset}px;
			top: ${-sprite.yOffset}px;
			width: ${width}px;
			height: ${height}px;
			background-image: url('${sprite.source}');
			background-position: ${-sprite.state * width}px ${(-frame % sprite.frames) * height}px;
			background-size: ${width * sprite.states}px ${height * sprite.frames}px;
		`
	}

	onMount(() => {
		colorize = imageColorizer()
		makeImage = createImageLoader(() => {})
		const timer = setInterval(() => (frame += 1), ANIMATION_TIME)
		return () => clearInterval(timer)
	})
</script>

<svelte:head>
	<title>ThunderLite — Units & FX</title>
</svelte:head>

<main class="min-h-screen space-y-12 bg-slate-900 p-6 text-slate-100">
	<header class="space-y-1">
		<a href="/dev" class="text-xs text-slate-400 hover:text-slate-200">← dev</a>
		<h1 class="text-2xl font-bold">Units &amp; FX</h1>
		<p class="text-sm text-slate-400">
			Animations straight from the real engine renderer. Dev server only.
		</p>
	</header>

	<!-- ── Units ─────────────────────────────────────────────────────────── -->
	<section class="space-y-4">
		<h2 class="text-xl font-semibold">Units</h2>

		<div class="flex flex-wrap items-center gap-6 text-sm">
			<div class="flex items-center gap-2">
				<span class="text-slate-400">Team</span>
				{#each teams as name, i}
					<button
						class="rounded px-2 py-1 {team === i
							? 'bg-slate-200 text-slate-900'
							: 'bg-slate-700 hover:bg-slate-600'}"
						onclick={() => (team = i)}
					>
						{name}
					</button>
				{/each}
			</div>
			<div class="flex items-center gap-2">
				<span class="text-slate-400">Facing</span>
				{#each directions as label, i}
					<button
						class="rounded px-2 py-1 {direction === i
							? 'bg-slate-200 text-slate-900'
							: 'bg-slate-700 hover:bg-slate-600'}"
						onclick={() => (direction = i)}
					>
						{label}
					</button>
				{/each}
			</div>
		</div>

		<div class="grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-4">
			{#each unitData as unit, i}
				{@const idleSrc = spriteSrc(unit.url, team, cacheVersion)}
				{@const attackSrc = unit.attackSprite
					? spriteSrc(unit.attackSprite.url, team, cacheVersion)
					: null}
				{@const explosionSrc = spriteSrc(explosion.url, 0, cacheVersion)}
				<div class="space-y-2 rounded border border-slate-700 bg-slate-800 p-3 text-center">
					<div class="relative mx-auto h-[60px] w-[60px] rounded bg-slate-700/60">
						{#if attacking[i] && attackSrc && unit.attackSprite}
							<div
								class="pointer-events-none absolute"
								style={renderStyle(
									{
										source: attackSrc,
										frames: unit.attackSprite.frames,
										states: 4,
										state: Math.min(direction, 3),
										xOffset: unit.attackSprite.xOffset,
										yOffset: unit.attackSprite.yOffset,
										width: 150,
										height: 150,
									},
									frame - (attacking[i]?.start ?? 0)
								)}
							></div>
						{:else if idleSrc}
							<div
								class="pointer-events-none absolute"
								style={renderStyle(
									{
										source: idleSrc,
										frames: unit.frames,
										states: 6,
										state: direction,
										xOffset: unit.xOffset,
										yOffset: unit.yOffset,
									},
									frame
								)}
							></div>
						{:else}
							<div class="pt-5 text-xs text-slate-500">loading…</div>
						{/if}
						{#if exploding[i] && explosionSrc}
							<div
								class="pointer-events-none absolute"
								style={renderStyle(
									{
										source: explosionSrc,
										frames: explosion.frames,
										states: 1,
										state: 0,
										xOffset: explosion.xOffset,
										yOffset: explosion.yOffset,
										width: explosion.width,
										height: explosion.height,
									},
									frame - (exploding[i]?.start ?? 0)
								)}
							></div>
						{/if}
					</div>
					<p class="truncate text-sm font-medium" title={unit.name}>{unit.name}</p>
					<div class="flex justify-center gap-1 text-xs">
						<button
							class="rounded bg-slate-700 px-2 py-1 hover:bg-slate-600 disabled:opacity-40"
							disabled={!unit.attackSprite}
							onclick={() => playAttack(i)}
						>
							Attack
						</button>
						<button
							class="rounded bg-slate-700 px-2 py-1 hover:bg-slate-600 disabled:opacity-40"
							disabled={sfxForAction('move', { type: i }) === null}
							onclick={() => playMoveSfx(i)}
						>
							Move sfx
						</button>
						<button
							class="rounded bg-slate-700 px-2 py-1 hover:bg-slate-600"
							onclick={() => playDeath(i)}
						>
							Die
						</button>
					</div>
				</div>
			{/each}
		</div>
	</section>

	<!-- ── Tile FX ───────────────────────────────────────────────────────── -->
	<section class="space-y-4">
		<h2 class="text-xl font-semibold">Tile FX</h2>
		<div class="flex flex-wrap gap-4">
			{#each animationData as fx}
				{@const src = spriteSrc(fx.url, 0, cacheVersion)}
				<div class="space-y-2 rounded border border-slate-700 bg-slate-800 p-3 text-center">
					<div class="relative mx-auto h-[60px] w-[60px] rounded bg-slate-700/60">
						{#if src}
							<div
								class="pointer-events-none absolute"
								style={renderStyle(
									{
										source: src,
										frames: fx.frames,
										states: 1,
										state: 0,
										xOffset: fx.xOffset,
										yOffset: fx.yOffset,
										width: fx.width,
										height: fx.height,
									},
									frame
								)}
							></div>
						{/if}
					</div>
					<p class="text-sm">{fx.name}</p>
				</div>
			{/each}
		</div>
	</section>
</main>
