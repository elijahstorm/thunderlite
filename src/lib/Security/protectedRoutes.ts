/** Route prefixes that need a signed-in player and the derived game session. */
const PROTECTED_ROUTES = [
	'/onboarding',
	'/me',
	'/play',
	'/games',
	// The dashboard's "games waiting on your move" badge is counted from the
	// session. Deriving it is a local HMAC, so this costs no gateway calls.
	'/my',
	'/make',
	'/rooms',
	'/chat',
	'/api/game',
	'/api/realtime',
	'/api/chat',
	'/api/user',
	'/api/users',
	'/api/upload',
	'/api/pro',
]

/**
 * Decided from the route SvelteKit matched, never the raw URL: SvelteKit decodes
 * the path before matching, so `/api/%75sers` runs `/api/users`.
 */
export const isProtectedRoute = (routeId: string | null): boolean => {
	if (!routeId) return false
	const path = routeId.replace(/\/\([^/]+\)/g, '')
	return PROTECTED_ROUTES.some((route) => path === route || path.startsWith(`${route}/`))
}
