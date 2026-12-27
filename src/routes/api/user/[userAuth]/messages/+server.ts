import { error } from '@sveltejs/kit'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'
import { db } from '#lib/dontcode/server.ts'

export const GET = async ({ url, params, locals }) => {
	const { userAuth } = params
	const source = locals.user
	const target = userAuth
	if (!source) return Response.json({ status: 'not logged in' })
	if (source === target) return Response.json({ status: 'same' })
	const limit = 10
	const page = parseInt(url.searchParams.get('page') ?? '0')

	try {
		const messages = await db.find('messages', {
			where: {
				OR: [
					{ source, target },
					{ source: target, target: source },
				],
			},
			orderBy: { created_at: 'desc' },
			limit,
			offset: (page ?? 0) * limit,
		})

		return Response.json({ messages })
	} catch (msg) {
		await logToErrorDb(msg)
		throw error(500, 'Could not access database')
	}
}
