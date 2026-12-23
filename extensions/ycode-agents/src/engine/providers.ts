import { ModelOption, ModelSelection, Provider, ProviderModel, RuntimeMode } from './wire';

export type Readiness = 'ready' | 'checking' | 'signIn' | 'install' | 'problem';

/** What has to happen before an agent can be used. */
export function readiness(provider: Provider): Readiness {
	if (provider.installed) {
		return provider.auth.status === 'unauthenticated' ? 'signIn' : provider.status === 'error' || provider.models.length === 0 ? 'problem' : 'ready';
	}
	return provider.status === 'warning' && !provider.version ? 'checking' : provider.setup?.canInstall ? 'install' : 'problem';
}

export const providerName = (provider: Provider) => provider.displayName ?? provider.instanceId;

export function findModel(providers: readonly Provider[], selection: ModelSelection | undefined): { provider: Provider; model: ProviderModel } | undefined {
	const provider = providers.find(({ instanceId }) => instanceId === selection?.instanceId);
	const model = provider?.models.find(({ slug }) => slug === selection?.model);
	return provider && model ? { provider, model } : undefined;
}

/** The last choice if it still works, else the default model of the first agent that is ready. */
export function usableSelection(providers: readonly Provider[], last: ModelSelection | undefined): ModelSelection | undefined {
	const ready = providers.filter(provider => provider.enabled && readiness(provider) === 'ready');
	if (last && findModel(ready, last)) {
		return last;
	}
	const provider = ready.find(({ instanceId }) => instanceId === last?.instanceId) ?? ready[0];
	const model = provider?.models.find(({ isDefault }) => isDefault) ?? provider?.models[0];
	return provider && model ? { instanceId: provider.instanceId, model: model.slug } : undefined;
}

/** Options with a list of values, such as how long the model thinks. */
export const choices = (model: ProviderModel | undefined): readonly ModelOption[] => model?.capabilities?.optionDescriptors?.filter(option => option.type === 'select' && option.options?.length) ?? [];

export function choiceLabel(option: ModelOption, selection: ModelSelection): string {
	const chosen = selection.options?.find(({ id }) => id === option.id)?.value;
	return (option.options?.find(({ id }) => id === chosen) ?? option.options?.find(({ isDefault }) => isDefault))?.label ?? option.label;
}

export function withChoice(selection: ModelSelection, id: string, value: string): ModelSelection {
	return { ...selection, options: [...(selection.options ?? []).filter(option => option.id !== id), { id, value }] };
}

export const ACCESS: readonly { readonly mode: RuntimeMode; readonly label: string; readonly detail: string }[] = [
	{ mode: 'approval-required', label: 'Ask first', detail: 'Asks before it changes files or runs commands.' },
	{ mode: 'auto-accept-edits', label: 'Edit files', detail: 'Changes files freely and asks before commands that could do harm.' },
	{ mode: 'auto', label: 'Auto', detail: 'Lets the agent decide which actions are risky enough to ask about.' },
	{ mode: 'full-access', label: 'Full access', detail: 'Never asks. Commands run with your permissions.' },
];
