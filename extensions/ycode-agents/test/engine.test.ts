import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { toAgentCards, toComposer, toViewItem } from '../src/chat/viewModel';
import { Engine } from '../src/engine/engine';
import { Conversation } from '../src/engine/conversation';
import { readiness, usableSelection, withChoice } from '../src/engine/providers';
import { failureMessage, RpcClient, Socket } from '../src/engine/rpc';
import { Provider, ThreadEvent, TurnItem } from '../src/engine/wire';

class FakeSocket implements Socket {
	readonly sent: any[] = [];
	onmessage: Socket['onmessage'] = null;
	onclose: Socket['onclose'] = null;
	closed = false;
	send(text: string): void { this.sent.push(JSON.parse(text)); }
	close(): void { this.closed = true; }
	receive(...frames: object[]): void { this.onmessage?.({ data: JSON.stringify(frames.length === 1 ? frames[0] : frames) }); }
}

const connect = (onClosed = () => { }) => {
	const socket = new FakeSocket();
	return { socket, rpc: new RpcClient(socket, onClosed) };
};

test('replies reach the request they belong to, in any order', async () => {
	const { socket, rpc } = connect();
	const [a, b] = [rpc.request('a'), rpc.request('b', { x: 1 })];
	assert.deepEqual(socket.sent[1], { _tag: 'Request', id: '2', tag: 'b', payload: { x: 1 }, headers: [] });
	socket.receive({ _tag: 'Exit', requestId: '2', exit: { _tag: 'Success', value: 'B' } }, { _tag: 'Exit', requestId: '1', exit: { _tag: 'Success', value: 'A' } });
	assert.deepEqual(await Promise.all([a, b]), ['A', 'B']);
	rpc.close();
});

test('streams are acknowledged, and stop when cancelled', async () => {
	const { socket, rpc } = connect();
	const values: number[] = [];
	const subscription = rpc.subscribe<number>('s', {}, value => values.push(value));
	socket.receive({ _tag: 'Chunk', requestId: '1', values: [1, 2] });
	assert.deepEqual(socket.sent.at(-1), { _tag: 'Ack', requestId: '1' });
	subscription.cancel();
	await subscription.done;
	assert.deepEqual(socket.sent.at(-1), { _tag: 'Interrupt', requestId: '1' });
	socket.receive({ _tag: 'Chunk', requestId: '1', values: [3] });
	assert.deepEqual(values, [1, 2]);
	rpc.close();
});

test('losing the connection fails everything that waits, once', async () => {
	let closed = 0;
	const { socket, rpc } = connect(() => closed++);
	const waiting = rpc.request('a');
	socket.onclose?.(undefined as never);
	rpc.close();
	await assert.rejects(waiting, /connection/);
	await assert.rejects(rpc.request('b'), /connection/);
	assert.equal(closed, 1);
});

test('failures show the text meant for people', async () => {
	const { socket, rpc } = connect();
	const failing = rpc.request('a');
	socket.receive({ _tag: 'Exit', requestId: '1', exit: { _tag: 'Failure', cause: [{ _tag: 'Fail', error: { _tag: 'X', message: 'No such folder' } }] } });
	await assert.rejects(failing, /No such folder/);
	assert.match(failureMessage({}), /reported an error/);
	rpc.close();
});

const item = (id: string, ordinal: number, more: Partial<TurnItem> = {}): TurnItem => ({ id, ordinal, type: 'assistant_message', runId: 'r1', status: 'completed', title: null, ...more });
const run = (id: string, status: string) => ({ id, ordinal: 1, status, startedAt: null, completedAt: null });
const checkpoint = (id: string, parentCheckpointId: string | null) => ({ id, scopeId: 's', parentCheckpointId, ref: `refs/${id}`, status: 'ready', capturedAt: '' });
const event = (type: string, payload: unknown): ThreadEvent => ({ kind: 'event', event: { type, payload } });

function conversation(...items: TurnItem[]): Conversation {
	const result = new Conversation();
	result.apply({ kind: 'snapshot', projection: { runs: [run('r1', 'running')], runtimeRequests: [], checkpoints: [checkpoint('c0', null)], visibleTurnItems: items.map(item => ({ visibility: 'local', item })) } });
	return result;
}

test('a conversation follows updates in order and drops what was rolled back', () => {
	const chat = conversation(item('b', 2), item('a', 1));
	assert.equal(chat.activeRun?.id, 'r1');
	assert.deepEqual(chat.apply(event('turn-item.updated', item('b', 2, { text: 'new' }))), ['b']);
	chat.apply(event('run.created', run('r2', 'running')));
	chat.apply(event('turn-item.updated', item('c', 3, { runId: 'r2' })));
	assert.deepEqual(chat.list.map(({ id }) => id), ['a', 'b', 'c']);
	assert.equal(chat.apply(event('run.updated', run('r2', 'rolled_back'))), 'all');
	assert.deepEqual(chat.list.map(({ id }) => id), ['a', 'b']);
	chat.apply(event('run.updated', run('r1', 'completed')));
	assert.equal(chat.activeRun, undefined);
});

test('entries taken over from another conversation stay in front', () => {
	const chat = new Conversation();
	chat.apply({ kind: 'snapshot', projection: { runs: [], runtimeRequests: [], checkpoints: [], visibleTurnItems: [{ visibility: 'inherited', item: item('old', 900, { runId: 'other' }) }, { visibility: 'local', item: item('new', 1) }] } });
	assert.deepEqual(chat.list.map(({ id }) => id), ['old', 'new']);
});

test('an approval waits until it is answered', () => {
	const chat = conversation(item('ask', 1, { type: 'approval_request', requestId: 'q' }));
	assert.deepEqual(chat.apply(event('runtime-request.updated', { id: 'q', status: 'pending' })), ['ask']);
	assert.equal(toViewItem(chat, chat.item('ask')!, 0).pending, true);
	chat.apply(event('runtime-request.updated', { id: 'q', status: 'resolved' }));
	assert.equal(toViewItem(chat, chat.item('ask')!, 0).pending, false);
});

test('changes can be compared once both states are known; outputs are not sent along', () => {
	const chat = conversation(item('files', 1, { type: 'checkpoint', checkpointId: 'c1', output: 'long' }));
	assert.equal(toViewItem(chat, chat.item('files')!, 0).restorable, false);
	assert.deepEqual(chat.apply(event('checkpoint.captured', checkpoint('c1', 'c0'))), ['files']);
	const view = toViewItem(chat, chat.item('files')!, 0);
	assert.equal(view.restorable, true);
	assert.equal('output' in view, false);
	assert.equal(chat.checkpointPair('c1')?.before.ref, 'refs/c0');
});

const provider = (instanceId: string, more: Partial<Provider> = {}): Provider => ({
	instanceId, driver: instanceId, enabled: true, installed: true, version: '1', status: 'ready', auth: { status: 'authenticated' }, setup: { canAuthenticate: true, canInstall: true },
	models: [{ slug: 'small', name: 'Small', capabilities: null }, { slug: 'big', name: 'Big', isDefault: true, capabilities: { optionDescriptors: [{ id: 'effort', label: 'Effort', type: 'select', options: [{ id: 'low', label: 'Low' }, { id: 'high', label: 'High', isDefault: true }] }] } }],
	slashCommands: [], ...more,
});
const signedOut = provider('out', { auth: { status: 'unauthenticated' } });
const missing = provider('missing', { installed: false, version: null, status: 'error', models: [] });

test('says what each agent needs, usable ones first', () => {
	assert.deepEqual([provider('a'), signedOut, missing, { ...missing, status: 'warning' as const }, { ...missing, setup: undefined }].map(readiness), ['ready', 'signIn', 'install', 'checking', 'problem']);
	assert.deepEqual(toAgentCards([missing, signedOut, provider('a'), provider('off', { enabled: false })], new Map([['missing', 'Downloading…']])).map(({ id, progress }) => [id, progress]), [['a', undefined], ['out', undefined], ['missing', 'Downloading…']]);
});

test('keeps the last model while it works, else takes the default of an agent that is ready', () => {
	const last = { instanceId: 'a', model: 'small' };
	assert.equal(usableSelection([provider('a')], last), last);
	assert.deepEqual(usableSelection([provider('a')], { instanceId: 'a', model: 'gone' }), { instanceId: 'a', model: 'big' });
	assert.deepEqual(usableSelection([signedOut, provider('b')], { instanceId: 'out', model: 'big' }), { instanceId: 'b', model: 'big' });
	assert.equal(usableSelection([signedOut, missing], undefined), undefined);
});

test('the message box shows the chosen options', () => {
	const selection = { instanceId: 'a', model: 'big' };
	const labels = (chosen: typeof selection) => toComposer([provider('a')], chosen, 'auto-accept-edits', 'default').choices.map(({ label }) => label);
	assert.deepEqual(labels(selection), ['High']);
	assert.deepEqual(labels(withChoice(withChoice(selection, 'effort', 'high'), 'effort', 'low')), ['Low']);
	assert.equal(toComposer([provider('a')], selection, 'auto-accept-edits', 'plan').access, 'Edit files');
});

test('messages carry everything the engine insists on', async () => {
	const { socket, rpc } = connect();
	const opening = Engine.open(rpc, () => { });
	socket.receive({ _tag: 'Chunk', requestId: '1', values: [{ kind: 'snapshot', snapshot: { projects: [], threads: [] } }] });
	socket.receive({ _tag: 'Chunk', requestId: '2', values: [{ type: 'snapshot', config: { providers: [provider('a')] } }] });
	const engine = await opening;
	const sending = engine.send('t', 'hi', { planId: 'p' });
	await new Promise(resolve => setImmediate(resolve));
	const { id, tag, payload } = socket.sent.at(-1);
	assert.equal(tag, 'orchestration.dispatchCommand');
	assert.deepEqual({ ...payload, commandId: '', messageId: '' }, {
		type: 'message.dispatch', commandId: '', messageId: '', threadId: 't', text: 'hi', attachments: [], createdBy: 'user', creationSource: 'web',
		sourcePlanRef: { threadId: 't', planId: 'p' }, deliveryIntent: 'auto', dispatchMode: { type: 'start_immediately' },
	});
	socket.receive({ _tag: 'Exit', requestId: id, exit: { _tag: 'Success', value: {} } });
	await sending;
	engine.close();
});

test('later details about projects do not empty the lists', async () => {
	const { socket, rpc } = connect();
	const opening = Engine.open(rpc, () => { });
	const project = { id: 'p', title: 'P', workspaceRoot: '/p' };
	socket.receive({ _tag: 'Chunk', requestId: '1', values: [{ kind: 'snapshot', snapshot: { projects: [project], threads: [{ id: 't', projectId: 'p' }] } }] });
	socket.receive({ _tag: 'Chunk', requestId: '2', values: [{ type: 'snapshot', config: { providers: [] } }] });
	const engine = await opening;
	socket.receive({ _tag: 'Chunk', requestId: '1', values: [{ kind: 'snapshot', snapshot: { projects: [], threads: [] }, resolvedRepositoryIdentityRoots: ['/p'] }] });
	assert.deepEqual([[...engine.projects.keys()], [...engine.threads.keys()]], [['p'], ['t']]);
	engine.close();
});
