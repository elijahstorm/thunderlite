import { type RequestHandler } from '@sveltejs/kit'

/** Current-user lookup for client-side session state. Never exposes tokens. */
export const GET: RequestHandler = async ({ locals }) => {
	if (!locals.user) {
		return Response.json({ user: null })
	}

	return Response.json({
		user: {
			id: locals.user,
			email: locals.userEmail ?? null,
		},
	})
}
