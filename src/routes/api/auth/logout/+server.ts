import { type RequestHandler } from '@sveltejs/kit'
import { clearAccessTokenCookie } from '#lib/dontcode/cookies.ts'

export const POST: RequestHandler = async ({ cookies }) => {
	clearAccessTokenCookie(cookies)
	return Response.json({ success: true })
}
