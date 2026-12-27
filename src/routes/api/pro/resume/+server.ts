import { error } from '@sveltejs/kit'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'
import { resumeSubscription } from '#lib/Pro/subscription.server.ts'
import { notify } from '#lib/Notifications/email.server.ts'
import { proResumed } from '#lib/Notifications/templates.ts'

/** Undo a pending cancellation — flip a canceling subscription back to active. */
export const POST = async ({ locals }) => {
	const userAuth = locals.user
	if (!userAuth) throw error(401, 'Not signed in')

	try {
		const subscription = await resumeSubscription(userAuth)
		if (!subscription) return Response.json({ status: 'none' })

		await notify({
			userAuth,
			category: 'subscription',
			dedupKey: `pro-resumed:${userAuth}:${subscription.currentPeriodEnd ?? 'end'}`,
			email: locals.userEmail,
			content: proResumed(subscription.currentPeriodEnd),
		})

		return Response.json({ status: 'ok', subscription })
	} catch (msg) {
		await logToErrorDb(msg)
		throw error(500, 'Could not resume subscription')
	}
}
