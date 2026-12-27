import { fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import ChatInput from '#lib/Components/Widgets/Social/Chat/ChatInput.svelte'

const h = vi.hoisted(() => ({
	addToast: vi.fn(),
	setErrorPage: vi.fn(),
}))
vi.mock('as-toast', () => ({ addToast: h.addToast }))
vi.mock('$app/forms', () => ({
	enhance: (
		form: HTMLFormElement,
		submit: (input: object) => (output: object) => Promise<void>
	) => {
		form.addEventListener('submit', async (event) => {
			event.preventDefault()
			const done = submit({ formData: new FormData(form), cancel: () => {} })
			await done?.({ result: await (await fetch('/')).json(), update: h.setErrorPage })
		})
	},
}))

const send = async (result: object) => {
	vi.stubGlobal('fetch', async () => Response.json(result))
	const onsend = vi.fn()
	render(ChatInput, { props: { target: 'them', onsend } })
	const input = screen.getByPlaceholderText<HTMLInputElement>('Write a message…')
	await fireEvent.input(input, { target: { value: 'hello' } })
	await fireEvent.submit(input.form!)
	return { input, onsend }
}

afterEach(() => {
	vi.unstubAllGlobals()
	vi.clearAllMocks()
})

describe('sending a chat message', () => {
	it('shows it, clears the box and says nothing more', async () => {
		const { input, onsend } = await send({ status: 'ok' })
		expect(onsend).toHaveBeenCalledWith({ message: 'hello' })
		expect(input.value).toBe('')
		await new Promise((done) => setTimeout(done, 20))
		expect(h.addToast).not.toHaveBeenCalled()
	})

	it('keeps the chat on screen when the send fails', async () => {
		await send({ type: 'error', error: { status: 500, message: 'Internal Error' } })
		await waitFor(() => expect(h.addToast).toHaveBeenCalled())
		expect(h.setErrorPage).not.toHaveBeenCalled()
	})
})
