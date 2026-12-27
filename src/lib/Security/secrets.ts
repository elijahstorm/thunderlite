import { createHash, timingSafeEqual } from 'node:crypto'

const digest = (value: string) => createHash('sha256').update(value).digest()

/** Compare a caller's secret in constant time. An unset secret matches nothing. */
export const secretMatches = (offered: string | null, expected: string | undefined): boolean =>
	!!expected && offered !== null && timingSafeEqual(digest(offered), digest(expected))
