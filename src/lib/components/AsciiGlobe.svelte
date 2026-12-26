<script lang="ts">
	import { onMount } from 'svelte';
	import {
		AXIAL_TILT,
		DEFAULT_COLS,
		DEFAULT_ROWS,
		discInCells,
		fitGrid,
		LABEL_SCALE,
		renderBackdrop,
		renderGlobe,
		renderGlobeCodes,
		type GlobeMetrics,
		type GlobeOptions
	} from '$lib/globe';
	import { FramePacer } from '$lib/framePacer';
	import { createGlyphPainter, type GlyphLayer, type GlyphPainter } from '$lib/glyphGrid';
	import { createDotPainter, type DotPainter, type DotStyle } from '$lib/dotGlobe';

	interface Props {
		/** Titles shown in the middle of the globe, one after the other. */
		titles?: string[];
		/** Line below the title. */
		subtitle?: string;
		/** Time for one full turn, in milliseconds. */
		turnMs?: number;
		/** Time each title stays on screen, in milliseconds. */
		swapMs?: number;
		/** Time the title needs to settle out of the scrambled characters. */
		morphMs?: number;
		/** Soft glow round land, satellites and title. Off on a page that sets text over the globe. */
		glow?: boolean;
		/** Title and subtitle in the middle of the disc. Off when the page has its own heading. */
		showLabel?: boolean;
		/** Grid the globe is drawn on, filled in once the browser has measured it. */
		metrics?: GlobeMetrics | null;
	}

	let {
		titles = ['raqz.pl', 'raqz.dev', 'raqz.link', 'raqz.app', 'raqz.contact'],
		subtitle = 'Mariusz Rakus',
		turnMs = 28000,
		swapMs = 3600,
		morphMs = 900,
		glow = true,
		showLabel = true,
		metrics = $bindable(null)
	}: Props = $props();

	/** How far the pointer tips the globe, in radians. */
	const MAX_PITCH = 0.3;
	const MAX_YAW = 0.32;

	/**
	 * The tilt is rounded to this step. The renderer caches everything that depends on
	 * the tilt, so a value that settles on an exact step keeps the cache alive once the
	 * pointer stops. The step is about a tenth of a cell on the disc, so it does not show.
	 */
	const PITCH_STEP = 1 / 512;

	/** Characters in the probe line. Only used to measure one character cell. */
	const PROBE_LENGTH = 20;

	/**
	 * Colour and glow of each layer on the canvas. Same values as the `<pre>` rules in
	 * the style block below, so the canvas and the server frame look alike.
	 */
	const OCEAN_COLOR: GlyphLayer['color'] = [1, 1, 1, 0.48];
	const GRATICULE_COLOR: GlyphLayer['color'] = [1, 1, 1, 0.3];
	const LAND_COLOR: GlyphLayer['color'] = [1, 1, 1, 0.95];
	const LAND_GLOW = [{ blurEm: 0.4, alpha: 0.2 }];
	const SATELLITE_COLOR: GlyphLayer['color'] = [1, 1, 1, 0.9];
	const SATELLITE_GLOW = [{ blurEm: 0.6, alpha: 0.45 }];
	const LABEL_COLOR: GlyphLayer['color'] = [1, 1, 1, 1];
	const LABEL_GLOW = [
		{ blurEm: 0.5, alpha: 0.55 },
		{ blurEm: 1.5, alpha: 0.25 }
	];

	/**
	 * Dot globe colours. Light mode runs the globe through `invert(1)` (`--night-filter`),
	 * so its colour is given inverted: it comes out as dark olive on paper.
	 */
	const DOT_DARK: DotStyle = { color: [0.71, 0.95, 0.35], landAlpha: 1, oceanAlpha: 0.14 };
	const DOT_LIGHT: DotStyle = { color: [0.7, 0.55, 0.92], landAlpha: 1, oceanAlpha: 0.16 };

	/** Grid size. The server uses the default, the browser fits it to the window. */
	let cols = $state(DEFAULT_COLS);
	let rows = $state(DEFAULT_ROWS);
	let probe: HTMLPreElement | undefined = $state();
	let canvas: HTMLCanvasElement | undefined = $state();
	let dotCanvas: HTMLCanvasElement | undefined = $state();

	/**
	 * True while the dot canvas draws the globe surface. The text ocean, land and
	 * graticule then step aside; satellites and the title stay text.
	 */
	let dotted = $state(false);

	/**
	 * True while the canvas draws the turning globe. The `<pre>` layers carry the
	 * server frame, the still frame under reduced motion, and the animation on a
	 * browser without WebGL2.
	 */
	let live = $state(false);

	/** Stars and the glow round the disc only change when the grid does. */
	const backdrop = $derived(renderBackdrop(cols, rows));

	let angle = $state(0);
	let pitch = $state(0);
	let titleIndex = $state(0);
	let titleProgress = $state(1);
	let seed = $state(0);
	/** Milliseconds since the first frame. Drives the satellites. */
	let clock = $state(0);

	const options = $derived<GlobeOptions>({
		angle,
		pitch,
		roll: AXIAL_TILT,
		title: showLabel ? titles[titleIndex] : '',
		subtitle: showLabel ? subtitle : '',
		titleProgress,
		seed,
		time: clock,
		cols,
		rows
	});

	/** Text frame for the `<pre>` layers. Not built while the canvas is live. */
	const frame = $derived(renderGlobe(options));

	onMount(() => {
		const motion = window.matchMedia('(prefers-reduced-motion: reduce)');
		let request = 0;
		let titleTimer = 0;
		let fitRequest = 0;
		let startedAt = 0;
		let targetPitch = 0;
		let targetYaw = 0;
		let easedPitch = 0;
		let easedYaw = 0;
		let pacer = new FramePacer();
		let painter: GlyphPainter | null = null;
		let dots: DotPainter | null = null;
		const lightScheme = window.matchMedia('(prefers-color-scheme: light)');
		const dotStyle = () => (lightScheme.matches ? DOT_LIGHT : DOT_DARK);

		const dropPainter = () => {
			live = false;
			painter?.dispose();
			painter = null;
		};

		const dropDots = () => {
			dotted = false;
			dots?.dispose();
			dots = null;
		};

		const paintDots = () => {
			dots?.draw({ angle, pitch, roll: AXIAL_TILT }, dotStyle());
		};

		// The grid covers the whole window: stars reach both edges on a wide screen, and
		// the globe, which keeps nine tenths of the grid height, fills a tall phone.
		// Rounded up to whole label cells, so the label grid is exactly as large.
		const fit = () => {
			if (!probe) return;
			const cell = probe.getBoundingClientRect();
			const cellWidth = cell.width / PROBE_LENGTH;
			if (cellWidth < 1 || cell.height < 1) return;
			const grid = fitGrid(window.innerWidth, window.innerHeight, cellWidth, cell.height);
			cols = grid.cols;
			rows = grid.rows;
			metrics = {
				cols,
				rows,
				cellWidth,
				cellHeight: cell.height,
				fontPx: parseFloat(getComputedStyle(probe).fontSize)
			};
			if (dots) {
				const disc = discInCells(cols, rows);
				dots.resize(
					cols * cellWidth,
					rows * cell.height,
					{
						centerX: (disc.centerX + 0.5) * cellWidth,
						centerY: (disc.centerY + 0.5) * cell.height,
						radiusX: disc.radiusX * cellWidth,
						radiusY: disc.radiusY * cell.height
					},
					window.devicePixelRatio
				);
				// A resized canvas is blank until it is painted again.
				if (dotted) paintDots();
			}
			if (!painter) return;
			// The font size follows the window too: `--cell-size` is set in vmin.
			painter.resize(cols, rows, {
				width: cellWidth,
				height: cell.height,
				fontPx: parseFloat(getComputedStyle(probe).fontSize),
				dpr: window.devicePixelRatio
			});
			// A resized canvas is blank until it is painted again.
			if (live) paintCanvas();
		};

		// A new grid size rebuilds every cached buffer and the backdrop, so a drag of the
		// window edge must not do it once per resize event.
		const queueFit = () => {
			if (fitRequest) return;
			fitRequest = requestAnimationFrame(() => {
				fitRequest = 0;
				fit();
			});
		};

		// A window moved to a display with another pixel density changes the device
		// cell size without a resize event. The query matches the current density and
		// fires once when it changes, so it is armed again each time.
		let densityQuery: MediaQueryList | null = null;
		const onDensityChange = () => {
			watchDensity();
			queueFit();
		};
		const watchDensity = () => {
			densityQuery?.removeEventListener('change', onDensityChange);
			densityQuery = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
			densityQuery.addEventListener('change', onDensityChange);
		};

		const onPointerMove = (event: PointerEvent) => {
			if (motion.matches) return;
			targetYaw = ((event.clientX / window.innerWidth) * 2 - 1) * MAX_YAW;
			// Negated, so moving the pointer up brings the north pole forward.
			targetPitch = -((event.clientY / window.innerHeight) * 2 - 1) * MAX_PITCH;
		};

		const paintCanvas = () => {
			if (!painter) return;
			const codes = renderGlobeCodes(options);
			const { cols, rows, labelCols, labelRows } = codes;
			const surface: GlyphLayer[] = dotted
				? []
				: [
						{ codes: codes.ocean, cols, rows, scale: 1, color: OCEAN_COLOR },
						{ codes: codes.graticule, cols, rows, scale: 1, color: GRATICULE_COLOR },
						{ codes: codes.land, cols, rows, scale: 1, color: LAND_COLOR, glows: glow ? LAND_GLOW : [] }
					];
			painter.draw([
				...surface,
				{
					codes: codes.satellites,
					cols,
					rows,
					scale: 1,
					color: dotted ? [...dotStyle().color, SATELLITE_COLOR[3]] : SATELLITE_COLOR,
					glows: glow ? SATELLITE_GLOW : []
				},
				{
					codes: codes.label,
					cols: labelCols,
					rows: labelRows,
					scale: LABEL_SCALE,
					color: LABEL_COLOR,
					glows: glow ? LABEL_GLOW : []
				}
			]);
		};

		// Only runs when motion is allowed. It paints the turning globe, the moving
		// satellites and the morphing title, as often as the pacer allows.
		const tick = (now: number) => {
			request = requestAnimationFrame(tick);
			if (startedAt === 0) startedAt = now;
			if (!pacer.tick(now)) return;

			const elapsed = now - startedAt;
			const cycle = Math.floor(elapsed / swapMs);
			titleIndex = cycle % titles.length;

			easedYaw += (targetYaw - easedYaw) * 0.08;
			easedPitch += (targetPitch - easedPitch) * 0.08;
			angle = ((elapsed / turnMs) % 1) * 2 * Math.PI + easedYaw;
			pitch = Math.round(easedPitch / PITCH_STEP) * PITCH_STEP;
			clock = elapsed;
			seed = cycle;
			titleProgress = Math.min(1, (elapsed - cycle * swapMs) / morphMs);

			if (dotted) paintDots();
			if (live) paintCanvas();
		};

		const stop = () => {
			if (request) cancelAnimationFrame(request);
			if (titleTimer) clearInterval(titleTimer);
			request = 0;
			titleTimer = 0;
		};

		// With reduced motion the globe stays still: no rotation, no orbit, no morph. The
		// title still names each site, but it swaps on a slow timer instead of a 30fps
		// animation loop, so the device does no work between swaps.
		const start = () => {
			stop();
			if (motion.matches) {
				live = false;
				angle = 0;
				pitch = 0;
				clock = 0;
				seed = 0;
				titleProgress = 1;
				dotted = dots !== null;
				paintDots();
				titleTimer = window.setInterval(() => {
					titleIndex = (titleIndex + 1) % titles.length;
				}, swapMs);
				return;
			}
			live = painter !== null;
			dotted = dots !== null;
			startedAt = 0;
			pacer = new FramePacer();
			request = requestAnimationFrame(tick);
		};

		if (dotCanvas) {
			try {
				dots = createDotPainter(dotCanvas);
			} catch (error) {
				console.warn('Dot globe unavailable, drawing the surface with text', error);
				dots = null;
			}
			dotCanvas.addEventListener('webglcontextlost', (event) => {
				event.preventDefault();
				dropDots();
			});
		}

		if (canvas && probe) {
			try {
				painter = createGlyphPainter(canvas, { family: getComputedStyle(probe).fontFamily });
			} catch (error) {
				// A broken driver is not worth a blank page: the `<pre>` layers take over.
				console.warn('Globe canvas unavailable, drawing with text layers', error);
				painter = null;
			}
			canvas.addEventListener('webglcontextlost', (event) => {
				event.preventDefault();
				dropPainter();
			});
		}

		fit();
		watchDensity();
		window.addEventListener('resize', queueFit, { passive: true });
		window.addEventListener('pointermove', onPointerMove, { passive: true });
		// Restart in the other mode when the user flips the reduced-motion setting.
		motion.addEventListener('change', start);
		const onSchemeChange = () => paintDots();
		lightScheme.addEventListener('change', onSchemeChange);
		start();

		return () => {
			stop();
			dropPainter();
			dropDots();
			lightScheme.removeEventListener('change', onSchemeChange);
			if (fitRequest) cancelAnimationFrame(fitRequest);
			window.removeEventListener('resize', queueFit);
			window.removeEventListener('pointermove', onPointerMove);
			densityQuery?.removeEventListener('change', onDensityChange);
			motion.removeEventListener('change', start);
		};
	});
</script>

<pre class="probe" aria-hidden="true" bind:this={probe}>{'M'.repeat(PROBE_LENGTH)}</pre>
<div class="stack" class:flat={!glow} style:--label-scale={LABEL_SCALE}>
	<pre class="haze" aria-hidden="true">{backdrop.haze}</pre>
	<pre class="dim-stars" aria-hidden="true">{backdrop.dimStars}</pre>
	<pre class="bright-stars" aria-hidden="true">{backdrop.brightStars}</pre>
	<canvas class="dots" aria-hidden="true" hidden={!dotted} bind:this={dotCanvas}></canvas>
	{#if !live && !dotted}
		<pre class="ocean" aria-hidden="true">{frame.ocean}</pre>
		<pre class="graticule" aria-hidden="true">{frame.graticule}</pre>
		<pre class="land" aria-hidden="true">{frame.land}</pre>
	{/if}
	{#if !live}
		<pre class="satellites" aria-hidden="true">{frame.satellites}</pre>
		<pre class="label" aria-hidden="true">{frame.label}</pre>
	{/if}
	<canvas class="glyphs" aria-hidden="true" hidden={!live} bind:this={canvas}></canvas>
</div>
{#if showLabel}
	<p class="reader-only">{titles.join(' / ')} — {subtitle}</p>
{/if}

<style>
	.stack {
		display: grid;
		isolation: isolate;
	}

	/* Soft bloom behind the globe, on the lit side. Sized in viewport height, like the
	   globe itself, so it stays on the disc instead of spreading over the whole sky. */
	.stack::before {
		content: '';
		grid-area: 1 / 1;
		z-index: -1;
		background: radial-gradient(
			circle 42dvh at 47% 42%,
			rgba(255, 255, 255, 0.1) 0%,
			rgba(255, 255, 255, 0) 62%
		);
	}

	/* Measures one character cell. Out of the flow and invisible. */
	.probe {
		position: absolute;
		top: 0;
		left: 0;
		visibility: hidden;
		pointer-events: none;
	}

	/* Only sets how fine the drawing is. The globe size follows the window height,
	   because the grid does. About 128 rows from Full HD up: at 90 rows the disc read
	   as blocky, and 128 is the density a Full HD screen shows at 50 percent zoom.
	   The floor keeps a small laptop from going under 7px, the cap keeps a 4K screen
	   from getting coarse again.
	   The title is not bound by this, it is drawn larger in its own layer. */
	.probe,
	.stack {
		--cell-size: clamp(7px, 0.65vmin, 11px);
	}

	.probe,
	.stack > pre {
		grid-area: 1 / 1;
		margin: 0;
		/* The renderer assumes a cell twice as high as it is wide. */
		font-family: ui-monospace, 'SFMono-Regular', 'Menlo', 'Consolas', monospace;
		font-size: var(--cell-size);
		line-height: 1.2;
		letter-spacing: 0;
		white-space: pre;
		user-select: none;
		/* iOS Safari inflates text in a block as wide as the screen. It drew these layers
		   at about twice the size the CSS asks for, so the grid came out half as wide and
		   the title filled the phone edge to edge. Unprefixed first: iOS only reads the
		   -webkit- line, and an unprefixed line after it would undo the fix. */
		text-size-adjust: 100%;
		-webkit-text-size-adjust: 100%;
		/* Plain ASCII in a monospace face needs no kerning and no ligatures. Turning the
		   lookups off cuts the cost of laying out tens of thousands of glyphs each frame
		   and changes nothing on screen. */
		text-rendering: optimizeSpeed;
		font-kerning: none;
		font-variant-ligatures: none;
		/* Small glyphs pick up colour fringes from subpixel smoothing. Both the hint
		   and the composited layer make the browser fall back to grey smoothing. */
		-webkit-font-smoothing: antialiased;
		transform: translateZ(0);
	}

	.haze {
		color: rgba(255, 255, 255, 0.3);
	}

	.dim-stars {
		color: rgba(255, 255, 255, 0.42);
		animation: twinkle 5.5s ease-in-out infinite alternate;
	}

	/* A second star layer, brighter and on its own beat, so the sky is not flat. */
	.bright-stars {
		color: rgba(255, 255, 255, 0.85);
		text-shadow: 0 0 0.5em rgba(255, 255, 255, 0.35);
		animation: twinkle 3.3s ease-in-out infinite alternate;
	}

	.satellites {
		color: rgba(255, 255, 255, 0.9);
		text-shadow: 0 0 0.6em rgba(255, 255, 255, 0.45);
	}

	/* Small glyphs put less ink on the screen, so the dim layers sit a little higher
	   than they would with large cells. Land stays far above both. */
	.ocean {
		color: rgba(255, 255, 255, 0.48);
	}

	.graticule {
		color: rgba(255, 255, 255, 0.3);
	}

	.land {
		color: rgba(255, 255, 255, 0.95);
		text-shadow: 0 0 0.4em rgba(255, 255, 255, 0.2);
	}

	/* The live globe. Sized by the painter to the same box as the text layers. */
	.stack > .glyphs,
	.stack > .dots {
		grid-area: 1 / 1;
		display: block;
	}

	.stack > .glyphs[hidden],
	.stack > .dots[hidden] {
		display: none;
	}

	/* Drawn on a coarser grid at a larger size, so the title stays readable when the
	   cells are small. Each label cell lands exactly on a block of grid cells, because
	   the font size scales the line height and the character advance together. */
	.stack > .label {
		font-size: calc(var(--cell-size) * var(--label-scale));
		color: #ffffff;
		text-shadow:
			0 0 0.5em rgba(255, 255, 255, 0.55),
			0 0 1.5em rgba(255, 255, 255, 0.25);
	}

	@keyframes twinkle {
		from {
			opacity: 0.7;
		}
		to {
			opacity: 1;
		}
	}

	/* Text set over the globe reads better without the halo round each glyph. */
	.stack.flat > pre {
		text-shadow: none;
	}

	/* Readable by a screen reader, invisible on screen. */
	.reader-only {
		position: absolute;
		width: 1px;
		height: 1px;
		margin: -1px;
		padding: 0;
		overflow: hidden;
		clip-path: inset(50%);
		white-space: nowrap;
	}

	@media (prefers-reduced-motion: reduce) {
		.dim-stars,
		.bright-stars {
			animation: none;
		}
	}
</style>
