import { error } from '@sveltejs/kit'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'
import { db } from '#lib/dontcode/server.ts'

export const GET = async ({ params, locals }) => {
	const { userAuth } = params
	const source = locals.user
	const target = userAuth
	if (!source) return Response.json({ status: 'not logged in' })
	if (source === target) return Response.json({ status: 'same' })
	let status = 'unknown'

	try {
		const relationship = await db.findOne<{ status: string }>('relationships', {
			where: { source, target },
			select: ['status'],
		})

		if (relationship) {
			status = relationship.status
		}
	} catch (msg) {
		await logToErrorDb(msg)
		throw error(500, 'Could not access database')
	}

	return Response.json({ status })
}
