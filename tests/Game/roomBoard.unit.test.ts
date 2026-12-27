// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Row = { map_data: string; fogged?: boolean }
const h = vi.hoisted(() => ({ map: 'first', boards: new Map<string, Row>(), down: '' }))

vi.mock('#lib/Security/serverLogs.ts', () => ({ logToErrorDb: async () => {} }))
vi.mock('#lib/Map/hashLoader.ts', () => ({ getMapData: async () => ({ mapHash: h.map }) }))
vi.mock('#lib/Game/fogMatch.ts', () => ({ hasFog: (map: string) => map !== 'open' }))
vi.mock('#lib/dontcode/server.ts', () => ({
	db: {
		findOne: async (_table: string, { where }: { where: { session: string } }) => {
			if (h.down) throw new Error(h.down)
			return h.boards.get(where.session) ?? null
		},
		insertIgnoreConflict: async (_t: string, row: Row & { session: string }) => {
			if (h.down) throw new Error(h.down)
			if (h.boards.has(row.session)) return null
			h.boards.set(row.session, row)
			return row
		},
	},
}))

import { foggedBoard, pinRoomBoard, roomBoard } from '#lib/Game/roomBoard.server.ts'

beforeEach(() => {
	h.map = 'first'
	h.boards.clear()
	h.down = ''
})

it('keeps the board a match started on when the map is saved over', async () => {
	expect(await pinRoomBoard('room', 'm')).toBe('first')
	h.map = 'edited'
	expect(await pinRoomBoard('room', 'm')).toBe('first')
	expect(await roomBoard('room', 'm')).toBe('first')
	expect(await pinRoomBoard('next room', 'm')).toBe('edited')
})

it('reads the map for a room with no board, and never keeps one by reading', async () => {
	expect(await roomBoard('room', 'm')).toBe('first')
	expect(h.boards.size).toBe(0)
})

it('still opens the match when the board cannot be kept', async () => {
	h.down = 'no such table'
	expect(await pinRoomBoard('room', 'm')).toBe('first')
})

describe('a room whose players may only be told what they can see', () => {
	it('is one that started on a map with fog', async () => {
		await pinRoomBoard('foggy', 'm')
		h.map = 'open'
		await pinRoomBoard('clear', 'm')
		expect(await foggedBoard('foggy')).toBe('first')
		expect(await foggedBoard('clear')).toBeNull()
		expect(await foggedBoard('no board')).toBeNull()
	})

	it('is not guessed at when the board cannot be read', async () => {
		h.down = 'timed out'
		await expect(foggedBoard('unread')).rejects.toThrow('timed out')
	})

	it('does not exist before the database can say so', async () => {
		h.down = 'column "fogged" does not exist'
		expect(await foggedBoard('early')).toBeNull()
	})
})
