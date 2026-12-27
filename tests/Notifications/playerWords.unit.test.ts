// @vitest-environment node
import { describe, expect, it } from 'vitest'
import * as t from '#lib/Notifications/templates.ts'

const ATTACK =
	'[Claim](https://evil.test) www.evil.test a@evil.test <https://evil.test>\n\n# Hi `x`'

const bodies: [string, (words: string) => string][] = [
	['friendRequest', (w) => t.friendRequest(w, 'a').markdownText],
	['friendAccepted', (w) => t.friendAccepted(w, 'a').markdownText],
	['newMessage from', (w) => t.newMessage(w, 'hi', 'a').markdownText],
	['newMessage preview', (w) => t.newMessage('Ada', w, 'a').markdownText],
	['matchResult', (w) => t.matchResult('win', w, 1).markdownText],
	['asyncYourTurn', (w) => t.asyncYourTurn(w, '3 days', 's').markdownText],
	['asyncAutoResigned', (w) => t.asyncAutoResigned(w, '3 days').markdownText],
	['asyncOpponentResigned', (w) => t.asyncOpponentResigned(w, 's').markdownText],
	['asyncOpponentTimedOut', (w) => t.asyncOpponentTimedOut(w, 's').markdownText],
]

describe('a player words in our emails', () => {
	it.each(bodies)('%s keeps them as plain words on one line', (_name, body) => {
		const attacked = body(ATTACK)
		expect(attacked).toContain('\\[Claim\\]\\(https\\://evil.test\\)')
		expect(attacked).not.toMatch(/(?<!\\):\/\/evil|www\.evil|(?<!\\)@evil|(?<!\\)`/)
		expect(attacked.split('\n')).toHaveLength(body('Ada').split('\n').length)
	})

	it('escapes what would start a heading or a list', () => {
		expect(t.newMessage('Ada', '# big', 'a').markdownText).toContain('> \\# big')
		expect(t.newMessage('Ada', '1. one', 'a').markdownText).toContain('> 1\\. one')
	})

	it('leaves ordinary words alone', () => {
		const words = "Don't go! See you at 5:30, ok?"
		expect(t.newMessage('Ada', words, 'a').markdownText).toContain(`> ${words}\n`)
	})

	it('keeps subjects to one line, unescaped', () => {
		expect(t.friendRequest('A_da\r\nBcc: x', 'a').subject).toBe(
			'A_da Bcc: x sent you a friend request'
		)
	})
})
