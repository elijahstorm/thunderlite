// @vitest-environment node
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = Record<string, unknown>
type Options = { select?: string[] }

const h = vi.hoisted(() => ({ tables: {} as Record<string, Record<string, unknown>[]> }))

vi.mock('#lib/Security/serverLogs.ts', () => ({ logToErrorDb: () => {} }))
vi.mock('#lib/dontcode/server.ts', () => {
	// Like the gateway: no `select` means every column.
	const read = (table: string, { select }: Options = {}): Row[] =>
		(h.tables[table] ?? []).map((row) =>
			select ? Object.fromEntries(select.map((column) => [column, row[column]])) : { ...row }
		)
	return {
		db: {
			find: async (table: string, options?: Options) => read(table, options),
			findOne: async (table: string, options?: Options) => read(table, options)[0] ?? null,
			count: async () => 0,
		},
	}
})

import { getUserDBDataFromAuth, queryUsersByAuth } from '#lib/Database/getUserData.ts'
import { queryFriends, queryUsers } from '#lib/Database/queryUsers.ts'

beforeEach(() => {
	h.tables = {
		profiles: [
			{
				id: 1,
				auth: 'ada',
				username: 'ada_l',
				display_name: 'Ada',
				profile_image_url: 'https://x.test/a.png',
				bio: 'hi',
				created_at: '2026-01-01',
				email: 'secret@example.com',
				private: false,
			},
		],
		relationships: [{ source: 'me', target: 'ada', status: 'friends' }],
	}
})

describe('profiles sent to other players', () => {
	it.each<[string, () => Promise<unknown>]>([
		['one player', () => getUserDBDataFromAuth('ada')],
		['a batch', () => queryUsersByAuth(['ada'])],
		['the public list', () => queryUsers({}, 'me')],
		['the friends list', () => queryFriends({}, 'me')],
	])('%s carries no email', async (_name, read) => {
		const sent = JSON.stringify(await read())
		expect(sent).toContain('ada_l')
		expect(sent).toContain('2026-01-01')
		expect(sent).not.toContain('secret@example.com')
		expect(sent).not.toContain('"private"')
	})

	it('no read of the table anywhere leaves its columns unnamed', () => {
		const files = readdirSync('src', { recursive: true, encoding: 'utf8' })
			.filter((file) => /\.(ts|svelte)$/.test(file))
			.map((file) => join('src', file))
		const reads = files.flatMap((file) =>
			[
				...readFileSync(file, 'utf8').matchAll(
					/\.find(?:One)?(?:<[^(]*>)?\(\s*'profiles',([\s\S]*?)\n\t*\}?\)/g
				),
			].map((match) => ({ file, named: match[1].includes('select:') }))
		)
		expect(reads.length).toBeGreaterThanOrEqual(10)
		expect(reads.filter((read) => !read.named)).toEqual([])
	})
})
