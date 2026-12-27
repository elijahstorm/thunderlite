// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import { rasterImageType, readCapped } from '#lib/Security/imageBytes.ts'
import { generateKey, KEY_SOURCE } from '#lib/Security/keys.ts'
import { secretMatches } from '#lib/Security/secrets.ts'

const text = (value: string) => new TextEncoder().encode(value)

afterEach(() => vi.restoreAllMocks())

describe('rasterImageType', () => {
	it('reads the type from the bytes', () => {
		expect(rasterImageType(new Uint8Array([0x89, 80, 78, 71, 13, 10, 26, 10, 0]))).toBe('image/png')
		expect(rasterImageType(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg')
		expect(rasterImageType(text('GIF89a'))).toBe('image/gif')
		expect(rasterImageType(text('RIFF0000WEBPVP8 '))).toBe('image/webp')
	})

	it.each(['', '<svg xmlns="http://www.w3.org/2000/svg"/>', '<!doctype html>', 'RIFF0000WAVE'])(
		'refuses %j',
		(value) => expect(rasterImageType(text(value))).toBeNull()
	)
})

describe('readCapped', () => {
	it('returns the whole body within the cap', async () => {
		expect(await readCapped(new Response('12345').body, 5)).toEqual(text('12345'))
	})

	it('gives up past the cap', async () => {
		expect(await readCapped(new Response('123456').body, 5)).toBeNull()
	})
})

describe('generateKey', () => {
	it('draws from the crypto source, never Math.random', () => {
		const random = vi.spyOn(Math, 'random')
		const key = generateKey(400)
		expect(key).toHaveLength(400)
		expect([...key].every((char) => KEY_SOURCE.includes(char))).toBe(true)
		expect(random).not.toHaveBeenCalled()
	})

	it('skips the bytes that would favor the first letters', () => {
		let call = 0
		vi.spyOn(crypto, 'getRandomValues').mockImplementation((array) => {
			;(array as unknown as Uint8Array).fill(call++ === 0 ? 255 : 1)
			return array
		})
		expect(generateKey(4)).toBe('1111')
	})
})

describe('secretMatches', () => {
	it('accepts only the exact secret', () => {
		expect(secretMatches('abc', 'abc')).toBe(true)
		expect(secretMatches('abd', 'abc')).toBe(false)
		expect(secretMatches('abcd', 'abc')).toBe(false)
		expect(secretMatches(null, 'abc')).toBe(false)
	})

	it('lets nobody in when no secret is set', () => {
		expect(secretMatches('', undefined)).toBe(false)
		expect(secretMatches('', '')).toBe(false)
		expect(secretMatches('undefined', undefined)).toBe(false)
	})
})
