import {
	clearSearchedSuspicion,
	decayStealthSuspicion,
	observeStealthSightings,
} from './stealthMemory'
import { updateFogBelief } from './fogMemory'

/** Bring what `team` remembers of its enemies up to date as its turn opens. */
export const openCpuTurn = (map: MapObject, team: number): void => {
	// Not decayed here: what it learned on the enemy's turn is at full strength while it
	// plans. The one move the enemy then gets is what `closeCpuTurn` stands for.
	observeStealthSightings(map, team)
	clearSearchedSuspicion(map, team)
	updateFogBelief(map, team)
}

export const closeCpuTurn = (map: MapObject, team: number): void => decayStealthSuspicion(map, team)
