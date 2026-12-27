// @vitest-environment node
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

type Rule = { source: string; headers: { key: string; value: string }[] }

const { headers: rules } = JSON.parse(readFileSync('vercel.json', 'utf8')) as { headers: Rule[] }

const sent = (path: string, key: string) =>
	rules
		.filter((rule) => new RegExp(`^${rule.source}$`).test(path))
		.flatMap((rule) => rule.headers)
		.filter((header) => header.key.toLowerCase() === key.toLowerCase())
		.map((header) => header.value)

describe('who may frame the site', () => {
	// DontCode's editor shows the live site in a frame.
	it.each(['/', '/play', '/api/health'])('%s allows itself and DontCode only', (path) => {
		expect(sent(path, 'Content-Security-Policy')).toEqual([
			"frame-ancestors 'self' https://dontcode.co https://*.dontcode.co",
		])
		expect(sent(path, 'X-Frame-Options')).toEqual([])
	})

	it("an uploaded picture keeps its route's own policy", () => {
		expect(sent('/api/img/a/b.png', 'Content-Security-Policy')).toEqual([])
		expect(sent('/api/img/a/b.png', 'X-Frame-Options')).toEqual(['SAMEORIGIN'])
	})
})
