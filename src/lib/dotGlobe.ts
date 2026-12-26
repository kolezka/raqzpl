import { LAND_MASK, MAP_COLS, MAP_ROWS } from '$lib/coastlines';
import { AMBIENT, HALF_X, HALF_Y, HALF_Z, LIGHT_X, LIGHT_Y, LIGHT_Z } from '$lib/globe';

/**
 * Draws the globe as a dense field of square dots on its surface, lit like the text
 * globe. It takes the same angle, pitch and roll as `renderGlobeCodes`, so the dots
 * show the same land in the same place while the animation stays as it was.
 */

/** Rotation of the globe, the same three numbers the text renderer takes. */
export interface DotView {
	angle: number;
	pitch: number;
	roll: number;
}

/** Disc on the canvas, in CSS pixels. Wider than tall when the cell is. */
export interface DotDisc {
	centerX: number;
	centerY: number;
	radiusX: number;
	radiusY: number;
}

export interface DotStyle {
	/** Straight RGB, 0 to 1. */
	color: [number, number, number];
	landAlpha: number;
	oceanAlpha: number;
}

export interface DotPainter {
	resize(width: number, height: number, disc: DotDisc, dpr: number): void;
	draw(view: DotView, style: DotStyle): void;
	dispose(): void;
}

const TWO_PI = 2 * Math.PI;

/** Gap between dots in CSS pixels, and its floor on a small disc. */
const SPACING_PER_RADIUS = 1 / 110;
const MIN_SPACING = 3;
/** Dot edge as a share of the gap. A bit under half, like the reference dot field. */
const DOT_FILL = 0.45;

/**
 * Turns a point on the map into a view normal, +y up and +z towards the viewer. The
 * exact inverse of the lookup in `computeOrientation`, so a dot lands on the cell the
 * text globe reads that map point for. `u` is the map column as a share of the map.
 */
export function projectDot(
	latitude: number,
	u: number,
	view: DotView
): [number, number, number] {
	let spin = (view.angle / TWO_PI) % 1;
	if (spin < 0) spin += 1;
	const theta = (u - spin) * TWO_PI - Math.PI;
	const cosLat = Math.cos(latitude);
	const mapX = cosLat * Math.sin(theta);
	const mapY = Math.sin(latitude);
	const mapZ = cosLat * Math.cos(theta);

	const sinRoll = Math.sin(view.roll);
	const cosRoll = Math.cos(view.roll);
	const sinPitch = Math.sin(view.pitch);
	const cosPitch = Math.cos(view.pitch);
	const x = mapX * cosRoll - mapY * sinRoll;
	const tipped = mapX * sinRoll + mapY * cosRoll;
	return [x, tipped * cosPitch - mapZ * sinPitch, tipped * sinPitch + mapZ * cosPitch];
}

/** Gap between dots for a disc of this radius, in CSS pixels. */
export function dotSpacing(radius: number): number {
	return Math.max(MIN_SPACING, radius * SPACING_PER_RADIUS);
}

/**
 * Lays dots on rings of latitude, evenly spaced along each ring, so the gap is about
 * the same everywhere on the sphere. Three floats per dot: latitude, map share, land.
 */
export function buildDots(radius: number): Float32Array {
	const spacing = dotSpacing(radius);
	const ringCount = Math.max(8, Math.round((Math.PI * radius) / spacing));
	const rings: number[] = [];
	let total = 0;
	for (let ring = 0; ring < ringCount; ring++) {
		const latitude = Math.PI / 2 - ((ring + 0.5) / ringCount) * Math.PI;
		const count = Math.max(1, Math.round((TWO_PI * radius * Math.cos(latitude)) / spacing));
		rings.push(count);
		total += count;
	}

	const dots = new Float32Array(total * 3);
	let offset = 0;
	for (let ring = 0; ring < ringCount; ring++) {
		const latitude = Math.PI / 2 - ((ring + 0.5) / ringCount) * Math.PI;
		const mapRow = Math.min(
			MAP_ROWS - 1,
			Math.floor(((Math.PI / 2 - latitude) / Math.PI) * MAP_ROWS)
		);
		const count = rings[ring];
		for (let index = 0; index < count; index++) {
			const u = (index + 0.5) / count;
			const mapCol = Math.min(MAP_COLS - 1, Math.floor(u * MAP_COLS));
			dots[offset++] = latitude;
			dots[offset++] = u;
			dots[offset++] = LAND_MASK[mapRow * MAP_COLS + mapCol];
		}
	}
	return dots;
}

const VERTEX_SHADER = `#version 300 es
precision highp float;

layout(location = 0) in vec3 aDot;

uniform float uSpin;
uniform vec2 uPitch;
uniform vec2 uRoll;
uniform vec2 uCenter;
uniform vec2 uRadius;
uniform vec2 uCanvas;
uniform float uDotPx;
uniform vec2 uAlpha;

out float vAlpha;

const float TWO_PI = 6.28318530718;
const vec3 LIGHT = vec3(${LIGHT_X}, ${LIGHT_Y}, ${LIGHT_Z});
const vec3 HALF = vec3(${HALF_X}, ${HALF_Y}, ${HALF_Z});
const float AMBIENT = ${AMBIENT.toFixed(4)};

void main() {
	float latitude = aDot.x;
	float theta = (aDot.y - uSpin) * TWO_PI - 3.14159265359;
	float cosLat = cos(latitude);
	vec3 map = vec3(cosLat * sin(theta), sin(latitude), cosLat * cos(theta));

	float x = map.x * uRoll.y - map.y * uRoll.x;
	float tipped = map.x * uRoll.x + map.y * uRoll.y;
	vec3 n = vec3(x, tipped * uPitch.y - map.z * uPitch.x, tipped * uPitch.x + map.z * uPitch.y);

	// The far side is hidden by the near one.
	if (n.z <= 0.0) {
		gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
		gl_PointSize = 0.0;
		vAlpha = 0.0;
		return;
	}

	float diffuse = max(0.0, dot(n, LIGHT));
	float highlight = max(0.0, dot(n, HALF));
	float curve = 0.5 + 0.5 * n.z;
	float shade = clamp(AMBIENT + (1.0 - AMBIENT) * pow(diffuse * curve, 1.25) + pow(highlight, 30.0) * 0.5, 0.0, 1.0);
	// Dots at the rim crowd together, so they fade instead of forming a solid ring.
	float rim = smoothstep(0.0, 0.25, n.z);
	vAlpha = mix(uAlpha.y, uAlpha.x, aDot.z) * shade * rim;

	vec2 pixel = uCenter + vec2(n.x, -n.y) * uRadius;
	gl_Position = vec4(pixel / uCanvas * vec2(2.0, -2.0) + vec2(-1.0, 1.0), 0.0, 1.0);
	gl_PointSize = uDotPx;
}
`;

const FRAGMENT_SHADER = `#version 300 es
precision mediump float;

in float vAlpha;
uniform vec3 uColor;
out vec4 outColor;

void main() {
	outColor = vec4(uColor * vAlpha, vAlpha);
}
`;

function compile(gl: WebGL2RenderingContext, type: number, source: string): WebGLShader {
	const shader = gl.createShader(type);
	if (!shader) throw new Error('WebGL shader allocation failed');
	gl.shaderSource(shader, source);
	gl.compileShader(shader);
	if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
		const log = gl.getShaderInfoLog(shader);
		gl.deleteShader(shader);
		throw new Error(`Dot globe shader failed to compile: ${log}`);
	}
	return shader;
}

/** Returns a painter for the canvas, or null when the browser has no WebGL2. */
export function createDotPainter(canvas: HTMLCanvasElement): DotPainter | null {
	const gl = canvas.getContext('webgl2', {
		alpha: true,
		premultipliedAlpha: true,
		antialias: false,
		depth: false,
		stencil: false,
		powerPreference: 'low-power'
	});
	if (!gl) return null;

	const program = gl.createProgram();
	if (!program) throw new Error('WebGL program allocation failed');
	gl.attachShader(program, compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER));
	gl.attachShader(program, compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER));
	gl.linkProgram(program);
	if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
		throw new Error(`Dot globe program failed to link: ${gl.getProgramInfoLog(program)}`);
	}
	gl.useProgram(program);
	const uniform = (name: string) => gl.getUniformLocation(program, name);
	const uSpin = uniform('uSpin');
	const uPitch = uniform('uPitch');
	const uRoll = uniform('uRoll');
	const uCenter = uniform('uCenter');
	const uRadius = uniform('uRadius');
	const uCanvas = uniform('uCanvas');
	const uDotPx = uniform('uDotPx');
	const uAlpha = uniform('uAlpha');
	const uColor = uniform('uColor');

	gl.enable(gl.BLEND);
	gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
	gl.clearColor(0, 0, 0, 0);

	const buffer = gl.createBuffer();
	const vao = gl.createVertexArray();
	gl.bindVertexArray(vao);
	gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
	gl.enableVertexAttribArray(0);
	gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);

	let dotCount = 0;
	/** Radius the dot buffer was built for, in CSS pixels. */
	let builtRadius = 0;

	return {
		resize(width, height, disc, dpr) {
			const pixelWidth = Math.round(width * dpr);
			const pixelHeight = Math.round(height * dpr);
			if (pixelWidth !== canvas.width || pixelHeight !== canvas.height) {
				canvas.width = pixelWidth;
				canvas.height = pixelHeight;
				gl.viewport(0, 0, pixelWidth, pixelHeight);
			}
			canvas.style.width = `${width}px`;
			canvas.style.height = `${height}px`;
			gl.uniform2f(uCanvas, pixelWidth, pixelHeight);
			gl.uniform2f(uCenter, disc.centerX * dpr, disc.centerY * dpr);
			gl.uniform2f(uRadius, disc.radiusX * dpr, disc.radiusY * dpr);

			const radius = Math.min(disc.radiusX, disc.radiusY);
			// Whole device pixels keep every dot the same size instead of shimmering.
			gl.uniform1f(uDotPx, Math.max(1, Math.round(dotSpacing(radius) * DOT_FILL * dpr)));
			// Small changes keep the old buffer: rebuilding on every resize event costs more
			// than a dot gap a few percent off.
			if (Math.abs(radius - builtRadius) > builtRadius * 0.08) {
				const dots = buildDots(radius);
				gl.bufferData(gl.ARRAY_BUFFER, dots, gl.STATIC_DRAW);
				dotCount = dots.length / 3;
				builtRadius = radius;
			}
		},

		draw(view, style) {
			let spin = (view.angle / TWO_PI) % 1;
			if (spin < 0) spin += 1;
			gl.uniform1f(uSpin, spin);
			gl.uniform2f(uPitch, Math.sin(view.pitch), Math.cos(view.pitch));
			gl.uniform2f(uRoll, Math.sin(view.roll), Math.cos(view.roll));
			gl.uniform2f(uAlpha, style.landAlpha, style.oceanAlpha);
			gl.uniform3f(uColor, style.color[0], style.color[1], style.color[2]);
			gl.clear(gl.COLOR_BUFFER_BIT);
			gl.drawArrays(gl.POINTS, 0, dotCount);
		},

		dispose() {
			gl.deleteBuffer(buffer);
			gl.deleteVertexArray(vao);
			gl.deleteProgram(program);
		}
	};
}
