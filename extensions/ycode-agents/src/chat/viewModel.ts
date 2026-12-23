import { Conversation } from '../engine/conversation';
import { choiceLabel, choices, findModel, providerName, Readiness, readiness, ACCESS } from '../engine/providers';
import { InteractionMode, ModelSelection, Provider, RuntimeMode, TurnItem } from '../engine/wire';
import { ThreadPhase } from '../threads';

/** What the chat page draws. The page itself knows nothing about the engine. */

export interface ViewItem extends TurnItem {
	/** Position in the conversation. */
	readonly order: number;
	/** A question or an approval that waits for the user. */
	readonly pending?: boolean;
	/** The files of a run can be compared and restored. */
	readonly restorable?: boolean;
}

export interface AgentCard {
	readonly id: string;
	readonly name: string;
	readonly state: Readiness;
	readonly progress?: string;
	readonly detail?: string;
	readonly canSignOut: boolean;
	readonly url?: string;
}

export interface ThreadRow {
	readonly id: string;
	readonly title: string;
	readonly phase: ThreadPhase;
	readonly updatedAt: string;
}

export interface Composer {
	readonly model?: string;
	readonly choices: readonly { readonly id: string; readonly label: string }[];
	readonly access: string;
	readonly mode: InteractionMode;
	readonly canPlan: boolean;
	readonly commands: readonly { readonly name: string; readonly description?: string }[];
}

export interface ViewState {
	readonly screen: 'chat' | 'agents';
	/** No folder is open, so there is nowhere to work. */
	readonly folder?: string;
	readonly isRepository: boolean;
	readonly thread?: { readonly id: string; readonly title: string; readonly running: boolean; readonly place?: string; readonly parent?: string };
	readonly groups: readonly { readonly name: string; readonly threads: readonly ThreadRow[] }[];
	readonly agents: readonly AgentCard[];
	readonly composer: Composer;
}

const MAX_TEXT = 200_000;

/** Leaves out what is not drawn and what only makes the page slow. */
export function toViewItem(conversation: Conversation, item: TurnItem, order: number): ViewItem {
	const { output: _output, ...rest } = item;
	return {
		...rest,
		text: item.text?.slice(0, MAX_TEXT),
		diffStr: item.diffStr?.slice(0, MAX_TEXT),
		input: typeof item.input === 'string' ? item.input.slice(0, MAX_TEXT) : JSON.stringify(item.input, undefined, 2)?.slice(0, MAX_TEXT),
		order,
		pending: conversation.isPending(item.requestId),
		restorable: item.type === 'checkpoint' && conversation.checkpointPair(item.checkpointId) !== undefined,
	};
}

export function toComposer(providers: readonly Provider[], selection: ModelSelection | undefined, runtimeMode: RuntimeMode, mode: InteractionMode): Composer {
	const found = findModel(providers, selection);
	return {
		model: found?.model.name ?? selection?.model,
		choices: found && selection ? choices(found.model).map(option => ({ id: option.id, label: choiceLabel(option, selection) })) : [],
		access: ACCESS.find(access => access.mode === runtimeMode)?.label ?? runtimeMode,
		mode,
		canPlan: found?.provider.showInteractionModeToggle ?? false,
		commands: found?.provider.slashCommands.map(({ name, description }) => ({ name, description })) ?? [],
	};
}

const ORDER: Record<Readiness, number> = { ready: 0, signIn: 1, checking: 2, install: 3, problem: 4 };

export function toAgentCards(providers: readonly Provider[], progress: ReadonlyMap<string, string>): AgentCard[] {
	return providers.filter(({ enabled }) => enabled).map((provider): AgentCard => {
		const state = readiness(provider);
		const account = provider.auth.email ?? provider.auth.label;
		return {
			id: provider.instanceId,
			name: providerName(provider),
			state,
			progress: progress.get(provider.instanceId),
			detail: state === 'ready' ? [account, provider.version && `version ${provider.version}`].filter(Boolean).join(' · ') : state === 'problem' ? provider.message : undefined,
			canSignOut: state === 'ready' && provider.auth.status === 'authenticated' && !!provider.setup?.canAuthenticate,
			url: provider.setup?.documentationUrl,
		};
	}).sort((a, b) => ORDER[a.state] - ORDER[b.state] || a.name.localeCompare(b.name));
}
