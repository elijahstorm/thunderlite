<script lang="ts">
	import type { PageData } from './$types'
	import MatchView from '#lib/Components/Play/MatchView.svelte'

	interface Props {
		data: PageData
	}

	let { data }: Props = $props()
</script>

<!-- Only two things reach this page: the editor's ephemeral hand-off and (in
     dev) the local skirmish fallback. A real room redirects to /play/[session]. -->
<MatchView
	userSession={data.userSession}
	gameSession={data.gameSession}
	mapHash={data.mapHash}
	localTeam={data.localTeam ?? 0}
	roster={data.roster ?? {}}
	memberKeys={data.memberKeys ?? {}}
	memberTeams={data.memberTeams ?? {}}
	aiTeams={data.aiTeams ?? []}
	isAiDriver={data.isAiDriver ?? false}
	asyncGame={data.asyncGame ?? false}
	turnDeadline={data.turnDeadline ?? null}
	seed={data.seed ?? null}
/>
