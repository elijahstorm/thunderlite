import { error } from '@sveltejs/kit'
import { getUserDBDataFromAuth } from '#lib/Database/getUserData.ts'

export const GET = async ({ params, locals }) => {
	const userSession = locals.session
	if (!userSession) throw error(401, 'User not logged in')
	const { userAuth } = params
	const user = await getUserDBDataFromAuth(userAuth, locals.user)
	return Response.json({ user })
}
