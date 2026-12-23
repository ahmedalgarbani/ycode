/** One conversation from any tool, reduced to what can be read and continued elsewhere. */

export type Role = 'user' | 'assistant' | 'tool';

export interface Message {
	readonly role: Role;
	readonly text: string;
	/** ISO 8601. */
	readonly at?: string;
}

export interface Summary {
	/** The tool it comes from, e.g. "Antigravity". */
	readonly source: string;
	readonly id: string;
	readonly title: string;
	readonly workspace?: string;
	readonly updatedAt: string;
	/** What the reader needs to find it again. */
	readonly location: string;
}

export interface Conversation extends Summary {
	readonly messages: readonly Message[];
	/** Documents the agent wrote alongside the conversation, such as plans and walkthroughs. */
	readonly artifacts?: readonly { readonly name: string; readonly text: string }[];
}

export interface ListResult {
	readonly conversations: Summary[];
	/** Things the user should know, such as conversations stored in a form nobody but the tool can read. */
	readonly notes: string[];
}

export interface Reader {
	readonly source: string;
	list(): ListResult;
	read(summary: Summary): Conversation;
}

/** Folders the tools keep their data in. Passed in so that tests can use fixtures. */
export interface Roots {
	readonly home: string;
	/** Where desktop applications keep user data: %APPDATA%, ~/Library/Application Support or ~/.config. */
	readonly appData: string;
	/** YCode's own engine data. */
	readonly ycodeData: string;
}
