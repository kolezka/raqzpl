import { describe, expect, it } from 'vitest';
import { buildDots, dotSpacing, projectDot, type DotView } from '$lib/dotGlobe';
import { AXIAL_TILT, discInCells, renderGlobeCodes } from '$lib/globe';

const SPACE = 32;
const COLS = 320;
const ROWS = 160;

/**
 * Share of visible dots whose land flag matches the cell the text globe draws under
 * them. The text globe is the reference: the dots must show the same land in the
 * same place for any angle and tilt, or the animation would not carry over.
 */
function agreement(dotView: DotView, textView: DotView): number {
	const codes = renderGlobeCodes({ ...textView, cols: COLS, rows: ROWS, title: '', subtitle: '' });
	const disc = discInCells(COLS, ROWS);
	const dots = buildDots(disc.radiusY * 4);
	let matched = 0;
	let compared = 0;
	for (let offset = 0; offset < dots.length; offset += 3) {
		const [x, y, z] = projectDot(dots[offset], dots[offset + 1], dotView);
		// Away from the rim, where one cell covers a wide strip of the map.
		if (z < 0.4) continue;
		const col = Math.round(disc.centerX + x * disc.radiusX);
		const row = Math.round(disc.centerY - y * disc.radiusY);
		const cell = row * COLS + col;
		const land = codes.land[cell] !== SPACE;
		const ocean = codes.ocean[cell] !== SPACE;
		// Graticule cells carry neither, so they say nothing about the map.
		if (!land && !ocean) continue;
		compared++;
		if (land === (dots[offset + 2] === 1)) matched++;
	}
	expect(compared).toBeGreaterThan(1000);
	return matched / compared;
}

describe('dot globe', () => {
	const views: DotView[] = [
		{ angle: 0, pitch: 0, roll: AXIAL_TILT },
		{ angle: 1.3, pitch: 0.2, roll: AXIAL_TILT },
		{ angle: 4.1, pitch: -0.3, roll: AXIAL_TILT },
		{ angle: -2.5, pitch: 0.11, roll: 0 }
	];

	it.each(views)('shows the same land as the text globe at %o', (view) => {
		expect(agreement(view, view)).toBeGreaterThan(0.97);
	});

	it('tells a different rotation apart', () => {
		// Control: half a turn off must fail the bar above, or the check proves nothing.
		const view = views[1];
		expect(agreement({ ...view, angle: view.angle + Math.PI }, view)).toBeLessThan(0.9);
	});

	it('spaces dots evenly over the sphere', () => {
		const radius = 400;
		const dots = buildDots(radius);
		const expected = (4 * Math.PI * radius * radius) / dotSpacing(radius) ** 2;
		expect(dots.length / 3).toBeGreaterThan(expected * 0.9);
		expect(dots.length / 3).toBeLessThan(expected * 1.1);
	});
});
