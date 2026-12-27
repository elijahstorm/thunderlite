// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
	sub: null as Record<string, unknown> | null,
	updates: [] as string[],
}))

vi.mock('#lib/dontcode/server.ts', () => ({
	payments: {
		getSubscription: async () => h.sub,
		updateSubscriptionStatus: async (sub: object, status: string) => {
			h.updates.push(status)
			return { ...sub, status, cancelAtPeriodEnd: false }
		},
	},
}))

import { getSubscriptionView, resumeSubscription } from '#lib/Pro/subscription.server.ts'

const later = new Date(Date.now() + 86_400_000).toISOString()
const sub = (status: string, cancelAtPeriodEnd: boolean) => ({
	id: 's',
	planId: 'monthly',
	status,
	cancelAtPeriodEnd,
	currentPeriodEnd: later,
})

beforeEach(() => {
	h.updates.length = 0
})

describe('resumeSubscription', () => {
	it('undoes a pending cancellation', async () => {
		h.sub = sub('active', true)
		expect(await resumeSubscription('ada')).toMatchObject({ status: 'active' })
		expect(h.updates).toEqual(['active'])
	})

	it.each(['past_due', 'incomplete', 'paused', 'cancelled'])(
		'never turns a %s subscription active without a payment',
		async (status) => {
			h.sub = sub(status, true)
			expect(await resumeSubscription('ada')).toBeNull()
			expect(h.updates).toEqual([])
		}
	)

	it('leaves one that is already renewing alone', async () => {
		h.sub = sub('active', false)
		expect(await resumeSubscription('ada')).toBeNull()
		expect(h.updates).toEqual([])
	})

	it('does not show an unpaid reservation as support', async () => {
		h.sub = sub('incomplete', false)
		expect(await getSubscriptionView('ada')).toMatchObject({ isPro: false })
	})
})
