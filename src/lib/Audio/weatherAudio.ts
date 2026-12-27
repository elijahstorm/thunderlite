import { audioEngine, type PlaySingleOptions } from '#lib/Audio/audioEngine.ts'
import { skyData } from '#lib/GameData/sky.ts'

/**
 * Environmental weather audio — loops the matching ambience on the single-active
 * `env` channel while a weather is active, and stops it on clear. The `env`
 * channel is ducked below its normal level so the loop sits *under* the music
 * rather than competing with it.
 *
 * Decoupled and headless-testable: all playback is injectable. The default
 * wiring drives the shared `audioEngine`. The weather → track mapping is a pure
 * function so it can be exercised in isolation.
 */

/** Weather ambiences available in the bank (`envManifest` `weather/*` keys). */
export type WeatherId = 'rain' | 'snow' | 'desert' | 'sunny'

const ENV_TRACK: Record<WeatherId, string> = {
	rain: 'weather/rain',
	snow: 'weather/snow',
	desert: 'weather/desert',
	sunny: 'weather/sunny',
}

/** Pure mapping: weather → env track id, or `null` when no weather is active. */
export function envForWeather(weather: WeatherId | null | undefined): string | null {
	return weather ? ENV_TRACK[weather] : null
}

/**
 * Sky-weather (F3) → env-ambience bridge.
 *
 * The in-game weather model is the per-tile *sky* layer (`Cloud` / `Storm`, see
 * `skyData`), but the audio bank ships only `rain / snow / desert / sunny`
 * ambiences — there is no dedicated cloud or storm loop. We map the available
 * sky weather to its nearest audible ambience: any active sky cover reads as
 * overcast `rain`. Keyed by sky *name* (not numeric index) so re-ordering
 * `skyData` can't silently break the mapping, and any future sky type falls
 * back to silence until it's mapped here.
 */
const SKY_WEATHER_AUDIO: Record<string, WeatherId> = {
	Cloud: 'rain',
	Storm: 'rain',
	// Wind-driven weathers read as the dry desert-wind ambience.
	Turbulence: 'desert',
	'Ash Plume': 'desert',
	Jetstream: 'desert',
}

/**
 * Derive the env ambience for a map's current sky layer, or `null` when the map
 * carries no audible sky weather. `Storm` outranks `Cloud` when both are on the
 * board (it's the more significant condition), though both currently sound the
 * same.
 */
export function weatherForMap(map: Pick<MapObject, 'layers'> | null | undefined): WeatherId | null {
	const sky = map?.layers?.sky
	if (!sky) return null
	let found: WeatherId | null = null
	for (const cell of sky) {
		if (!cell) continue
		const name = skyData[cell.type]?.name
		const weather = name ? SKY_WEATHER_AUDIO[name] : undefined
		if (!weather) continue
		if (name === 'Storm') return weather // most significant — short-circuit
		found = weather
	}
	return found
}

/** Default env duck multiplier so weather ambience sits under the music bed. */
export const WEATHER_DUCK = 0.4

export interface WeatherAudioOptions {
	/** Start a looping env track. Defaults to the shared audio engine. */
	playEnv?: (track: string, opts?: PlaySingleOptions) => void
	/** Stop the env loop. Defaults to the shared audio engine. */
	stopEnv?: () => void
	/**
	 * Apply the env duck multiplier. Composes with (does not overwrite) the
	 * player's env volume. Defaults to the audio engine.
	 */
	setEnvDuck?: (multiplier: number) => void
	/** Duck multiplier applied while weather plays. Defaults to `WEATHER_DUCK`. */
	duckVolume?: number
}

/**
 * Drives the `env` channel from the active weather. Call `setWeather(id)` when
 * weather turns on/changes and `clear()` (or `setWeather(null)`) when it lifts.
 * Switching to the same weather is a no-op, so it never restacks the loop.
 */
export class WeatherAudio {
	private readonly playEnv: (track: string, opts?: PlaySingleOptions) => void
	private readonly stopEnv: () => void
	private readonly setEnvDuck: (multiplier: number) => void
	private readonly duckVolume: number

	private current: WeatherId | null = null

	constructor(opts: WeatherAudioOptions = {}) {
		this.playEnv = opts.playEnv ?? ((track, o) => audioEngine.playEnv(track, o))
		this.stopEnv = opts.stopEnv ?? (() => audioEngine.stopEnv())
		this.setEnvDuck = opts.setEnvDuck ?? ((v) => audioEngine.setEnvDuck(v))
		this.duckVolume = opts.duckVolume ?? WEATHER_DUCK
	}

	/** The weather currently sounding, or `null`. */
	getActive(): WeatherId | null {
		return this.current
	}

	/** Activate / switch / clear weather ambience. */
	setWeather(weather: WeatherId | null): void {
		if (weather === this.current) return
		this.current = weather

		const track = envForWeather(weather)
		if (track === null) {
			this.stopEnv()
			return
		}
		// Duck the env channel so the loop stays beneath the music, without
		// clobbering the player's own env volume preference.
		this.setEnvDuck(this.duckVolume)
		this.playEnv(track, { loop: true })
	}

	/** Stop any active weather ambience. */
	clear(): void {
		this.setWeather(null)
	}
}

/** Shared, app-wide weather audio controller. */
export const weatherAudio = new WeatherAudio()
