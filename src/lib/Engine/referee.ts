import type { SerializedAction } from './Interactor/serializedAction'

/**
 * referee: set while the match on screen is decided on the server, because this browser
 * is only told what its player can see. The rules then stop calling a side beaten (its
 * other units may be in the dark), and a move waits to hear what it ran into.
 */
export type Referee = {
	/** What the move just emitted came to. Null when it was refused. */
	ruling: () => Promise<SerializedAction | null>
}

let seated: Referee | null = null

export const setReferee = (referee: Referee | null): void => void (seated = referee)

export const currentReferee = (): Referee | null => seated

/** For a board this browser does hold in full, such as a finished match played back. */
export const withoutReferee = <T>(fn: () => T): T => {
	const before = seated
	seated = null
	try {
		return fn()
	} finally {
		seated = before
	}
}
