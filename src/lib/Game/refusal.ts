/**
 * The way back if a rule turns out to be wrong: `false` records and plays an illegal
 * turn, and still logs it.
 */
export const REFUSE_ILLEGAL_MOVES = true

/**
 * Hide on the server what a player can't see. Applies to matches opened while it is on;
 * `false` also sends matches already under way back to sharing the whole board.
 */
export const FOG_ON_SERVER = false
