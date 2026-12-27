import { defineEnvVars } from '@sveltejs/kit/env'

// Every one may be unset: the code that reads it decides what that means.
const optional = (value: string | undefined) => value

export const variables = defineEnvVars({
	DONTCODE_API_URL: { schema: optional },
	DONTCODE_API_KEY: { schema: optional },
	CRON_SECRET: { schema: optional },
	DIAGNOSTICS_TOKEN: { schema: optional },
	SITE_URL: { schema: optional },
	SUBSCRIPTION_USD_TO_KRW: { schema: optional },
})
