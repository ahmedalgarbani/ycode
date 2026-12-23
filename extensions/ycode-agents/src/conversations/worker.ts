/**
 * Reads other tools' conversations in a process of its own: their files can be huge, and reading them
 * must not freeze the editor's other extensions. Takes one request on stdin, answers on stdout.
 */
import { listConversations, readConversation } from './library';
import { Roots, Summary } from './types';

export type WorkerRequest = { readonly roots: Roots } & ({ readonly action: 'list' } | { readonly action: 'read'; readonly summary: Summary });

async function main(): Promise<void> {
	let input = '';
	for await (const chunk of process.stdin) {
		input += chunk;
	}
	const request: WorkerRequest = JSON.parse(input);
	const result = request.action === 'list' ? listConversations(request.roots) : readConversation(request.roots, request.summary);
	process.stdout.write(JSON.stringify(result));
}

main().catch(error => {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
});
