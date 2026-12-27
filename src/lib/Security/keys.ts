export const KEY_SOURCE = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz'

// Bytes past the last whole multiple of the alphabet would favor its first letters.
const UNBIASED_LIMIT = 256 - (256 % KEY_SOURCE.length)

/** Room codes and upload keys are what keep a link private, so they must not be guessable. */
export const generateKey = (length: number = 16) => {
	let key = ''
	while (key.length < length) {
		for (const byte of crypto.getRandomValues(new Uint8Array(length))) {
			if (byte < UNBIASED_LIMIT && key.length < length) key += KEY_SOURCE[byte % KEY_SOURCE.length]
		}
	}
	return key
}

/**
 * Public, URL-facing identifier for a stored map (`maps.public_id`). A 12-char
 * base62 id (62^12 ≈ 3e21) keeps shared `/map/<id>` links short and opaque while
 * leaving collisions astronomically unlikely; the `unique` constraint on
 * `public_id` is the real backstop, and the upload endpoint retries on the rare
 * clash. Replaces the old content-addressed SHA-256 map key.
 */
export const generateMapId = () => generateKey(12)
