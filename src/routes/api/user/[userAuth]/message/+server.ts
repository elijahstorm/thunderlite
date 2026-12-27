import { error } from '@sveltejs/kit'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'
import { db, realtime } from '#lib/dontcode/server.ts'
import { notify, profileName, rememberEmail } from '#lib/Notifications/email.server.ts'
import { newMessage } from '#lib/Notifications/templates.ts'
import { getBlockState } from '#lib/Database/Relationships/blocking.ts'
import { MAX_MESSAGE_CHARS } from '#lib/Database/validators.ts'

export const POST = async ({ params, request, locals }) => {
	const message = (await request.formData()).get('chat-input')?.toString()
	if (!message) return Response.json({ status: 'no message' })
	if (message.length > MAX_MESSAGE_CHARS) return Response.json({ status: 'too long' })
	const { userAuth } = params
	const source = locals.user
	const target = userAuth
	if (!source) return Response.json({ status: 'not logged in' })
	if (source === target) return Response.json({ status: 'same' })

	// A block kills the conversation in both directions, and this is the gate
	// that makes it real: the insert, the realtime push and the email all hang
	// off it. The reply is the same either way — naming which side blocked whom
	// would hand the blocked player the one fact a block exists to withhold.
	const { blocked } = await getBlockState(source, target)
	if (blocked) return Response.json({ status: 'blocked' })

	let status = 'unknown'

	try {
		await db.insert('messages', { source, target, message })
		status = 'ok'
	} catch (msg) {
		await logToErrorDb(msg)
		throw error(500, 'Invalid target auth or message string')
	}

	// Live delivery: push to the recipient's private mailbox. The browser never
	// holds publish rights — the server publishes on its behalf. Best-effort, so
	// if realtime is down the message still landed in the DB above and shows on
	// the recipient's next load/poll.
	await realtime.tryPublish(`dm:${target}`, {
		source,
		target,
		message,
		created_at: new Date().toISOString(),
	})

	// Email the recipient, at most once per sender per hour so an active chat
	// does not turn into a flood of emails. The realtime push above is the
	// primary channel; this catches recipients who are away.
	const hourBucket = new Date().toISOString().slice(0, 13)
	const preview = message.length > 140 ? `${message.slice(0, 140)}…` : message
	await rememberEmail(source, locals.userEmail)
	await notify({
		userAuth: target,
		category: 'social',
		dedupKey: `dm:${source}:${target}:${hourBucket}`,
		content: newMessage(await profileName(source), preview, source),
	})

	return Response.json({ status })
}
