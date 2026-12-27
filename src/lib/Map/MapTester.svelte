<script lang="ts">
	import { buildingData } from '#lib/GameData/building.ts'
	import { unitData } from '#lib/GameData/unit.ts'
	import MapRender from './MapRender.svelte'
	import { mapStore } from './mapStore'

	let rows = 100
	let cols = 100

	const everything = <T,>(active: T[]) => active.map((data) => (data as ObjectType).type)
	const filter = <T,>(active: T[]) =>
		active.filter((data) => data !== null).map((data) => (data as ObjectType).type)

	const map: MapObject = $mapStore ?? {
		rows,
		cols,
		layers: {
			ground: Array.from({ length: rows * cols }, (_, index) => ({
				type: Math.random() * 3 > 1 ? 4 : 0,
				state: 0,
			})),
			sky: Array.from({ length: rows * cols }, (_, index) =>
				Math.random() * 100 > 7
					? null
					: {
							type: Math.floor(Math.random() * 2),
							tile: index * cols + rows,
							state: 0,
						}
			),
			units: Array.from({ length: rows * cols }, (_, index) =>
				Math.random() * 4 > 1
					? null
					: {
							type: Math.floor(Math.random() * unitData.length),
							tile: index * cols + rows,
							team: index % 2,
							state: 4,
						}
			),
			buildings: Array.from({ length: rows * cols }, (_, index) =>
				Math.random() * 4 > 1
					? null
					: {
							type: Math.floor(Math.random() * buildingData.length),
							tile: index * cols + rows,
							team: index % 2,
							state: 0,
						}
			),
		},
		filters: {
			ground: everything,
			sky: filter,
			units: filter,
			buildings: filter,
		},
		highlights: [],
		route: [],
	}

	mapStore.set(map)
</script>

<div class="p-6 h-screen">
	<MapRender {map} backdrop="game-backdrop" />
</div>
