/** Assigns every commit of a log a column, and connects it to its parents. */

export interface GraphRow {
	readonly column: number;
	readonly color: number;
	/** Lines from this row to the next one: [from column, to column, color]. */
	readonly lines: readonly (readonly [number, number, number])[];
}

interface Lane {
	/** The commit this line is on its way to. */
	readonly hash: string;
	readonly color: number;
}

/** Commits must come before their parents. */
export function layoutGraph(commits: readonly { readonly hash: string; readonly parents: readonly string[] }[]): GraphRow[] {
	const lanes: (Lane | undefined)[] = [];
	let nextColor = 0;
	const free = () => {
		const index = lanes.indexOf(undefined);
		return index < 0 ? lanes.length : index;
	};
	return commits.map(({ hash, parents }) => {
		let column = lanes.findIndex(lane => lane?.hash === hash);
		if (column < 0) {
			column = free();
		}
		const color = lanes[column]?.color ?? nextColor++;
		lanes[column] = undefined;
		const lines: [number, number, number][] = lanes.flatMap((lane, index): [number, number, number][] => lane ? [[index, index, lane.color]] : []);
		parents.forEach((parent, index) => {
			let target = lanes.findIndex(lane => lane?.hash === parent);
			if (target < 0) {
				target = index === 0 ? column : free();
				lanes[target] = { hash: parent, color: index === 0 ? color : nextColor++ };
			} else if (index === 0 && target > column) {
				// The main line stays on the left; the other one bends to it.
				const other = lines.find(([from]) => from === target)!;
				other[1] = column;
				lanes[target] = undefined;
				lanes[column] = { hash: parent, color };
				target = column;
			}
			lines.push([column, target, index === 0 ? color : lanes[target]!.color]);
		});
		while (lanes.length > 0 && lanes.at(-1) === undefined) {
			lanes.pop();
		}
		return { column, color, lines };
	});
}
