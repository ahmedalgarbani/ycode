/** Text sent to agents. Files are referenced by path so the agent reads the current version itself. */

export interface CodeContext {
	readonly file: string;
	readonly startLine: number;
	readonly endLine: number;
	readonly languageId: string;
	readonly text: string;
	/** The editor holds changes that are not on disk, where the agent would look. */
	readonly unsaved: boolean;
}

export interface Problem {
	readonly line: number;
	readonly message: string;
	readonly severity: string;
	readonly source?: string;
}

const MAX_SNIPPET = 12_000;

export function location(context: Pick<CodeContext, 'file' | 'startLine' | 'endLine'>): string {
	return context.startLine === context.endLine ? `${context.file}:${context.startLine}` : `${context.file}:${context.startLine}-${context.endLine}`;
}

function snippet(context: CodeContext): string {
	const text = context.text.length > MAX_SNIPPET ? `${context.text.slice(0, MAX_SNIPPET)}\n… (cut)` : context.text;
	const longestRun = Math.max(2, ...(text.match(/`+/g) ?? []).map(run => run.length));
	const fence = '`'.repeat(longestRun + 1);
	return `${fence}${context.languageId}\n${text}\n${fence}`;
}

export function codePrompt(instruction: string, context: CodeContext): string {
	const parts = [instruction.trim(), `Context: \`${location(context)}\``];
	if (context.unsaved) {
		parts.push('This file has unsaved changes in the editor; the text below is newer than the file on disk.');
	}
	parts.push(snippet(context));
	return parts.join('\n\n');
}

export function fixPrompt(context: CodeContext, problems: readonly Problem[]): string {
	const list = problems.map(problem => `- line ${problem.line}: ${problem.severity}${problem.source ? ` (${problem.source})` : ''}: ${problem.message}`);
	return codePrompt(`Fix ${problems.length === 1 ? 'this problem' : 'these problems'}. Correct the cause rather than silencing the message.\n\n${list.join('\n')}`, context);
}

export const REVIEW_PROMPT = 'Review the uncommitted changes in this repository, including untracked files. Report bugs, security problems and missing tests, most serious first, with file and line. Do not change any files.';
