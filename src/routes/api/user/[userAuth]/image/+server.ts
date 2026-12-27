import { error } from '@sveltejs/kit'
import { db, storage } from '#lib/dontcode/server.ts'
import { logToErrorDb } from '#lib/Security/serverLogs.ts'
import { generateKey } from '#lib/Security/keys.ts'
import { rasterImageType, readCapped } from '#lib/Security/imageBytes.ts'

const MAX_AVATAR_BYTES = 4_000_000

export const POST = async ({ params, request, locals }) => {
	const { userAuth } = params
	if (!locals.user) throw error(401, 'Sign in to change your picture.')
	if (locals.user !== userAuth) {
		throw error(403, 'You can only change your own picture.')
	}

	const bytes = await readCapped(request.body, MAX_AVATAR_BYTES)
	if (!bytes) throw error(413, 'That picture is too large. The limit is 4 MB.')

	const contentType = rasterImageType(bytes)
	if (!contentType) throw error(400, 'Use a PNG, JPEG, GIF or WebP picture.')

	const { url } = await storage.uploadPublic(`user-images/${generateKey()}`, bytes, contentType)

	try {
		await db.update('profiles', { auth: userAuth }, { profile_image_url: url })
	} catch (msg) {
		await logToErrorDb(msg)
		throw error(500, 'Could not save image url to database')
	}

	return Response.json({ url })
}
