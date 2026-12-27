import { type RequestHandler } from '@sveltejs/kit'
import { auth } from '#lib/dontcode/server.ts'
import { readJsonBody } from '#lib/dontcode/cookies.ts'

/** Confirm a new account with the 6-digit code emailed during signup. */
export const POST: RequestHandler = async ({ request }) => {
	const body = await readJsonBody(request)
	const code = typeof body.code === 'string' ? body.code.trim() : ''
	const email = typeof body.email === 'string' ? body.email.trim() : ''
	if (!code || !email) {
		return Response.json(
			{ success: false, error: 'Enter your email and the code we sent to it' },
			{ status: 400 }
		)
	}

	const result = await auth.verifyEmail(code, email, request)
	if (!result.success) {
		return Response.json(
			{ success: false, error: result.error ?? 'That code is invalid or has expired' },
			{ status: 400 }
		)
	}

	// verify-email does not return tokens — the client signs in afterwards.
	return Response.json({ success: true })
}
