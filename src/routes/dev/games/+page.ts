import { dev } from '$app/env'
import { error } from '@sveltejs/kit'

// Dev-only async-games playground — unreachable in production builds.
export const load = () => {
	if (!dev) throw error(404, 'Not found')
}

export const ssr = false
