import type { ModifierHandler } from '#lib/Engine/modifiers/index.ts'
import { healTeam } from '#lib/Engine/modifiers/healTeam.ts'
import { supplyIncome } from '#lib/Engine/modifiers/supplyIncome.ts'
import { capture } from '#lib/Engine/modifiers/captureModifier.ts'
import {
	captureAllowAir,
	captureAllowGround,
	captureAllowSea,
} from '#lib/Engine/modifiers/captureAllow.ts'
import { instaLose } from '#lib/Engine/modifiers/instaLose.ts'
import { captureInstaLose } from '#lib/Engine/modifiers/captureInstaLose.ts'
import { cloak } from '#lib/Engine/modifiers/cloak.ts'
import { tracking } from '#lib/Engine/modifiers/tracking.ts'
import { radar } from '#lib/Engine/modifiers/radar.ts'
import { smoke } from '#lib/Engine/modifiers/smoke.ts'

export type ModifierPhase =
	| 'Start_Turn'
	| 'End_Turn'
	| 'Each_Turn'
	| 'Capture'
	| 'Move'
	| 'Idle'
	| 'Self_Action'
	| 'Can_Attack'
	| 'Damage'
	| 'Attack'
	| 'Death'
	| 'Properties'

export type ModifierRecord = {
	phase: ModifierPhase
	run?: ModifierHandler
}

export const modifierData = {
	hidden: { phase: 'Properties' },
	treacherous: { phase: 'Properties' },
	// Petrel Stormrider: treacherous sky (Storm) neither damages it (turnLoop's
	// applySkyEndOfTurnDamage) nor slows its flight (movement.ts drag).
	Storm_Rider: { phase: 'Properties' },
	Extra_Sight: { phase: 'Properties' },
	Trench: { phase: 'Properties' },
	Bulwark: { phase: 'Properties' },
	Conceals: { phase: 'Properties' },
	Amphibious: { phase: 'Properties' },
	Shallow: { phase: 'Properties' },
	Port: { phase: 'Properties' },
	'Start_Turn.Heal_Team': { phase: 'Start_Turn', run: healTeam },
	'Capture.Insta_Lose': { phase: 'Capture', run: captureInstaLose },
	'Capture.Allow_Ground': { phase: 'Capture', run: captureAllowGround },
	'Capture.Allow_Air': { phase: 'Capture', run: captureAllowAir },
	'Capture.Allow_Sea': { phase: 'Capture', run: captureAllowSea },
	'Each_Turn.Supply_Income': { phase: 'Each_Turn', run: supplyIncome },
	'Start_Turn.Capture': { phase: 'Start_Turn', run: capture },
	'Move.Tracking': { phase: 'Move', run: tracking },
	'Self_Action.Transport': { phase: 'Self_Action' },
	'Self_Action.Repairable': { phase: 'Self_Action' },
	'Can_Attack.Air_Raid': { phase: 'Can_Attack' },
	'Damage.Flak': { phase: 'Damage' },
	'Damage.Fast_Attack': { phase: 'Damage' },
	'Can_Attack.Bombard': { phase: 'Can_Attack' },
	'Attack.Lance': { phase: 'Attack' },
	'Attack.Stun': { phase: 'Attack' },
	'End_Turn.Cloak': { phase: 'End_Turn', run: cloak },
	'Damage.Slow_Attack': { phase: 'Damage' },
	'Damage.Stealth_Strike': { phase: 'Damage' },
	'Can_Attack.Counter_Range': { phase: 'Can_Attack' },
	'Move.Radar': { phase: 'Move', run: radar },
	'Idle.Jamming': { phase: 'Idle' },
	'Self_Action.Miner': { phase: 'Self_Action' },
	'Self_Action.Builder': { phase: 'Self_Action' },
	'Death.Insta_Lose': { phase: 'Death', run: instaLose },
	'Can_Attack.Ground_Assult': { phase: 'Can_Attack' },
	'Self_Action.Irreparable': { phase: 'Self_Action' },
	'End_Turn.Vulture': { phase: 'End_Turn' },
	'Self_Action.Land': { phase: 'Self_Action' },
	'Self_Action.Ship_Out': { phase: 'Self_Action' },
	// Strider: amplified high-ground damage (checked in combat.ts:highGroundBonus).
	'Damage.Highground': { phase: 'Damage' },
	// Breaker: siege gun — its shells ignore the defender's terrain cover entirely,
	// so entrenched foes take full damage (checked in combat.ts:computeDamage). Applies
	// to splash hits too, since every hit routes through the same damage path.
	'Damage.Siege': { phase: 'Damage' },
	// Aegis: protective field — adjacent friendlies take less damage (combat.ts).
	'Damage.Aegis': { phase: 'Damage' },
	// Scorcher: flame splash to tiles around the target, and burns forest cover
	// (both resolved in applyAction.applyAttack).
	'Attack.Splash': { phase: 'Attack' },
	'Attack.Burn': { phase: 'Attack' },
	// Shroud: lays a concealing smoke screen as it moves / each turn.
	'Move.Smoke': { phase: 'Move', run: smoke },
} as const satisfies Record<string, ModifierRecord>
