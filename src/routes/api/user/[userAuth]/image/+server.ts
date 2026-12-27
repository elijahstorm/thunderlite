import { error, json } from '@sveltejs/kit'
import { db, storage } from '$lib/dontcode/server'
import { logToErrorDb } from '$lib/Security/serverLogs.js'
import { generateKey } from '$lib/Security/keys.js'
import { rasterImageType, readCapped } from '$lib/Security/imageBytes'

const MAX_AVATAR_BYTES = 4_000_000

export const POST = async ({ params, request, locals }) => {
	const { userAuth } = params
	if (!locals.user) throw error(401, { message: 'Sign in to change your picture.' })
	if (locals.user !== userAuth) {
		throw error(403, { message: 'You can only change your own picture.' })
	}

	const bytes = await readCapped(request.body, MAX_AVATAR_BYTES)
	if (!bytes) throw error(413, { message: 'That picture is too large. The limit is 4 MB.' })

	const contentType = rasterImageType(bytes)
	if (!contentType) throw error(400, { message: 'Use a PNG, JPEG, GIF or WebP picture.' })

	const { url } = await storage.uploadPublic(`user-images/${generateKey()}`, bytes, contentType)

	try {
		await db.update('profiles', { auth: userAuth }, { profile_image_url: url })
	} catch (msg) {
		await logToErrorDb(msg)
		throw error(500, 'Could not save image url to database')
	}

	return json({ url })
}
