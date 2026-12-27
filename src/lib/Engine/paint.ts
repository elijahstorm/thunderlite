import { unitData } from '#lib/GameData/unit.ts'
import { buildingData } from '#lib/GameData/building.ts'
import { terrainData } from '#lib/GameData/terrain.ts'
import { ANIMATION_POINTER, ANIMATION_SELECT } from '#lib/GameData/animation.ts'
import { animationFrame } from '#lib/Sprites/animationFrameCount.ts'
import { gameState } from './gameState'
import { interactionSource } from './Interactor/interactionState'
import { computeFogMask, drawFog, observeFog, observeUnitFade, type FadeScope } from './fogRender'
import { isUnitStealthed, unitSeenByViewer, type ViewerFog } from './visibility'
import { isWalletUnit, walletOf } from './wallet'
import { observeMaterialize, drawMaterialize } from './materialize'
import { observeBuildFade } from './buildFade'
import { boardBusy } from './Animator/animator'
import { campaignScriptActive } from '#lib/Campaign/scriptGate.ts'
import { devHudEnabled } from '#lib/Dev/devHud.ts'
import { get } from 'svelte/store'

type ActiveObject = { state: number; type: number; team?: number; variant?: number }

const spriteSize = 60

// The Sea terrain, whose coastline sheet is borrowed to draw the water (and shore,
// when the tile touches land) beneath a singular ocean obstacle (Reef / Archipelago /
// Rock Formation), whose own sprite is transparent where its water used to be. See
// `groundLayer` and spriteConnector.seaUnderlayDecision.
const SEA_TYPE = terrainData.findIndex((t) => t.name === 'Sea')

// How much a coastline-adjacent ocean obstacle shrinks (centred) so its feature pulls
// in off the banks and the Sea shore drawn under it reads all the way round. Only
// applied when the tile touches land; an open-water obstacle stays full size.
const OCEAN_OBSTACLE_SCALE = 0.65

// Draws that must land on top of the *finished* grid rather than just their own
// tile. The threat-source outline ring hugs the unit and so bleeds a few pixels
// past the tile edge; because tiles paint left→right / top→bottom, the right and
// bottom neighbours would paint their ground straight over that overhang and clip
// the ring. So the ring is queued here during the tile pass and stamped by
// `flushDeferredOverlays` once every tile is down. Each queued closure carries its
// own tile translate and canvas, so a board flushes only what it queued.
const deferredOverlays: Array<() => void> = []
export const flushDeferredOverlays = (): void => {
	for (const draw of deferredOverlays) draw()
	deferredOverlays.length = 0
}

export type VisibilityProvider = () => ViewerFog | null

export const paint =
	(
		renderData: ObjectRenderer,
		hudImages: HUDImages,
		paused: boolean = false,
		getVisibility: VisibilityProvider = () => null,
		// The team that actually controls input on this canvas — never the active
		// turn's team. Drives the tile-select idle marker so an AI's or remote
		// opponent's turn doesn't tag their units as selectable to us.
		localTeam: number = 0,
		// Map-editor mode: there is no "selectable unit" gameplay, so the per-unit
		// idle select marker is suppressed entirely.
		editor: boolean = false,
		// This board's own fog/unit fade state. Per-board, because the fade is keyed
		// by tile and two boards on screen at once (gameplay + the HUD overview map)
		// would otherwise fight over the same easing values. Omitted by one-off
		// painters (thumbnails), which fall back to a shared scope.
		fadeScope: FadeScope | undefined = undefined
	) =>
	(getMap: () => MapObject) =>
	(context: CanvasRenderingContext2D) =>
	(row: number, col: number, left: number, top: number, width: number, height: number) => {
		const render = contextProvider(
			context,
			width,
			height,
			paused ? 0 : get(animationFrame),
			spriteSize / height
		)
		const map = getMap()
		const tile = row * map.cols + col
		const fog = getVisibility()
		// While a unit is picked up, move/attack tiles wash the board green/red —
		// the per-unit select markers would compound that visual noise, so hide
		// them until the selection clears.
		const hasSelection = get(interactionSource) !== null
		const tileVisible = !fog || fog.visible.has(tile)
		const unitAtTile = map.layers.units[tile] ?? null
		// Script-driven spawn/terrain assemble for this tile (or null). Read once and
		// reused for both hiding a spawning unit and drawing the cover below.
		const materialize = observeMaterialize(tile)
		// A freshly-spawned unit is placed in the data immediately (so sight and win
		// conditions are correct) but stays hidden while the energy fully covers the
		// tile. Once the cover starts fading out (`covered` flips false) the unit is
		// drawn again, so it's revealed by the glow dissolving rather than popping in.
		const spawning = materialize?.kind === 'spawn' && materialize.covered
		// Per-UNIT, not per-tile: an air unit above a canopy-dark forest or behind a
		// ridge is still spotted (unitSeenByViewer widens the check to the air reach),
		// so its sprite draws over the fog-veiled tile instead of vanishing with it.
		const hideEnemyUnit =
			unitAtTile !== null &&
			fog !== null &&
			unitAtTile.team !== fog.team &&
			!unitSeenByViewer(fog, tile, unitAtTile)
		// A unit mid attack-animation stays on the map for fog-of-war sight, but its
		// idle sprite is suppressed here so only the attack overlay is drawn.
		const hideIdleUnit = hideEnemyUnit || spawning || (unitAtTile?.animating ?? false)
		// A spotted air unit parked over a fog-dark tile (canopy/ridge below it) is
		// painted normally — but the fog veil draws after it and would bury the
		// sprite. Lift the veil on that tile while the aircraft holds it.
		const airborneReveal = unitAtTile !== null && fog !== null && !tileVisible && !hideEnemyUnit
		const state = get(gameState)
		const unitActed =
			unitAtTile !== null && unitAtTile.team === state.currentTeam && state.actedTiles.has(tile)
		// Only the active team's still-available units idle-animate. Units that have
		// spent their action, and every unit belonging to a non-active team, freeze
		// on sprite frame 0.
		const unitAnimates = unitAtTile !== null && unitAtTile.team === state.currentTeam && !unitActed
		// Cloak opacity from the viewer's vantage (`localTeam`): an enemy cloaked unit
		// fades all the way out, our own cloaked unit settles at 50% so we can still
		// read its state, everyone else stays solid. Eased per-tile (observeUnitFade)
		// so it animates in/out rather than popping. A spectator with no team
		// (localTeam < 0) sees everyone at full.
		const stealthed = unitAtTile !== null && isUnitStealthed(map, tile, unitAtTile)
		const unitAlphaTarget =
			stealthed && localTeam >= 0 ? (unitAtTile!.team === localTeam ? 0.5 : 0) : 1
		// Cloak fade × build fade-in: a freshly-built unit eases up from transparent,
		// then settles at whatever the cloak state calls for.
		const unitAlpha =
			unitAtTile !== null
				? observeUnitFade(tile, unitAlphaTarget, fadeScope) * observeBuildFade(tile)
				: 1

		context.save()
		context.translate(left, top)

		render.ground(map.layers.ground[tile], renderData.ground)
		// A terrain rebuild is part of the ground, so its energy cover draws here —
		// under the units, buildings and overlays — otherwise it washes over a unit
		// standing on the tile, which reads as the unit dissolving rather than the
		// ground beneath it rebuilding. (The spawn cover is drawn later, up at the
		// unit layer, since it stands in for the hidden unit itself.)
		// Terrain reshapes and burn scars both rebuild the ground, so both draw here
		// under the units; only the spawn cover is deferred to the unit layer.
		if (materialize && materialize.kind !== 'spawn') {
			drawMaterialize(context, width, height, materialize.progress, materialize.kind)
		}
		// Persistent enemy-threat overlay, drawn under the active selection
		// highlights so a unit you're currently moving still reads on top.
		render.threat(map.threatTiles?.has(tile) ?? false)
		// Jammer Truck radar rings: our own detection net in calm teal, an enemy
		// jammer's net (only ones we can see) in warning amber. Own wins a contested
		// tile — knowing our own coverage matters more than flagging theirs.
		render.radar(
			(map.radarTiles?.own.has(tile) ?? false)
				? 'own'
				: (map.radarTiles?.enemy.has(tile) ?? false)
					? 'enemy'
					: null
		)
		const buildingAtTile = map.layers.buildings[tile] ?? null
		const hideEnemyBuildingCapture =
			!tileVisible && fog !== null && buildingAtTile !== null && buildingAtTile.team !== fog.team
		// The "acted this turn" dim (brightness/saturate below) is only applied to a
		// building the viewer can actually see. The fog veil is semi-transparent, so
		// dimming a fogged enemy building during their turn would leak — through the
		// veil — that they just captured/produced there, sight the player never had.
		// A fogged building draws at full brightness and the veil hides the rest.
		const buildingActed =
			buildingAtTile !== null &&
			buildingAtTile.team === state.currentTeam &&
			state.actedTiles.has(tile) &&
			tileVisible
		if (buildingActed) {
			context.save()
			context.filter = 'brightness(0.55) saturate(0.5)'
			render.conditionally(buildingAtTile, renderData.building)
			context.restore()
		} else {
			render.conditionally(buildingAtTile, renderData.building)
		}
		// Selection highlights (move-green, attack-red, amber "selected" origin) are
		// drawn AFTER the building so they stay visible on a building tile. Buildings
		// are tall, opaque sprites; painting the highlight underneath them (as before)
		// meant a Warfactory swallowed the green "you can move here" wash AND the amber
		// "this unit is selected" marker — so moving a unit onto, or selecting a unit
		// standing on, an actable building gave no visible feedback and felt broken.
		// Still drawn before the unit below, so a unit on the tile reads on top.
		render.highlights(map.highlights[tile])
		// The enemy unit whose reach the player has toggled on. Its sprite frame
		// matches the draw below (frame 0 unless it idle-animates) so the outline
		// silhouette stays pixel-aligned with it.
		const isThreatSource =
			(map.threatUnitTiles?.has(tile) ?? false) && !hideIdleUnit && unitAlpha > 0.01
		const threatSpriteFrame = unitAnimates ? (paused ? 0 : get(animationFrame)) : 0
		if (isThreatSource && unitAtTile) {
			// The outline ring bleeds past this tile's right/bottom edge, so drawing it
			// now would let the following tiles paint over it. Defer it to the post-grid
			// pass, captured with this tile's translate, and draw it as a ring on top of
			// the finished sprite (see unitThreatOutline). `threatSpriteFrame` is captured
			// so the ring stays pixel-locked to the frame the sprite was drawn at.
			const outlineUnit = unitAtTile
			const outlineFrame = threatSpriteFrame
			deferredOverlays.push(() => {
				context.save()
				context.translate(left, top)
				render.threatOutline(outlineUnit, renderData.unit, outlineFrame, true)
				context.restore()
			})
		}
		// AoE blast preview (hover): the splash/lance footprint of the shot the player
		// is lining up. Deferred so the red impact marker reads ON TOP of the victim
		// units standing on those tiles rather than being buried under their sprites.
		if (tileVisible && (map.splashPreview?.has(tile) ?? false)) {
			deferredOverlays.push(() => {
				context.save()
				context.translate(left, top)
				render.splashPreview()
				context.restore()
			})
		}
		if (!hideIdleUnit && unitAlpha > 0.01) {
			const drawUnit = unitAnimates ? render.conditionally : render.conditionallyStatic
			context.save()
			// Spent units stay fully opaque — they only desaturate/dim via the
			// filter. Fading them out made them read as "slightly invisible" and
			// let the tile (especially busy building art) bleed through, which
			// looked wrong; the brightness/saturation knock-down alone is enough to
			// signal "acted".
			context.globalAlpha = unitAlpha
			if (unitActed) {
				context.filter = 'brightness(0.55) saturate(0.5)'
			}
			drawUnit(unitAtTile, renderData.unit)
			context.restore()
		}
		// Carried-passenger badge: a transport (Leviathan / paraglider Transporter)
		// shows the unit riding inside it as a small icon, drawn over the carrier but
		// under the HP bar so the bar stays readable.
		if (!hideIdleUnit && unitAlpha > 0.01 && unitAtTile?.rescuedUnit) {
			context.save()
			context.globalAlpha = unitAlpha
			render.carryBadge(unitAtTile.rescuedUnit, renderData.unit)
			context.restore()
		}
		// Faint red tint shaped to the unit, drawn over the sprite (so it tints the
		// unit) but before the HP bar so the bar stays crisp on top.
		if (isThreatSource && unitAtTile) {
			render.threatTint(unitAtTile, renderData.unit, threatSpriteFrame, true)
		}
		// Money/status overlays, drawn FIRST so the HP bar below can paint over them.
		const unitVisible = unitAtTile !== null && !hideEnemyUnit && !spawning && unitAlpha > 0.01
		if (unitVisible) {
			// Warmachine holdings tag, drawn with the unit so it tracks through its
			// animations and is hidden by the same fog/enemy rules. Sits top-right.
			render.walletLabel(unitAtTile)
		}
		// Building status overlays (capture countdown + income reserve), drawn AFTER
		// the unit so a unit standing on the building never hides them — the capture
		// number especially was getting buried under the capturing unit's sprite.
		if (!hideEnemyBuildingCapture) {
			// Money pill first, capture bar last, so the capture indicator always
			// layers on top of the building's income readout rather than under it.
			render.incomeReserve(buildingAtTile)
			render.captureProgress(buildingAtTile)
		}
		// HP/status bar: drawn LAST of all the per-tile overlays so a unit's health
		// always sits on top — a Warmachine's wallet pill (or a building's money tag
		// on the same tile) can never bury it. Drawn *independent* of `hideIdleUnit`:
		// that flag suppresses only the idle sprite (so an attack overlay can show
		// alone), but a hurt unit's bar must stay visible right through its
		// swing/counter and not blink out. Read at full strength even on a dimmed
		// cloaked unit; only fog-hidden / fully-faded units skip it.
		if (unitVisible) {
			render.playInfo(unitAtTile)
		}
		render.conditionally(map.layers.sky[tile], renderData.sky)
		render.advice(map.highlights[tile], hudImages.advice)
		render.route(map.route[tile])

		// Spawn assemble (read at the top of the tile): the energy stands in for the
		// hidden unit, so it draws up here over the tile's content, but before the fog
		// veil below so a materialising tile that's out of sight still gets shrouded.
		// The terrain variant is drawn earlier, down at the ground layer.
		if (materialize?.kind === 'spawn') {
			drawMaterialize(context, width, height, materialize.progress, materialize.kind)
		}

		// Fog veil. Every tile carries a fade level eased toward its target
		// (covered → 1, visible → 0), so the veil animates in and out instead of
		// popping. We must run this for *visible* tiles too while they finish
		// receding — `tileVisible` flips the gameplay state instantly (enemy units
		// hide the moment a tile is covered), but the dithered veil grows/dissolves
		// over a few frames. The overlay crumbles organically wherever a covered
		// tile abuts a seen one, and stays solid in the fogged interior.
		if (fog) {
			const fogValue = observeFog(tile, tileVisible || airborneReveal ? 0 : 1, fadeScope)
			if (fogValue > 0.002) {
				const fogMask = computeFogMask(fog.visible, row, col, map.rows, map.cols)
				drawFog(context, width, height, fogMask, fogValue)
			}
		}

		// Reinforcement telegraph: a ghost of the unit the script will drop here on
		// the owning team's next turn. Shown only to that team (their own intel, so
		// it draws after the fog veil and stays visible even through fog); the real
		// spawn still fires from the script. Never drawn for a spectator (localTeam
		// < 0) — it's private planning info, not a public marker.
		if (localTeam >= 0) {
			const telegraph = map.scheduledSpawns?.find((s) => s.tile === tile && s.team === localTeam)
			if (telegraph) render.spawnGhost(telegraph.unitType, telegraph.team, renderData.unit)
		}

		// Selection idle-marker for actionable units AND actable buildings (e.g. a
		// Warfactory that can still produce). Only shown when the local viewer is
		// also the team currently in control — i.e. it tracks who has the mouse, not
		// whose turn it is — so an AI/remote opponent's turn never tags their pieces
		// as selectable for us. A building only gets the marker while no unit stands
		// on it (the unit takes selection priority, and would carry its own marker).
		// Drawn after everything else on the tile so it sits on top; the PNG's alpha
		// preserves it.
		const buildingSelectable =
			buildingAtTile !== null &&
			buildingData[buildingAtTile.type]?.actable === true &&
			buildingAtTile.team === state.currentTeam &&
			!state.actedTiles.has(tile) &&
			unitAtTile === null
		if (
			!editor &&
			state.currentTeam === localTeam &&
			!hasSelection &&
			// A campaign block has frozen input — nothing is selectable until it
			// finishes, so don't pulse units/buildings as if they were.
			!get(campaignScriptActive) &&
			// The previous action's movement/attack animations are still playing —
			// input is gated, so don't pulse pieces as actionable until it settles.
			!get(boardBusy) &&
			((!hideIdleUnit && unitAnimates) || buildingSelectable)
		) {
			render.tileAnimation(renderData.animation(ANIMATION_SELECT))
		}

		// Script-driven tile pointer (campaign `highlight`/`unhighlight`). Drawn
		// last so it sits above units and terrain without erasing them.
		if (map.pointers?.has(tile)) {
			render.tileAnimation(renderData.animation(ANIMATION_POINTER))
		}

		// Map-boundary frame: for any tile on the outer edge, draw a border along
		// the side(s) that face off-map. This gives both gameplay and the editor a
		// clear "here the map ends" cue instead of terrain bleeding straight into
		// the backdrop. Drawn last so it sits above everything as a clean frame.
		render.mapBorder(col === 0, col === map.cols - 1, row === 0, row === map.rows - 1)

		// Dev-only inspection HUD (toggled with Q on dev playgrounds): tile index +
		// coords, plus an optional heat tint / focus ring from `map.debug*`. Drawn last
		// so it reads on top of everything.
		if (get(devHudEnabled)) {
			render.devHud(
				tile,
				col,
				row,
				map.debugHeat?.[tile] ?? 0,
				map.debugFocus === tile,
				map.debugCleared?.[tile] ?? 0
			)
		}

		context.restore()
	}

const contextProvider = (
	context: CanvasRenderingContext2D,
	width: number,
	height: number,
	frame: number,
	scale: number
) => ({
	always: always(width, height, frame, scale)(context),
	corners: corners(width, height, frame)(context),
	ground: groundLayer(width, height, frame, scale)(context),
	conditionally: conditionally(width, height, frame, scale)(context),
	// Frame-0 variant for units that must not idle-animate (spent or non-active team).
	conditionallyStatic: conditionally(width, height, 0, scale)(context),
	carryBadge: carryBadge(width, height)(context),
	spawnGhost: spawnGhost(width, height, frame, scale)(context),
	highlights: highlights(width, height, frame)(context),
	splashPreview: splashPreviewMarker(width, height, frame)(context),
	threat: threatHighlight(width, height, frame)(context),
	threatOutline: unitThreatOutline(width, height, frame, scale)(context),
	threatTint: unitThreatTint(width, height, frame, scale)(context),
	radar: radarHighlight(width, height, frame)(context),
	devHud: devHud(width, height)(context),
	playInfo: playInfo(width, height, scale)(context),
	walletLabel: walletLabel(width, height, scale)(context),
	captureProgress: captureProgress(width, height, scale)(context),
	incomeReserve: incomeReserve(width, height, scale)(context),
	advice: advice(width, height)(context),
	route: route(width, height)(context),
	tileAnimation: tileAnimation(width, height, frame)(context),
	mapBorder: mapBorder(width, height)(context),
})

// Source-unit marker for the persistent threat overlay: a red outline + faint
// red tint that hug the enemy unit's actual sprite (not just its tile), so it's
// obvious which unit owns the crimson reach painted around it.
//
// Built by recolouring the unit's own sprite into a flat-red silhouette on a
// scratch canvas (keeping the sprite's alpha shape), then stamping it: offset in
// 8 directions *under* the real sprite for a crisp outline ring, and once on top
// at low alpha for the tint. The outline pulses in step with the reach wash so
// the source and its reach read as one thing.
const SILHOUETTE_PAD = 4
let silhouetteScratch: HTMLCanvasElement | null = null
let ringScratch: HTMLCanvasElement | null = null
let ghostRingScratch: HTMLCanvasElement | null = null

// Recolour a unit sprite frame to a flat colour on a padded scratch canvas, using
// the exact source/destination math as `renderObject` so the silhouette lands
// pixel-aligned with the drawn sprite. Returns the scratch canvas (whose top-left
// maps to tile coord `-SILHOUETTE_PAD, -SILHOUETTE_PAD`), or null if the sprite
// isn't loaded yet.
const tintedUnitSilhouette = (
	context: CanvasRenderingContext2D,
	unit: ActiveObject,
	renderer: (type: number) => ObjectSpriteRenderer | null,
	frame: number,
	scale: number,
	width: number,
	height: number,
	color: string
): HTMLCanvasElement | null => {
	const render = renderer(unit.type)
	const sprite = render?.sprite?.[unit.team ?? 0]
	if (!sprite) return null
	if (!silhouetteScratch) {
		silhouetteScratch = context.canvas.ownerDocument.createElement('canvas')
	}
	const c = silhouetteScratch
	const w = Math.ceil(width + SILHOUETTE_PAD * 2)
	const h = Math.ceil(height + SILHOUETTE_PAD * 2)
	if (c.width !== w) c.width = w
	if (c.height !== h) c.height = h
	const ctx = c.getContext('2d')
	if (!ctx) return null
	ctx.clearRect(0, 0, w, h)
	// Same draw as renderObject, shifted by the padding so a bleeding sprite isn't
	// clipped at the scratch edge.
	ctx.drawImage(
		sprite,
		unit.state * (spriteSize + render!.xOffset),
		(frame % render!.frames) * (spriteSize + render!.yOffset),
		spriteSize + render!.xOffset,
		spriteSize + render!.yOffset,
		SILHOUETTE_PAD - render!.xOffset / scale,
		SILHOUETTE_PAD - render!.yOffset / scale,
		width + render!.xOffset / scale,
		height + render!.yOffset / scale
	)
	// Keep the sprite's alpha shape, replace its colour with a flat fill.
	ctx.globalCompositeOperation = 'source-in'
	ctx.fillStyle = color
	ctx.fillRect(0, 0, w, h)
	ctx.globalCompositeOperation = 'source-over'
	return c
}

// Crisp red outline ring hugging the unit's silhouette. Because this is deferred
// to the post-grid pass (so the ring isn't clipped by neighbouring tiles, see
// `deferredOverlays`), it's drawn ON TOP of the finished sprite rather than under
// it — so instead of stamping filled silhouettes and letting the sprite mask the
// centre, we build a proper ring: dilate the silhouette in 8 directions, then
// punch the original silhouette back out. That leaves only the outer band, which
// lands on the sprite's edge without painting over its body.
// `spriteFrame` must match the frame the sprite itself is drawn at (0 for units
// that don't idle-animate) or the outline drifts off an animating sprite.
const unitThreatOutline =
	(width: number, height: number, animFrame: number, scale: number) =>
	(context: CanvasRenderingContext2D) =>
	(
		unit: ActiveObject | null,
		renderer: (type: number) => ObjectSpriteRenderer | null,
		spriteFrame: number,
		active: boolean
	) => {
		if (!active || !unit) return
		const sil = tintedUnitSilhouette(
			context,
			unit,
			renderer,
			spriteFrame,
			scale,
			width,
			height,
			'rgb(239, 68, 68)'
		)
		if (!sil) return
		const t = Math.max(1.5, width / 22) // outline thickness in canvas px
		const offsets: Array<[number, number]> = [
			[-t, 0],
			[t, 0],
			[0, -t],
			[0, t],
			[-t, -t],
			[t, -t],
			[-t, t],
			[t, t],
		]
		// Build the ring on a scratch the same size as the silhouette. The silhouette's
		// SILHOUETTE_PAD margin absorbs the offsets, so the dilated shape never clips at
		// the scratch edge.
		if (!ringScratch) {
			ringScratch = context.canvas.ownerDocument.createElement('canvas')
		}
		const r = ringScratch
		if (r.width !== sil.width) r.width = sil.width
		if (r.height !== sil.height) r.height = sil.height
		const rctx = r.getContext('2d')
		if (!rctx) return
		rctx.clearRect(0, 0, r.width, r.height)
		rctx.globalCompositeOperation = 'source-over'
		for (const [dx, dy] of offsets) {
			rctx.drawImage(sil, dx, dy)
		}
		// Subtract the un-offset silhouette to leave only the outer ring.
		rctx.globalCompositeOperation = 'destination-out'
		rctx.drawImage(sil, 0, 0)
		rctx.globalCompositeOperation = 'source-over'

		const pulse = (Math.sin(animFrame * 0.35) + 1) / 2
		context.save()
		context.globalAlpha = 0.85 + pulse * 0.15
		context.drawImage(r, -SILHOUETTE_PAD, -SILHOUETTE_PAD)
		context.restore()
	}

// Faint red wash shaped to the unit — a "very slight tint" so the sprite still
// reads. Drawn AFTER the real sprite so it sits on the unit, not the tile.
const unitThreatTint =
	(width: number, height: number, animFrame: number, scale: number) =>
	(context: CanvasRenderingContext2D) =>
	(
		unit: ActiveObject | null,
		renderer: (type: number) => ObjectSpriteRenderer | null,
		spriteFrame: number,
		active: boolean
	) => {
		if (!active || !unit) return
		const sil = tintedUnitSilhouette(
			context,
			unit,
			renderer,
			spriteFrame,
			scale,
			width,
			height,
			'rgb(220, 38, 38)'
		)
		if (!sil) return
		const pulse = (Math.sin(animFrame * 0.35) + 1) / 2
		context.save()
		context.globalAlpha = 0.18 + pulse * 0.1
		context.drawImage(sil, -SILHOUETTE_PAD, -SILHOUETTE_PAD)
		context.restore()
	}

// Jammer Truck radar ring. Reads apart from the crimson threat wash: a calm,
// translucent wash with a slow breathing pulse and a dotted perimeter — teal for
// our own detection net, amber for an enemy jammer's. No hatching, so "radar
// coverage" never reads as "attack reach".
const radarHighlight =
	(width: number, height: number, frame: number) =>
	(context: CanvasRenderingContext2D) =>
	(kind: 'own' | 'enemy' | null) => {
		if (!kind) return
		const pulse = (Math.sin(frame * 0.18) + 1) / 2
		const palette =
			kind === 'own'
				? { fill: '45, 212, 191', edge: '153, 246, 228' } // teal-400 / teal-200
				: { fill: '251, 146, 60', edge: '254, 215, 170' } // orange-400 / orange-200
		context.save()

		context.fillStyle = `rgba(${palette.fill}, ${0.1 + pulse * 0.06})`
		context.fillRect(0, 0, width, height)

		// Dotted perimeter — a light, scanning frame distinct from the threat dashes.
		context.strokeStyle = `rgba(${palette.edge}, ${0.55 + pulse * 0.15})`
		context.lineWidth = 1.5
		const dot = Math.max(2, Math.round(width / 20))
		context.setLineDash([dot, dot * 2])
		context.lineDashOffset = -(frame * 0.8) % (dot * 3)
		context.strokeRect(2, 2, width - 4, height - 4)
		context.setLineDash([])

		context.restore()
	}

// Dev-only per-tile inspection HUD: tile index + coords, plus optional heat/focus/
// cleared debug tints sourced from `map.debug*`.
const devHud =
	(width: number, height: number) =>
	(context: CanvasRenderingContext2D) =>
	(tile: number, x: number, y: number, heat: number, isFocus: boolean, cleared: number) => {
		context.save()

		if (heat > 0) {
			// Amber: "something might be here" (belief / suspicion).
			context.fillStyle = `rgba(251, 191, 36, ${Math.min(0.6, heat * 0.55)})`
			context.fillRect(0, 0, width, height)
		} else if (cleared > 0) {
			// Teal: "recently swept clear" (rule-out memory), fading as the confidence
			// decays. Only shown where there's no live suspicion, so the two never fight.
			context.fillStyle = `rgba(45, 212, 191, ${Math.min(0.35, cleared * 0.3)})`
			context.fillRect(0, 0, width, height)
		}

		if (isFocus) {
			context.strokeStyle = 'rgba(239, 68, 68, 0.95)'
			context.lineWidth = 2.5
			context.strokeRect(2, 2, width - 4, height - 4)
		}

		const fontPx = Math.max(7, Math.round(height * 0.16))
		context.font = `${fontPx}px ui-monospace, monospace`
		context.textBaseline = 'top'
		// Tile index, top-left.
		context.fillStyle = 'rgba(15, 23, 42, 0.7)'
		context.fillText(`${tile}`, 3.5, 3.5)
		context.fillStyle = 'rgba(226, 232, 240, 0.95)'
		context.fillText(`${tile}`, 3, 3)
		// (x,y) coords, bottom-left.
		const coord = `${x},${y}`
		context.textBaseline = 'bottom'
		context.fillStyle = 'rgba(15, 23, 42, 0.7)'
		context.fillText(coord, 3.5, height - 2.5)
		context.fillStyle = 'rgba(148, 163, 184, 0.95)'
		context.fillText(coord, 3, height - 3)

		// Heat value, top-right, when present.
		if (heat > 0) {
			const label = heat.toFixed(2)
			context.textBaseline = 'top'
			context.textAlign = 'right'
			context.fillStyle = 'rgba(15, 23, 42, 0.8)'
			context.fillText(label, width - 2.5, 3.5)
			context.fillStyle = 'rgba(253, 230, 138, 1)'
			context.fillText(label, width - 3, 3)
			context.textAlign = 'left'
		}

		context.restore()
	}

// Map-boundary frame: a riveted gunmetal armour plate running along whichever
// sides of an edge tile face off-map — the battlefield reads as fenced in by a
// steel bulwark rather than a flat line. The plate is drawn *outward* into the
// off-map margin (negative / past-the-edge tile coordinates) so it never covers
// terrain or units in the playfield; only the thin bevel lip sits on the very
// boundary. Drawing outside the tile is safe because the Scroller now clears the
// canvas every frame. Rivets are placed at fixed fractions of the edge so the
// pattern in every edge tile lines up into one continuous riveted run.
const PLATE_RIM = '#161a21'
const PLATE_DARK = '#2b323d'
const PLATE_MID = '#48515f'
const PLATE_LIGHT = '#6c7888'
const PLATE_BEVEL = 'rgba(160, 172, 190, 0.7)'

const drawRivet = (context: CanvasRenderingContext2D, cx: number, cy: number, r: number) => {
	// Lit from the top-left so a row of rivets reads as raised studs.
	const gradient = context.createRadialGradient(cx - r * 0.35, cy - r * 0.35, r * 0.1, cx, cy, r)
	gradient.addColorStop(0, '#9aa6b6')
	gradient.addColorStop(0.55, '#5c6675')
	gradient.addColorStop(1, '#20262f')
	context.beginPath()
	context.arc(cx, cy, r, 0, Math.PI * 2)
	context.fillStyle = gradient
	context.fill()
	context.lineWidth = Math.max(0.5, r * 0.16)
	context.strokeStyle = 'rgba(0, 0, 0, 0.4)'
	context.stroke()
}

const mapBorder =
	(width: number, height: number) =>
	(context: CanvasRenderingContext2D) =>
	(left: boolean, right: boolean, top: boolean, bottom: boolean) => {
		if (!left && !right && !top && !bottom) return

		const band = Math.max(5, Math.round(Math.min(width, height) * 0.18))
		const rivetR = Math.max(1.5, band * 0.22)

		// Draw one plate per off-map side, extending *outward* from the tile edge.
		//   vertical  — band runs down a left/right edge; gradient sweeps across X.
		//   !vertical — band caps a top/bottom edge; gradient sweeps across Y.
		// `outer` is the rim coord (furthest into the backdrop), `inner` the lip on
		// the map boundary. `alongStart..alongEnd` is the band's extent along the
		// edge — top/bottom bands stretch past the corners so corner tiles fill the
		// join. Both lie outside the tile rect (negative or > width/height).
		const drawBand = (
			vertical: boolean,
			outer: number,
			inner: number,
			alongStart: number,
			alongEnd: number
		) => {
			const gradient = vertical
				? context.createLinearGradient(outer, 0, inner, 0)
				: context.createLinearGradient(0, outer, 0, inner)
			gradient.addColorStop(0, PLATE_RIM)
			gradient.addColorStop(0.22, PLATE_DARK)
			gradient.addColorStop(0.55, PLATE_MID)
			gradient.addColorStop(0.85, PLATE_LIGHT)
			gradient.addColorStop(1, PLATE_MID)
			context.fillStyle = gradient
			const x = vertical ? Math.min(outer, inner) : alongStart
			const y = vertical ? alongStart : Math.min(outer, inner)
			const w = vertical ? Math.abs(inner - outer) : alongEnd - alongStart
			const h = vertical ? alongEnd - alongStart : Math.abs(inner - outer)
			context.fillRect(x, y, w, h)

			// Crisp bevel highlight along the lip that meets the map boundary.
			context.strokeStyle = PLATE_BEVEL
			context.lineWidth = Math.max(1, band * 0.08)
			context.beginPath()
			if (vertical) {
				context.moveTo(inner, alongStart)
				context.lineTo(inner, alongEnd)
			} else {
				context.moveTo(alongStart, inner)
				context.lineTo(alongEnd, inner)
			}
			context.stroke()

			// Rivet line centred across the band. Count derives from the edge length
			// so studs stay evenly spaced and identical in every edge tile → seamless.
			const span = alongEnd - alongStart
			const mid = (outer + inner) / 2
			const count = Math.max(1, Math.round(span / (band * 2.4)))
			for (let i = 0; i < count; i++) {
				const along = alongStart + ((i + 0.5) / count) * span
				if (vertical) drawRivet(context, mid, along, rivetR)
				else drawRivet(context, along, mid, rivetR)
			}
		}

		context.save()
		context.lineCap = 'butt'
		// Top/bottom plates run the full width, extended past any adjoining
		// left/right edge so the outer corner square is filled by the cap plate.
		const xStart = left ? -band : 0
		const xEnd = right ? width + band : width
		if (top) drawBand(false, -band, 0, xStart, xEnd)
		if (bottom) drawBand(false, height + band, height, xStart, xEnd)
		if (left) drawBand(true, -band, 0, 0, height)
		if (right) drawBand(true, width + band, width, 0, height)
		context.restore()
	}

const renderObject =
	(width: number, height: number, frame: number, scale: number) =>
	(context: CanvasRenderingContext2D) =>
	<T extends ActiveObject>(object: T, render: ObjectSpriteRenderer) => {
		// `sprite` is populated asynchronously once the image finishes loading
		// (see imageLazyLoader). On the first paint after a reload it can still be
		// undefined — skip this object so we don't throw; it paints next frame.
		const sprite = render?.sprite?.[object.team ?? 0]
		if (!sprite) return
		// Directional weather (a Jetstream tile flagged `flowReversed`) plays its
		// seamless loop backwards, flipping the flow 180° with no extra art — so a
		// source cap streams outward and a turn runs downstream, matching neighbours.
		const step = frame % render.frames
		const loop = (object as { flowReversed?: boolean }).flowReversed
			? render.frames - 1 - step
			: step
		// A sheet with per-tile variants (the Shore's eight stretches of coast) stacks a
		// whole animation loop per variant down the image, so the row is the variant's
		// block plus the frame inside it. Every other terrain has one block and leaves
		// `variant` undefined, which lands straight back on `loop`.
		const row = (object.variant ?? 0) * render.frames + loop
		context.drawImage(
			sprite,
			object.state * (spriteSize + render.xOffset),
			row * (spriteSize + render.yOffset),
			spriteSize + render.xOffset,
			spriteSize + render.yOffset,
			-(render.xOffset / scale),
			-(render.yOffset / scale),
			width + render.xOffset / scale,
			height + render.yOffset / scale
		)
	}

const always =
	(width: number, height: number, frame: number, scale: number) =>
	(context: CanvasRenderingContext2D) =>
	<T extends { state: number; type: number }>(
		object: T,
		renderer: (type: number) => ObjectSpriteRenderer
	) =>
		renderObject(width, height, frame, scale)(context)(object, renderer(object.type))

// Quadrant an overlay sprite frame occupies, as [x, y] halves of the tile.
// 16-19 are the inner corners: 16=top-left, 17=bottom-left, 18=bottom-right,
// 19=top-right. 20-27 are the Shore's beach end caps, which ride the same
// quadrant-copy path — two per corner, because a beach can arrive at a corner
// running along a horizontal land edge or a vertical one and the headland has to
// grow the right way. Kept in lockstep with spriteConnector.CAP_STATE and
// tools/sprites/gen_terrain_shore.py's CAP_EDGES.
// Which quadrant of the tile each INNER CORNER overlay (16-19) redraws. The beach
// caps above 19 are whole-cell overlays instead (see FIRST_CAP_STATE below), so they
// have no entry here — where each of those sits is baked into its own transparency.
//
// Exported so the /dev/shore playground can composite overlays exactly as the board
// does, instead of keeping a second copy of this table that could drift.
export const cornerQuadrant: Record<number, [0 | 1, 0 | 1]> = {
	16: [0, 0],
	17: [0, 1],
	18: [1, 1],
	19: [1, 0],
}

// The first beach cap column. An inner corner (16-19) differs from the base tile in
// exactly one quadrant, so only that quadrant is copied. A CAP has to reach further:
// the beach's bands run about 35px out from the land edge, past a quadrant's 30, and
// stopping at the quadrant left the last of the shelf poking past the headland as a
// turquoise stub in open water. Caps are therefore drawn as a whole cell, and the
// sheet leaves them transparent everywhere they have no business repainting.
export const FIRST_CAP_STATE = 20

// Overlays for coastline water: inner corners, and on a beach its end caps. The base
// tile is already drawn and each overlay is a partial redraw on top of it, which is
// what lets a single water tile show several land corners at once — something the
// one-frame `state` cannot express. Overlays read from the SAME variant block as the
// base tile, or the coastline would step where they meet.
const corners =
	(width: number, height: number, frame: number) =>
	(context: CanvasRenderingContext2D) =>
	(object: GroundObject, renderer: (type: number) => ObjectSpriteRenderer) => {
		const list = object.corners
		if (!list || list.length === 0) return
		const render = renderer(object.type)
		// Like renderObject: the sprite loads asynchronously, so on the first paint
		// after a reload `render.sprite` can still be undefined — skip and paint the
		// corner overlays next frame instead of throwing. Coastlines with land
		// poking diagonally into water are the tiles that reach here.
		const sprite = render?.sprite?.[0]
		if (!sprite) return
		const half = spriteSize / 2
		const sourceY =
			((object.variant ?? 0) * render.frames + (frame % render.frames)) *
			(spriteSize + render.yOffset)
		const destHalfWidth = width / 2
		const destHalfHeight = height / 2
		for (const corner of list) {
			if (corner >= FIRST_CAP_STATE) {
				context.drawImage(
					sprite,
					corner * (spriteSize + render.xOffset),
					sourceY,
					spriteSize + render.xOffset,
					spriteSize + render.yOffset,
					0,
					0,
					width,
					height
				)
				continue
			}
			const quadrant = cornerQuadrant[corner]
			if (!quadrant) continue
			const [qx, qy] = quadrant
			context.drawImage(
				sprite,
				corner * (spriteSize + render.xOffset) + qx * half,
				sourceY + qy * half,
				half,
				half,
				qx * destHalfWidth,
				qy * destHalfHeight,
				destHalfWidth,
				destHalfHeight
			)
		}
	}

// Like renderObject, but draws the sprite shrunk to `inset` of its tile and centred,
// so the Sea shore drawn underneath an ocean obstacle reads around its edges. Keeps
// renderObject's offset math, then scales the whole box about the tile centre.
const renderObjectInset =
	(width: number, height: number, frame: number, scale: number, inset: number) =>
	(context: CanvasRenderingContext2D) =>
	<T extends ActiveObject>(object: T, render: ObjectSpriteRenderer) => {
		const sprite = render?.sprite?.[object.team ?? 0]
		if (!sprite) return
		const step = frame % render.frames
		const destW = (width + render.xOffset / scale) * inset
		const destH = (height + render.yOffset / scale) * inset
		context.drawImage(
			sprite,
			object.state * (spriteSize + render.xOffset),
			step * (spriteSize + render.yOffset),
			spriteSize + render.xOffset,
			spriteSize + render.yOffset,
			width / 2 - destW / 2,
			height / 2 - destH / 2,
			destW,
			destH
		)
	}

// Ground layer for one tile. Normal tiles draw their base frame plus any coastline
// inner corners. A singular ocean obstacle (Reef / Archipelago / Rock Formation,
// seaState set by spriteConnector.seaUnderlayDecision) has a transparent-water sprite
// (see tools/sprites/gen_terrain_sea_obstacles.py), so it draws a Sea tile beneath —
// plain water, or a coastline frame when it touches land — then the obstacle feature
// on top, then the shore's inner-corner land LAST so a diagonal bank is never buried
// under the obstacle. Against land the obstacle is shrunk (centred) so its feature
// pulls in off the banks; in open water it stays full size.
const groundLayer =
	(width: number, height: number, frame: number, scale: number) =>
	(context: CanvasRenderingContext2D) =>
	(object: GroundObject, renderer: (type: number) => ObjectSpriteRenderer) => {
		if (object.seaState === undefined) {
			renderObject(width, height, frame, scale)(context)(object, renderer(object.type))
			corners(width, height, frame)(context)(object, renderer)
			return
		}
		const seaBase = { type: SEA_TYPE, state: object.seaState, corners: object.seaCorners }
		renderObject(width, height, frame, scale)(context)(seaBase, renderer(SEA_TYPE))
		// A Bridge / High Bridge (connector 4) rides the Sea underlay just like an ocean
		// obstacle, but its deck spans the whole tile at full size (no coastline shrink),
		// and its shore inner-corners are part of the water UNDER it — so draw them before
		// the deck. Drawn after (as an obstacle does) a diagonal bank paints over the
		// deck and chops its corner.
		if (terrainData[object.type].connector === 4) {
			corners(width, height, frame)(context)(seaBase, renderer)
			renderObject(width, height, frame, scale)(context)(object, renderer(object.type))
			return
		}
		// An ocean obstacle shrinks against land so the shore reads around it, then draws
		// the inner-corner land LAST so a diagonal bank is never buried under it.
		const touchesLand = object.seaState !== 0 || (object.seaCorners?.length ?? 0) > 0
		if (touchesLand) {
			renderObjectInset(width, height, frame, scale, OCEAN_OBSTACLE_SCALE)(context)(
				object,
				renderer(object.type)
			)
		} else {
			renderObject(width, height, frame, scale)(context)(object, renderer(object.type))
		}
		corners(width, height, frame)(context)(seaBase, renderer)
	}

const conditionally =
	(width: number, height: number, frame: number, scale: number) =>
	(context: CanvasRenderingContext2D) =>
	<T extends { state: number; type: number }>(
		object: T | null,
		renderer: (type: number) => ObjectSpriteRenderer | null
	) =>
		object
			? renderObject(width, height, frame, scale)(context)(
					object,
					renderer(object.type) as ObjectSpriteRenderer
				)
			: null

// Small inset badge showing the unit a transport is carrying: the passenger's
// default sprite (state 0, frame 0) drawn at ~30% of the tile in the bottom-right
// corner, over a soft dark plate so it stays legible against any carrier. Uses
// the passenger's own team palette since a transport only ever carries its owner's
// units. Frame 0 keeps it static even while the carrier idle-animates.
const CARRY_BADGE_SCALE = 0.3

const carryBadge =
	(width: number, height: number) =>
	(context: CanvasRenderingContext2D) =>
	(
		passenger: { type: number; team?: number },
		renderer: (type: number) => ObjectSpriteRenderer | null
	) => {
		const render = renderer(passenger.type)
		if (!render) return
		// `sprite` is attached asynchronously by imageLazyLoader; a map that STARTS
		// with a loaded transport paints before it exists. Skip until it arrives.
		const sprite = render.sprite?.[passenger.team ?? 0]
		if (!sprite) return

		const badgeW = width * CARRY_BADGE_SCALE
		const badgeH = height * CARRY_BADGE_SCALE
		const pad = Math.min(width, height) * 0.04
		const dx = width - badgeW - pad
		const dy = height - badgeH - pad

		context.save()
		context.fillStyle = 'rgba(15,23,42,0.7)'
		context.beginPath()
		context.roundRect(dx, dy, badgeW, badgeH, Math.min(badgeW, badgeH) * 0.25)
		context.fill()

		context.drawImage(
			sprite,
			0,
			0,
			spriteSize + render.xOffset,
			spriteSize + render.yOffset,
			dx,
			dy,
			badgeW,
			badgeH
		)
		context.restore()
	}

// Reinforcement telegraph: a translucent "ghost" of the unit a script will drop
// on this tile on the owning team's next turn, ringed in a bright cyan outline
// so it reads as an *incoming arrival* — deliberately unlike the solid dark
// plate of a carried-passenger badge and unlike a real unit standing here. The
// body pulses in alpha and the ring breathes with the shared frame counter. Only
// ever drawn to the team that owns the spawn (see the paint loop), so it doubles
// as private intel: keep the tile clear or the drop is forfeited.
const SPAWN_GHOST_COLOR = 'rgb(56, 189, 248)' // sky-400
// Drawn smaller than a real unit and centred, so a same-type unit already standing
// on the tile (identical sprite + facing) can't visually merge with the ghost — the
// size gap reads as "arriving, not here yet".
const SPAWN_GHOST_SCALE = 0.7
const spawnGhost =
	(width: number, height: number, frame: number, scale: number) =>
	(context: CanvasRenderingContext2D) =>
	(type: number, team: number, renderer: (type: number) => ObjectSpriteRenderer | null) => {
		const render = renderer(type)
		const sprite = render?.sprite?.[team ?? 0]
		if (!sprite) return
		const pulse = (Math.sin(frame * 0.3) + 1) / 2

		// Shrink everything below about the tile centre so the ghost sits inset from a
		// real unit's footprint. All the inner save/restores nest under this transform,
		// so every early return past here must restore it first.
		context.save()
		context.translate(width / 2, height / 2)
		context.scale(SPAWN_GHOST_SCALE, SPAWN_GHOST_SCALE)
		context.translate(-width / 2, -height / 2)

		// Faint unit body (frame 0, team palette) so the owner recognises what's
		// coming, kept translucent enough that it never reads as a present unit.
		context.save()
		context.globalAlpha = 0.28 + pulse * 0.16
		context.drawImage(
			sprite,
			0,
			0,
			spriteSize + render!.xOffset,
			spriteSize + render!.yOffset,
			-(render!.xOffset / scale),
			-(render!.yOffset / scale),
			width + render!.xOffset / scale,
			height + render!.yOffset / scale
		)
		context.restore()

		// Bright outline hugging the unit's silhouette. Built exactly like the threat
		// ring (unitThreatOutline): dilate a flat-colour silhouette in 8 directions,
		// then punch the original back out to leave only the outer band.
		const sil = tintedUnitSilhouette(
			context,
			{ type, team, state: 0 },
			renderer,
			0,
			scale,
			width,
			height,
			SPAWN_GHOST_COLOR
		)
		if (!sil) {
			context.restore()
			return
		}
		const t = Math.max(1.5, width / 20)
		const offsets: Array<[number, number]> = [
			[-t, 0],
			[t, 0],
			[0, -t],
			[0, t],
			[-t, -t],
			[t, -t],
			[-t, t],
			[t, t],
		]
		if (!ghostRingScratch) {
			ghostRingScratch = context.canvas.ownerDocument.createElement('canvas')
		}
		const r = ghostRingScratch
		if (r.width !== sil.width) r.width = sil.width
		if (r.height !== sil.height) r.height = sil.height
		const rctx = r.getContext('2d')
		if (!rctx) {
			context.restore()
			return
		}
		rctx.clearRect(0, 0, r.width, r.height)
		rctx.globalCompositeOperation = 'source-over'
		for (const [dx, dy] of offsets) rctx.drawImage(sil, dx, dy)
		rctx.globalCompositeOperation = 'destination-out'
		rctx.drawImage(sil, 0, 0)
		rctx.globalCompositeOperation = 'source-over'

		context.save()
		context.globalAlpha = 0.7 + pulse * 0.3
		context.drawImage(r, -SILHOUETTE_PAD, -SILHOUETTE_PAD)
		context.restore()

		context.restore() // pop the ghost-scale transform
	}

// Vertical sprite-strip overlay for a single tile (tile-select, tile-pointer).
// Always uses the team-0 (uncolored) sprite, source x=0, since these effects
// have no team variant and only one column. Frame y advances with the shared
// animation counter so every visible tile pulses in lockstep.
const tileAnimation =
	(width: number, height: number, frame: number) =>
	(context: CanvasRenderingContext2D) =>
	(renderer: ObjectSpriteRenderer | null) => {
		if (!renderer) return
		const sprite = renderer.sprite?.[0]
		if (!sprite) return
		const frames = Math.max(1, renderer.frames)
		context.drawImage(
			sprite,
			0,
			(frame % frames) * spriteSize,
			spriteSize,
			spriteSize,
			0,
			0,
			width,
			height
		)
	}

// Distinct visual treatments for move (green) vs attack (red) highlights:
//   move   — soft wash + marching-ants inner border + white corner brackets
//   attack — soft wash + drifting diagonal hatch + red corner crosshairs
// Both pulse gently off the shared `frame` counter so a screen full of cells
// breathes together instead of sitting dead.
const highlights =
	(width: number, height: number, frame: number) =>
	(context: CanvasRenderingContext2D) =>
	(highlight: TileHighlight | undefined) => {
		if (!highlight) return

		// 0..1..0 wave, ticks slowly with the engine's animation cadence.
		const pulse = (Math.sin(frame * 0.35) + 1) / 2

		if (highlight.shadowed) {
			drawShadowHighlight(context, width, height, pulse)
		} else if (highlight.origin) {
			drawOriginHighlight(context, width, height, pulse)
		} else if (highlight.type === 1) {
			drawAttackHighlight(context, width, height, frame, pulse)
		} else {
			drawMoveHighlight(context, width, height, frame, pulse)
		}
	}

// The selected unit's own tile. Deliberately *not* green like the move targets
// around it — a muted amber wash with steady corner brackets reads as "this unit
// is selected; click again for its action menu" rather than "move here".
const drawOriginHighlight = (
	context: CanvasRenderingContext2D,
	width: number,
	height: number,
	pulse: number
) => {
	context.save()

	// Soft amber wash, gentler than the move green so it sits quietly under the unit.
	context.fillStyle = `rgba(234, 179, 8, ${0.12 + pulse * 0.06})`
	context.fillRect(0, 0, width, height)

	// Steady amber corner brackets (no marching ants) — a calm frame that marks
	// the origin without inviting a "walk here" read.
	const len = Math.max(5, Math.round(width / 8))
	const inset = 3
	context.strokeStyle = `rgba(253, 224, 71, ${0.8 + pulse * 0.1})`
	context.lineWidth = 1.5
	context.beginPath()
	context.moveTo(inset, inset + len)
	context.lineTo(inset, inset)
	context.lineTo(inset + len, inset)
	context.moveTo(width - inset - len, inset)
	context.lineTo(width - inset, inset)
	context.lineTo(width - inset, inset + len)
	context.moveTo(width - inset, height - inset - len)
	context.lineTo(width - inset, height - inset)
	context.lineTo(width - inset - len, height - inset)
	context.moveTo(inset + len, height - inset)
	context.lineTo(inset, height - inset)
	context.lineTo(inset, height - inset - len)
	context.stroke()

	context.restore()
}

// Firing shadow — dead ground an indirect unit can't reach. A muted grey wash with
// static diagonal hatching reads as "blocked / unavailable" and stays visually
// subordinate to the live red attack range it sits beside.
const drawShadowHighlight = (
	context: CanvasRenderingContext2D,
	width: number,
	height: number,
	pulse: number
) => {
	context.save()

	context.fillStyle = `rgba(30, 41, 59, ${0.34 + pulse * 0.06})`
	context.fillRect(0, 0, width, height)

	context.strokeStyle = 'rgba(148, 163, 184, 0.5)'
	context.lineWidth = 1
	context.beginPath()
	const step = Math.max(4, Math.round(width / 5))
	for (let x = -height; x < width; x += step) {
		context.moveTo(x, 0)
		context.lineTo(x + height, height)
	}
	context.stroke()

	context.restore()
}

const drawMoveHighlight = (
	context: CanvasRenderingContext2D,
	width: number,
	height: number,
	frame: number,
	pulse: number
) => {
	context.save()

	// Soft green wash
	context.fillStyle = `rgba(34, 197, 94, ${0.14 + pulse * 0.06})`
	context.fillRect(0, 0, width, height)

	// Marching-ants inner border — drifts one dash per frame tick so a destination
	// cell visibly *waits* for you instead of sitting static.
	context.strokeStyle = `rgba(134, 239, 172, ${0.85 + pulse * 0.1})`
	context.lineWidth = 1.5
	const dash = Math.max(4, Math.round(width / 12))
	context.setLineDash([dash, dash])
	context.lineDashOffset = -frame * (dash / 2)
	context.strokeRect(2.5, 2.5, width - 5, height - 5)
	context.setLineDash([])

	// White corner brackets — small, clean, read as "you can enter here".
	const len = Math.max(5, Math.round(width / 8))
	const inset = 3
	context.strokeStyle = 'rgba(255, 255, 255, 0.85)'
	context.lineWidth = 1.5
	context.beginPath()
	context.moveTo(inset, inset + len)
	context.lineTo(inset, inset)
	context.lineTo(inset + len, inset)
	context.moveTo(width - inset - len, inset)
	context.lineTo(width - inset, inset)
	context.lineTo(width - inset, inset + len)
	context.moveTo(width - inset, height - inset - len)
	context.lineTo(width - inset, height - inset)
	context.lineTo(width - inset - len, height - inset)
	context.moveTo(inset + len, height - inset)
	context.lineTo(inset, height - inset)
	context.lineTo(inset, height - inset - len)
	context.stroke()

	context.restore()
}

const drawAttackHighlight = (
	context: CanvasRenderingContext2D,
	width: number,
	height: number,
	frame: number,
	pulse: number
) => {
	context.save()

	// Soft red wash
	context.fillStyle = `rgba(239, 68, 68, ${0.16 + pulse * 0.08})`
	context.fillRect(0, 0, width, height)

	// Diagonal hatch — the genre-classic danger-zone pattern, scrolling slowly
	// so the whole reach reads as live threat rather than flat decoration.
	context.save()
	context.beginPath()
	context.rect(0, 0, width, height)
	context.clip()
	context.strokeStyle = `rgba(239, 68, 68, ${0.42 + pulse * 0.18})`
	context.lineWidth = 2
	const spacing = Math.max(8, Math.round(width / 7))
	const offset = ((frame * 1.5) % spacing) - spacing
	for (let x = offset - height; x < width + height; x += spacing) {
		context.beginPath()
		context.moveTo(x, 0)
		context.lineTo(x + height, height)
		context.stroke()
	}
	context.restore()

	// Red corner crosshairs — slightly heavier than the move brackets so attack
	// cells feel sharper at a glance.
	const len = Math.max(6, Math.round(width / 7))
	const inset = 2
	context.strokeStyle = 'rgba(254, 202, 202, 0.95)'
	context.lineWidth = 2
	context.beginPath()
	context.moveTo(inset, inset + len)
	context.lineTo(inset, inset)
	context.lineTo(inset + len, inset)
	context.moveTo(width - inset - len, inset)
	context.lineTo(width - inset, inset)
	context.lineTo(width - inset, inset + len)
	context.moveTo(width - inset, height - inset - len)
	context.lineTo(width - inset, height - inset)
	context.lineTo(width - inset - len, height - inset)
	context.moveTo(inset + len, height - inset)
	context.lineTo(inset, height - inset)
	context.lineTo(inset, height - inset - len)
	context.stroke()

	context.restore()
}

// AoE blast preview marker (hover). Drawn ON TOP of whatever unit stands on the
// tile, so it must be a light wash the sprite still reads through plus a bold
// pulsing "impact" reticle — concentric red rings around a crosshair — so the
// player sees exactly which extra tiles a splash/lance shot will catch. Its ring
// shape reads as "this square gets hit", distinct from the diagonal hatch of the
// unit's plain attack reach and the counter-hatch of the enemy-threat overlay.
const splashPreviewMarker =
	(width: number, height: number, frame: number) => (context: CanvasRenderingContext2D) => () => {
		const pulse = (Math.sin(frame * 0.35) + 1) / 2
		const cx = width / 2
		const cy = height / 2
		const unit = Math.min(width, height)

		context.save()

		// Light red wash so the tile reads as caught in the blast without hiding the
		// victim sprite the marker sits over.
		context.fillStyle = `rgba(239, 68, 68, ${0.12 + pulse * 0.1})`
		context.fillRect(0, 0, width, height)

		// Outward-pulsing impact ring.
		context.lineWidth = 2
		context.strokeStyle = `rgba(254, 202, 202, ${0.78 + pulse * 0.2})`
		context.beginPath()
		context.arc(cx, cy, unit * 0.3 + pulse * (unit * 0.08), 0, Math.PI * 2)
		context.stroke()

		// Steady inner ring for a target-locked feel.
		context.strokeStyle = `rgba(239, 68, 68, ${0.55 + pulse * 0.2})`
		context.beginPath()
		context.arc(cx, cy, unit * 0.16, 0, Math.PI * 2)
		context.stroke()

		// Crosshair ticks at the four edges, pointing in at the impact.
		const reach = unit * 0.44
		const inner = unit * 0.32
		context.strokeStyle = `rgba(254, 202, 202, ${0.85 + pulse * 0.1})`
		context.lineWidth = 2
		context.beginPath()
		context.moveTo(cx, cy - reach)
		context.lineTo(cx, cy - inner)
		context.moveTo(cx, cy + reach)
		context.lineTo(cx, cy + inner)
		context.moveTo(cx - reach, cy)
		context.lineTo(cx - inner, cy)
		context.moveTo(cx + reach, cy)
		context.lineTo(cx + inner, cy)
		context.stroke()

		context.restore()
	}

// Persistent enemy-threat overlay. Deliberately distinct from the active attack
// highlight: a deeper crimson wash, a *counter*-diagonal hatch (the attack hatch
// leans the other way), and a dashed perimeter instead of corner crosshairs — so
// "where the enemy can hit me" never gets confused with "where my unit can hit".
const threatHighlight =
	(width: number, height: number, frame: number) =>
	(context: CanvasRenderingContext2D) =>
	(active: boolean) => {
		if (!active) return
		const pulse = (Math.sin(frame * 0.35) + 1) / 2
		drawThreatHighlight(context, width, height, frame, pulse)
	}

const drawThreatHighlight = (
	context: CanvasRenderingContext2D,
	width: number,
	height: number,
	frame: number,
	pulse: number
) => {
	context.save()

	// Deeper crimson wash, a touch stronger than the active attack red.
	context.fillStyle = `rgba(190, 18, 60, ${0.15 + pulse * 0.07})`
	context.fillRect(0, 0, width, height)

	// Counter-diagonal hatch (bottom-left → top-right), mirroring the attack
	// hatch's lean so the two patterns read apart at a glance.
	context.save()
	context.beginPath()
	context.rect(0, 0, width, height)
	context.clip()
	context.strokeStyle = `rgba(244, 63, 94, ${0.4 + pulse * 0.16})`
	context.lineWidth = 2
	const spacing = Math.max(8, Math.round(width / 7))
	const offset = ((frame * 1.5) % spacing) - spacing
	for (let x = offset - height; x < width + height; x += spacing) {
		context.beginPath()
		context.moveTo(x, height)
		context.lineTo(x + height, 0)
		context.stroke()
	}
	context.restore()

	// Dashed crimson perimeter — a steady frame around the danger area.
	context.strokeStyle = `rgba(254, 205, 211, ${0.7 + pulse * 0.12})`
	context.lineWidth = 1.5
	const dash = Math.max(4, Math.round(width / 10))
	context.setLineDash([dash, dash])
	context.strokeRect(1.5, 1.5, width - 3, height - 3)
	context.setLineDash([])

	context.restore()
}

const advice =
	(width: number, height: number) =>
	(context: CanvasRenderingContext2D) =>
	(highlight: TileHighlight | undefined, advice: HTMLImageElement) => {
		// Drawn on every actionable tile. The base glyph (column 0) marks what the
		// tile *is* — footsteps on a reachable move tile (row 0), the red marker on
		// an attackable one (row 1) — and a severity badge layered on top rates it:
		// move advice in column 1, attack advice in column 2, rows good→terrible.
		// Firing-shadow tiles aren't real targets, the selected unit's own (origin)
		// tile isn't a move destination, and reach-only attack tiles have no enemy to
		// rate — none of them carry an advice icon.
		if (!highlight || highlight.shadowed || highlight.origin || highlight.reachOnly) return

		// Base glyph at half strength so it reads as a wash beneath the badge.
		context.globalAlpha = 0.5
		context.drawImage(
			advice,
			0,
			highlight.type * spriteSize,
			spriteSize,
			spriteSize,
			0,
			0,
			width,
			height
		)
		context.globalAlpha = 1
		// Severity badge: column 1 for move advice, column 2 for attack advice.
		context.drawImage(
			advice,
			spriteSize + highlight.type * spriteSize,
			highlight.tip * spriteSize,
			spriteSize,
			spriteSize,
			0,
			0,
			width,
			height
		)
	}

const playInfo =
	(width: number, height: number, scale: number) =>
	(context: CanvasRenderingContext2D) =>
	(unit: UnitObject | null) => {
		if (!unit) return

		const max = unitData[unit.type].health
		const actual = unit?.health ?? max
		// `displayHealth` is the eased value the bar slides to after combat; fall back
		// to the real health when no animation is in flight. Stay visible whenever
		// *either* value is below full so a heal still shows the bar rising to the cap
		// and damage from full still shows it draining from the cap.
		const health = unit?.displayHealth ?? actual
		if (health >= max && actual >= max) return

		const percentage = Math.max(0, Math.min(1, health / max))

		// Gradient [light → dark] per health band — softer than raw green/red.
		const [light, dark] =
			percentage > 0.65
				? ['#86efac', '#22c55e']
				: percentage > 0.35
					? ['#fde047', '#eab308']
					: ['#fca5a5', '#ef4444']

		const offset = 5 / scale
		const margin = offset
		const barHeight = offset * 1.3
		const barWidth = width - margin * 2
		const x = margin
		const y = height - barHeight - margin
		const radius = barHeight / 2

		context.save()

		// Track: dark translucent pill with a soft drop shadow so the bar stays
		// legible over bright sprites or terrain behind it.
		context.shadowColor = 'rgba(0,0,0,0.5)'
		context.shadowBlur = offset * 0.6
		context.shadowOffsetY = offset * 0.15
		context.fillStyle = 'rgba(15,23,42,0.85)'
		context.beginPath()
		context.roundRect(x, y, barWidth, barHeight, radius)
		context.fill()
		context.shadowColor = 'transparent'
		context.shadowBlur = 0
		context.shadowOffsetY = 0

		// Fill: vertical gradient clipped to current health, inset slightly so the
		// dark track reads as a clean border around it.
		const inset = barHeight * 0.18
		const fillHeight = barHeight - inset * 2
		const fillWidth = Math.max(0, (barWidth - inset * 2) * percentage)
		if (fillWidth > 0) {
			const fillRadius = fillHeight / 2
			const gradient = context.createLinearGradient(0, y, 0, y + barHeight)
			gradient.addColorStop(0, light)
			gradient.addColorStop(1, dark)
			context.fillStyle = gradient
			context.beginPath()
			context.roundRect(x + inset, y + inset, fillWidth, fillHeight, fillRadius)
			context.fill()

			// Glossy highlight along the top of the fill for a bit of depth.
			context.fillStyle = 'rgba(255,255,255,0.35)'
			context.beginPath()
			context.roundRect(x + inset, y + inset, fillWidth, fillHeight * 0.4, fillRadius)
			context.fill()
		}

		context.restore()
	}

const captureProgress =
	(width: number, height: number, scale: number) =>
	(context: CanvasRenderingContext2D) =>
	(building: BuildingObject | null) => {
		if (!building) return
		const max = buildingData[building.type]?.stature ?? 0
		if (max <= 0) return
		const current = typeof building.stature === 'number' ? building.stature : max
		if (current >= max) return

		// Capture reads as a vertical "health bar" pinned to the tile's TOP-left
		// corner — the unit HP bar's look rotated 90°. Kept to 60% of the tile
		// height and anchored at the top so it clears the unit's HP bar (which sits
		// along the bottom edge). Fills bottom-up as the building is taken over
		// (stature draining max → 0, so a full bar == captured), in a distinct
		// sky-blue so it never reads as a unit's health.
		const percentage = Math.max(0, Math.min(1, 1 - current / max))

		const offset = 5 / scale
		const margin = offset
		const barWidth = offset * 1.3
		const barHeight = (height - margin * 2) * 0.6
		const x = margin
		const y = margin
		const radius = barWidth / 2

		context.save()

		// Track: dark translucent pill with a soft drop shadow so it stays legible
		// over bright sprites or terrain behind it.
		context.shadowColor = 'rgba(0,0,0,0.5)'
		context.shadowBlur = offset * 0.6
		context.shadowOffsetX = offset * 0.15
		context.fillStyle = 'rgba(15,23,42,0.85)'
		context.beginPath()
		context.roundRect(x, y, barWidth, barHeight, radius)
		context.fill()
		context.shadowColor = 'transparent'
		context.shadowBlur = 0
		context.shadowOffsetX = 0

		// Fill: clipped to capture progress, grown from the bottom and inset slightly
		// so the dark track reads as a clean border around it.
		const inset = barWidth * 0.18
		const fillWidth = barWidth - inset * 2
		const fillHeight = Math.max(0, (barHeight - inset * 2) * percentage)
		if (fillHeight > 0) {
			const fillRadius = fillWidth / 2
			const fillX = x + inset
			const fillY = y + barHeight - inset - fillHeight
			const gradient = context.createLinearGradient(0, y + barHeight, 0, y)
			gradient.addColorStop(0, '#7dd3fc')
			gradient.addColorStop(1, '#0ea5e9')
			context.fillStyle = gradient
			context.beginPath()
			context.roundRect(fillX, fillY, fillWidth, fillHeight, fillRadius)
			context.fill()

			// Glossy highlight down the left of the fill for a bit of depth.
			context.fillStyle = 'rgba(255,255,255,0.35)'
			context.beginPath()
			context.roundRect(fillX, fillY, fillWidth * 0.4, fillHeight, fillRadius)
			context.fill()
		}

		context.restore()
	}

// Shared "$N" funds pill — the common look *and* placement for every on-board
// money readout (a building's income reservoir, a Warmachine's wallet): a
// right-aligned gold pill pinned to the tile's bottom-right over a translucent
// black plate, dimming to a muted bronze once the figure hits zero so "tapped
// out" reads at a glance. Sits low so it clears the capture countdown (top-left).
// The HP bar is drawn AFTER this (see the per-tile draw order) so unit health
// always paints on top of the pill rather than the other way round.
const drawFundsPill = (
	context: CanvasRenderingContext2D,
	width: number,
	height: number,
	scale: number,
	value: number
) => {
	const offset = 5 / scale
	const fontSize = Math.max(8, Math.round(height / 4))
	const text = `$${value}`
	context.save()
	context.font = `bold ${fontSize}px sans-serif`
	context.textBaseline = 'top'
	context.textAlign = 'right'
	const padding = offset
	const boxWidth = context.measureText(text).width + padding * 2
	const boxHeight = fontSize + offset
	const right = width - offset
	const top = height - boxHeight - offset
	context.fillStyle = 'rgba(0,0,0,0.65)'
	context.fillRect(right - boxWidth, top, boxWidth, boxHeight)
	context.fillStyle = value > 0 ? '#ffd84d' : '#b9883a'
	context.fillText(text, right - padding, top + offset * 0.5)
	context.restore()
}

// Income reserve tag for a funds building (City / Oil Refinery / Oil Rig): how
// much is left in its reservoir. It pays full income each turn until this drains,
// then only a trickle (see modifiers/supplyIncome). Pinned bottom-right so it
// clears the capture countdown (top-left) and the building art's centre, and only
// shown for buildings with a reservoir.
const incomeReserve =
	(width: number, height: number, scale: number) =>
	(context: CanvasRenderingContext2D) =>
	(building: BuildingObject | null) => {
		if (!building) return
		if (typeof building.team !== 'number') return
		const data = buildingData[building.type]
		const reservoir = data?.resources ?? 0
		if (reservoir <= 0 || (data?.income ?? 0) <= 0) return
		const remaining = typeof building.resources === 'number' ? building.resources : reservoir
		drawFundsPill(context, width, height, scale, remaining)
	}

// Holdings tag for a Warmachine (wallet unit): the same funds pill — same look and
// same bottom-right placement — the income buildings use. It surfaces the unit's
// private wallet, the funds it spends building units and refills by mining ore.
// Drawn before the HP bar so a damaged Warmachine's health paints on top of it.
const walletLabel =
	(width: number, height: number, scale: number) =>
	(context: CanvasRenderingContext2D) =>
	(unit: UnitObject | null) => {
		if (!unit || !isWalletUnit(unit)) return
		drawFundsPill(context, width, height, scale, walletOf(unit))
	}

// Route arrow drawn programmatically to match the new highlight aesthetic:
// glowing cyan path + chevron arrowhead on the end tile. Each segment is drawn
// in its base orientation (state 0 = south-tail, 1 = N→E corner, 2 = horizontal,
// 3 = east-pointing arrowhead); the caller rotates the canvas to orient it.
// The arrowhead lands at the tile centre so the destination reads as "stop
// here" rather than "continue past".
const route =
	(width: number, height: number) =>
	(context: CanvasRenderingContext2D) =>
	(route: Route | undefined) => {
		if (!route) return

		context.save()
		context.translate(width / 2, height / 2)
		context.rotate((route.rotate * Math.PI) / 2)
		context.translate(-width / 2, -height / 2)
		drawRouteSegment(context, width, height, route.state)
		context.restore()
	}

const drawRouteSegment = (ctx: CanvasRenderingContext2D, w: number, h: number, state: number) => {
	const cx = w / 2
	const cy = h / 2
	const thickness = Math.max(8, Math.round(w / 6))
	const colorMain = 'rgba(56, 189, 248, 0.95)'
	const colorGlow = 'rgba(125, 211, 252, 0.45)'
	// Arrowhead lands at tile centre; the shaft on the end tile only reaches the
	// base of the chevron so the silhouette clearly terminates at the centre.
	const arrowDepth = Math.round(w * 0.22)
	const shaftEndX = cx - arrowDepth

	let path: [number, number][] = []
	switch (state) {
		case 0:
			path = [
				[cx, cy],
				[cx, h],
			]
			break
		case 1:
			path = [
				[cx, 0],
				[cx, cy],
				[w, cy],
			]
			break
		case 2:
			path = [
				[0, cy],
				[w, cy],
			]
			break
		case 3:
			path = [
				[0, cy],
				[shaftEndX, cy],
			]
			break
	}

	ctx.lineCap = 'round'
	ctx.lineJoin = 'round'

	// Outer glow halo
	ctx.strokeStyle = colorGlow
	ctx.lineWidth = thickness + 5
	strokePath(ctx, path)

	// Main body
	ctx.strokeStyle = colorMain
	ctx.lineWidth = thickness
	strokePath(ctx, path)

	if (state === 3) drawArrowhead(ctx, cx, cy, shaftEndX, thickness, colorMain, colorGlow)
}

const strokePath = (ctx: CanvasRenderingContext2D, path: [number, number][]) => {
	if (path.length < 2) return
	ctx.beginPath()
	ctx.moveTo(path[0][0], path[0][1])
	for (let i = 1; i < path.length; i++) ctx.lineTo(path[i][0], path[i][1])
	ctx.stroke()
}

const drawArrowhead = (
	ctx: CanvasRenderingContext2D,
	cx: number,
	cy: number,
	baseX: number,
	thickness: number,
	main: string,
	glow: string
) => {
	const tipX = cx
	const wing = thickness * 1.1

	// Halo
	ctx.fillStyle = glow
	ctx.beginPath()
	ctx.moveTo(tipX + 2, cy)
	ctx.lineTo(baseX - 3, cy - wing - 2)
	ctx.lineTo(baseX - 3, cy + wing + 2)
	ctx.closePath()
	ctx.fill()

	// Main triangle
	ctx.fillStyle = main
	ctx.beginPath()
	ctx.moveTo(tipX, cy)
	ctx.lineTo(baseX, cy - wing)
	ctx.lineTo(baseX, cy + wing)
	ctx.closePath()
	ctx.fill()

	// Inner highlight pip — small white reflection so the arrowhead reads as 3D.
	ctx.fillStyle = 'rgba(255, 255, 255, 0.7)'
	ctx.beginPath()
	ctx.moveTo(tipX - thickness * 0.45, cy)
	ctx.lineTo(baseX + thickness * 0.1, cy - wing * 0.5)
	ctx.lineTo(baseX + thickness * 0.1, cy + wing * 0.5)
	ctx.closePath()
	ctx.fill()
}
