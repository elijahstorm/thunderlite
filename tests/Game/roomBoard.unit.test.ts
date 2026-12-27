// @vitest-environment node
import { beforeEach, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ map: 'first', boards: new Map<string, string>(), down: false }))

vi.mock('#lib/Security/serverLogs.ts', () => ({ logToErrorDb: async () => {} }))
vi.mock('#lib/Map/hashLoader.ts', () => ({ getMapData: async () => ({ mapHash: h.map }) }))
vi.mock('#lib/dontcode/server.ts', () => ({
	db: {
		findOne: async (_table: string, { where }: { where: { session: string } }) => {
			if (h.down) throw new Error('no such table')
			const map_data = h.boards.get(where.session)
			return map_data ? { map_data } : null
		},
		insertIgnoreConflict: async (_t: string, row: { session: string; map_data: string }) => {
			if (h.down) throw new Error('no such table')
			if (h.boards.has(row.session)) return null
			h.boards.set(row.session, row.map_data)
			return row
		},
	},
}))

import { pinRoomBoard, roomBoard } from '#lib/Game/roomBoard.server.ts'

beforeEach(() => {
	h.map = 'first'
	h.boards.clear()
	h.down = false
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
	h.down = true
	expect(await pinRoomBoard('room', 'm')).toBe('first')
})
