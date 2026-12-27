/**
 * What a map does when a turn changes hands, run inside the action that handed it on.
 * Keyed by board, so a simulated copy of the board never triggers it.
 */
const hooks = new WeakMap<object, () => void>()

export const setTurnHook = (map: object, hook: (() => void) | null): void => {
	if (hook) hooks.set(map, hook)
	else hooks.delete(map)
}

export const runTurnHook = (map: object): void => hooks.get(map)?.()
