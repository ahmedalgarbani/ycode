import * as assert from 'node:assert/strict';
import { test } from 'node:test';
import { ChangeLists } from '../src/changelists';
import { layoutGraph } from '../src/graph';
import { Change } from '../src/model';

const commit = (hash: string, ...parents: string[]) => ({ hash, parents });
const change = (path: string): Change => ({ path, kind: 'modified' });

test('graph: a merged branch gets its own column and gives it back', () => {
	const rows = layoutGraph([commit('m', 'a', 'b'), commit('b', 'r'), commit('a', 'r'), commit('r'), commit('other')]);
	assert.deepEqual(rows.map(row => row.column), [0, 1, 0, 0, 0]);
	assert.deepEqual(rows[0].lines.map(([from, to]) => [from, to]), [[0, 0], [0, 1]]);
	assert.deepEqual(rows[1].lines.map(([from, to]) => [from, to]), [[0, 0], [1, 1]]);
	assert.deepEqual(rows[2].lines.map(([from, to]) => [from, to]), [[1, 0], [0, 0]]);
	assert.deepEqual(rows[3].lines, []);
});

test('graph: every line ends where the next row continues it', () => {
	const commits = [commit('1', '3', '2'), commit('2', '5', '4'), commit('3', '6'), commit('4', '6'), commit('5', '6'), commit('6', '7'), commit('7')];
	const rows = layoutGraph(commits);
	rows.slice(1).forEach((row, index) => {
		const incoming = new Set(rows[index].lines.map(([, to]) => to));
		row.lines.forEach(([from]) => assert.ok(from === row.column || incoming.has(from)));
		assert.ok(incoming.has(row.column), `row ${index + 1} is connected`);
	});
});

test('changelists: new changes join the active list and moved ones stay where they are', () => {
	const lists = new ChangeLists();
	lists.group([change('a')]);
	lists.create('Feature');
	lists.activate('Feature');
	const names = (changes: Change[]) => Object.fromEntries(lists.group(changes).map(list => [list.name, list.changes.map(({ path }) => path)]));
	assert.deepEqual(names([change('a'), change('b')]), { Changes: ['a'], Feature: ['b'] });
	lists.move(['a'], 'Feature');
	const restored = new ChangeLists(JSON.parse(JSON.stringify(lists)));
	assert.deepEqual(restored.group([change('a'), change('b')]).map(list => list.changes.length), [0, 2]);
	restored.remove('Feature');
	restored.remove('Changes');
	assert.deepEqual(restored.group([change('a'), change('b')]).map(list => [list.name, list.active, list.changes.length]), [['Changes', true, 2]]);
});
