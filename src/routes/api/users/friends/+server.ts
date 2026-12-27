import { type RequestHandler } from '@sveltejs/kit'
import { queryFriends } from '#lib/Database/queryUsers.ts'

export const GET: RequestHandler = async ({ url, locals }) =>
	Response.json(
		await queryFriends({ page: parseInt(url.searchParams.get('page') ?? '0') }, locals.user)
	)
