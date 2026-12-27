/**
 * The only profile columns another player may be sent. The row also holds the
 * account's email, so a read that reaches a browser must name these.
 */
export const PUBLIC_PROFILE_COLUMNS = [
	'id',
	'auth',
	'username',
	'display_name',
	'profile_image_url',
	'bio',
	'created_at',
]
