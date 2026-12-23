/** What the engine sends, limited to what is used. See packages/contracts in the T3 Code repository. */

export type RuntimeMode = 'approval-required' | 'auto-accept-edits' | 'auto' | 'full-access';
export type InteractionMode = 'default' | 'plan';

export interface ModelSelection {
	readonly instanceId: string;
	readonly model: string;
	readonly options?: readonly { readonly id: string; readonly value: string | boolean }[];
}

export interface ModelOption {
	readonly id: string;
	readonly label: string;
	readonly type: string;
	readonly options?: readonly { readonly id: string; readonly label: string; readonly isDefault?: boolean }[];
}

export interface ProviderModel {
	readonly slug: string;
	readonly name: string;
	readonly isDefault?: boolean;
	readonly isLegacy?: boolean;
	readonly capabilities: { readonly optionDescriptors?: readonly ModelOption[] } | null;
}

export interface Provider {
	readonly instanceId: string;
	readonly driver: string;
	readonly displayName?: string;
	readonly enabled: boolean;
	readonly installed: boolean;
	readonly version: string | null;
	readonly status: 'ready' | 'warning' | 'error' | 'disabled';
	readonly message?: string;
	readonly auth: { readonly status: 'authenticated' | 'unauthenticated' | 'unknown'; readonly label?: string; readonly email?: string };
	readonly setup?: { readonly canAuthenticate: boolean; readonly canInstall: boolean; readonly documentationUrl?: string };
	readonly showInteractionModeToggle?: boolean;
	readonly supportedRuntimeModes?: readonly RuntimeMode[];
	readonly models: readonly ProviderModel[];
	readonly slashCommands: readonly { readonly name: string; readonly description?: string }[];
}

export interface Project {
	readonly id: string;
	readonly title: string;
	readonly workspaceRoot: string;
}

export interface ThreadShell {
	readonly id: string;
	readonly projectId: string;
	readonly title: string;
	readonly modelSelection: ModelSelection;
	readonly runtimeMode: RuntimeMode;
	readonly interactionMode: InteractionMode;
	readonly branch: string | null;
	readonly worktreePath: string | null;
	readonly status: string;
	readonly lastError?: string | null;
	readonly lineage: { readonly parentThreadId: string | null };
	readonly pendingRuntimeRequest: unknown;
	readonly settledOverride: 'settled' | 'active' | null;
	readonly archivedAt: string | null;
	readonly updatedAt: string;
}

/** A snapshot with `resolvedRepositoryIdentityRoots` only adds details to some projects; it is not the whole list. */
export type ShellEvent =
	| { readonly kind: 'snapshot'; readonly snapshot: { readonly projects: readonly Project[]; readonly threads: readonly ThreadShell[] }; readonly resolvedRepositoryIdentityRoots?: readonly string[] }
	| { readonly kind: 'project.updated'; readonly project: Project }
	| { readonly kind: 'project.removed'; readonly projectId: string }
	| { readonly kind: 'thread.updated'; readonly location: 'active' | 'archive'; readonly thread: ThreadShell }
	| { readonly kind: 'thread.removed'; readonly location: 'active' | 'archive'; readonly threadId: string };

export type ConfigEvent =
	| { readonly type: 'snapshot'; readonly config: { readonly providers: readonly Provider[] } }
	| { readonly type: 'providerStatuses'; readonly payload: { readonly providers: readonly Provider[] } };

export interface FileSummary {
	readonly path: string;
	readonly kind: string;
	readonly additions: number;
	readonly deletions: number;
}

export interface Question {
	readonly id: string;
	readonly header: string;
	readonly question: string;
	readonly options: readonly { readonly label: string; readonly description: string; readonly value?: string }[];
	readonly multiSelect?: boolean;
	readonly allowCustomAnswer?: boolean;
}

/** One entry of a conversation. Which of the optional fields are there depends on `type`. */
export interface TurnItem {
	readonly id: string;
	readonly type: string;
	readonly runId: string | null;
	readonly ordinal: number;
	readonly status: string;
	readonly title: string | null;
	readonly parentItemId?: string | null;
	readonly text?: string;
	readonly markdown?: string;
	readonly streaming?: boolean;
	readonly inputIntent?: string;
	readonly attachments?: readonly { readonly name: string }[];
	readonly steps?: readonly { readonly text: string; readonly status: string }[];
	readonly planId?: string;
	readonly requestId?: string;
	readonly requestKind?: string;
	readonly prompt?: string;
	readonly reason?: string;
	readonly options?: readonly { readonly decision: string; readonly label: string; readonly warning?: string }[];
	readonly questions?: readonly Question[];
	readonly fileName?: string;
	readonly additions?: number;
	readonly deletions?: number;
	readonly diffStr?: string;
	readonly input?: unknown;
	readonly output?: unknown;
	readonly outputOmitted?: boolean;
	readonly exitCode?: number;
	readonly description?: string;
	readonly pattern?: string;
	readonly patterns?: readonly string[];
	readonly toolName?: string | null;
	readonly checkpointId?: string;
	readonly scopeId?: string;
	readonly files?: readonly FileSummary[];
	readonly message?: string;
	readonly failure?: { readonly message: string; readonly retryable: boolean | null };
	readonly childThreadId?: string | null;
	readonly progress?: string;
	readonly result?: string | null;
}

export interface Run {
	readonly id: string;
	readonly ordinal: number;
	readonly status: string;
	readonly startedAt: string | null;
	readonly completedAt: string | null;
}

export interface RuntimeRequest {
	readonly id: string;
	readonly status: 'pending' | 'resolved' | 'expired' | 'cancelled';
}

export interface Checkpoint {
	readonly id: string;
	readonly scopeId: string;
	readonly parentCheckpointId: string | null;
	readonly ref: string;
	readonly status: string;
	readonly capturedAt: string;
}

export interface ThreadProjection {
	readonly runs: readonly Run[];
	readonly runtimeRequests: readonly RuntimeRequest[];
	readonly checkpoints: readonly Checkpoint[];
	readonly visibleTurnItems: readonly { readonly visibility: string; readonly item: TurnItem }[];
}

export type ThreadEvent =
	| { readonly kind: 'snapshot'; readonly projection: ThreadProjection }
	| { readonly kind: 'event'; readonly event: { readonly type: string; readonly payload: unknown } }
	| { readonly kind: 'synchronized' };

export type Decision = 'accept' | 'acceptForSession' | 'acceptAlways' | 'decline' | 'cancel';

export interface AuthInteraction {
	readonly type: 'browser' | 'deviceCode' | 'terminal' | 'credentials';
	readonly id: string;
	readonly url?: string;
	readonly userCode?: string;
	readonly requiresConsent?: boolean;
	readonly acceptsCallback?: boolean;
	readonly callbackKind?: 'url' | 'code';
	readonly output?: string;
	readonly outputOffset?: number;
	readonly fields?: readonly { readonly name: string; readonly label: string; readonly secret: boolean }[];
}

export interface AuthState {
	readonly phase: 'idle' | 'starting' | 'waiting' | 'verifying' | 'succeeded' | 'failed' | 'cancelled';
	readonly flowId: string | null;
	readonly authorizationUrl: string | null;
	readonly message: string | null;
	readonly methods?: readonly { readonly id: string; readonly name: string; readonly description: string | null }[];
	readonly interaction?: AuthInteraction | null;
}

export interface InstallState {
	readonly phase: 'idle' | 'downloading' | 'extracting' | 'verifying' | 'succeeded' | 'failed' | 'cancelled';
	readonly operationId: string | null;
	readonly downloadedBytes: number;
	readonly totalBytes: number | null;
	readonly message: string | null;
}
