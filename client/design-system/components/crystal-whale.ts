import { skeleton, type WhalePose } from './whale-motion.ts'

type Point = [number, number, number]
const { sin, cos, sqrt, PI } = Math

// Cross sections of a baleen whale. Columns are station, vertical centre, height and beam radii.
const sections = [
  [0, -.004, .002, .003], [.013, 0, .026, .044], [.045, .003, .05, .08],
  [.10, .002, .075, .108], [.18, .001, .099, .122], [.28, 0, .118, .13],
  [.35, .002, .126, .129], [.42, .006, .123, .117], [.51, .014, .106, .095],
  [.60, .018, .082, .070], [.70, .014, .055, .042], [.79, .006, .036, .023],
  [.855, 0, .024, .028], [.91, .002, .015, .037], [.95, .004, 0, 0],
]
function section(x: number, k: number) {
  const i = Math.max(1, sections.findIndex(row => row[0]! >= x))
  const a = sections[Math.max(0, i - 2)]!, b = sections[i - 1]!, c = sections[i]!
  const d = sections[Math.min(i + 1, sections.length - 1)]!
  const length = c[0]! - b[0]!, u = (x - b[0]!) / length
  const start = (c[k]! - a[k]!) / (c[0]! - a[0]!) * length
  const end = (d[k]! - b[k]!) / (d[0]! - b[0]!) * length
  return b[k]! + (c[k]! - b[k]!) * u * u * (3 - 2 * u) + u * (1 - u) * (start * (1 - u) - end * u)
}

function geometry() {
  const vertices: number[] = [], triangles: number[] = []
  function surface(kind: number, steps: number, radial: number, point: (u: number, angle: number) => Point, bone?: number) {
    const start = vertices.length / 8
    for (let i = 0; i <= steps; i++) {
      const u = i / steps
      for (let j = 0; j < radial; j++) {
        const a = j * PI * 2 / radial
        const p = point(u, a), v = Math.min(.999, Math.max(.001, u))
        const left = point(v - .0005, a), right = point(v + .0005, a)
        const low = point(v, a - .001), high = point(v, a + .001)
        const dx = right[0] - left[0], dy = right[1] - left[1], dz = right[2] - left[2]
        const ax = high[0] - low[0], ay = high[1] - low[1], az = high[2] - low[2]
        const nx = ay * dz - az * dy, ny = az * dx - ax * dz, nz = ax * dy - ay * dx
        const r = Math.hypot(nx, ny, nz) || 1
        vertices.push(...p, nx / r, ny / r, nz / r, bone ?? Math.min(19, p[0] * 20), kind)
        if (!i) continue
        const k = start + i * radial, l = k + j, h = k + ((j + 1) % radial)
        triangles.push(l - radial, l, h, h, h - radial, l - radial)
      }
    }
  }
  surface(0, 78, 36, (u, a) => {
    const x = .95 * u * u * (2 - u)
    return [x, section(x, 1) + section(x, 2) * cos(a), section(x, 3) * sin(a)]
  })
  for (const side of [-1, 1]) {
    // Swept, flattened pectorals, with a thick shoulder and an upturned tip.
    surface(1, 30, 16, (u, a) => {
      const r = sqrt(Math.max(0, 1 - u * u)) * (1 - .48 * u)
      const chord = .066 * r * cos(a), thick = .022 * r * sin(a)
      return [.32 + .28 * u + chord, -.04 - .199 * u + .089 * u * u + thick + .28 * chord,
        side * (.073 + .21 * u - .04 * u * u - chord * .56)]
    }, side > 0 ? 21 : 22)
    // The two flukes meet at a notch. The pitch follows the last vertebra.
    surface(2, 32, 14, (u, a) => {
      const r = sqrt(1 - u * u)
      const chord = (.050 + .026 * sin(u * PI)) * r * cos(a)
      return [.894 + .162 * u * u + .016 * sin(u * PI) + chord, .004 - .018 * sin(PI * u) +
        .047 * u * u * u + .020 * r * sin(a) * (1 - .68 * u), side * (.213 * u - .006)]
    }, 18)
  }
  surface(3, 18, 12, (u, a) => [.594 + .07 * u + .066 * (1 - u) ** 2 * cos(a),
    .082 + .066 * u, .018 * (1 - u) * sin(a)])
  return { vertices: new Float32Array(vertices), indices: new Uint16Array(triangles) }
}

const vertex = `
attribute vec3 position, normal;
attribute vec2 skin;
uniform mat4 bone[23];
uniform float zoom;
varying vec3 model, n, local;
varying float part;
void main() {
  int b = int(skin.x);
  float t = fract(skin.x);
  mat4 joint = bone[b] * (1.0 - t) + bone[int(min(22.,skin.x+1.))] * t;
  vec3 p = (joint * vec4(position,1.)).xyz;
  model = p;
  n = mat3(joint) * normal;
  local = position;
  part = skin.y;
  gl_Position = vec4(p.xy * vec2(1.42,1.93) * zoom, -p.z, 1. - p.z * .31);
}`

const fragment = `
precision highp float;
varying vec3 model, n, local;
varying float part;
uniform float time, dark;
float peak(float x, float width) { float k = x/width; return 1./(1.+k*k); }
void main() {
  vec3 N = normalize(n);
  vec3 V = normalize(vec3(-model.xy*.31,1.));
  if (dot(N,V)<0.) N = -N;
  vec3 R = reflect(-V,N);
  float rim = pow(1.-abs(dot(N,V)),2.);
  float x = local.x, y = local.y, z = abs(local.z);
  // Blue glass, a pale opaline underside and two reflected soft boxes.
  float light = dot(N,normalize(vec3(-.42,.88,.33)));
  float belly = 1.-smoothstep(-.087,-.004,y);
  vec3 deep = mix(vec3(.055,.23,.64),vec3(.065,.13,.53),dark);
  vec3 ocean = mix(vec3(.21,.60,.97),vec3(.22,.40,.92),dark);
  vec3 col = mix(deep, ocean, .48 + .4 * light + .12 * sin(16.*x+time*.5));
  col = mix(col,vec3(.62,.72,.97),belly*(part<.5 ? .79 : .29));
  float wave = sin(x*10.+time*.72+N.z*2.)*.18 + sin(21.*x-y*12.-time*.9)*.047;
  col += vec3(.30,.11,.18)*peak(R.y+.58+wave,.30);
  col += vec3(.015,.18,.18)*peak(R.y-.18+wave,.17);
  col += vec3(.14,.14,.20)*smoothstep(.35,1.,R.y);
  col += vec3(.48,.50,.59)*peak(R.y-.69-R.x*.32+wave*.27,.078);
  col += vec3(.45,.56,.55)*peak(R.y+.65-wave*.27,.043);
  col += vec3(.40,.40,.45)*peak(R.x+.62,.046)*smoothstep(-.24,.69,R.y);
  float band = y+.012+.024*sin(10.*x+time*.48)+.033*sin(x*2.+N.z*3.);
  col += vec3(.21,.35,.35)*peak(band,.0045)*(.6+.4*sin(x*19.-time));
  if (part<.5) {
    float jaw = y+.005+.021*smoothstep(.09,.26,x)-.006*sin(x*25.);
    float lip = (1.-smoothstep(.196,.258,x))*peak(jaw,.0032);
    col *= 1.-lip*.54;
    col += .30*(1.-smoothstep(.17,.25,x))*peak(jaw-.006,.003);
    float pleat = sin((jaw+.018*sin(x*11.))*424.);
    col += vec3(.08,.085,.07)*pleat*smoothstep(.015,.056,-jaw)*(1.-smoothstep(.24,.48,x));
    float eye = length(vec2(x-.236,y+.012));
    col = mix(col,vec3(.018,.05,.19),1.-smoothstep(.006,.010,eye));
    col += .89*peak(length(vec2(x-.233,y+.009)),.0022);
  }
  col += vec3(.48,.63,.76)*rim + vec3(.13,.18,.22)*peak(dot(N,V)-.32,.1);
  col += pow(max(0.,dot(R,normalize(vec3(-.31,.68,.67)))),36.)*.60;
  // A soft shoulder keeps the facets blue rather than clipping them to flat white.
  col = min(col,vec3(.72)) + .30 * (1.-exp(-3.2*max(col-.72,vec3(0.))));
  gl_FragColor = vec4(col,.963-.04*dark);
}`

export function crystalWhale(canvas: HTMLCanvasElement) {
  const gl = canvas.getContext('webgl', { alpha: true, antialias: true, premultipliedAlpha: false, powerPreference: 'low-power' })
  if (!gl) return
  const program = gl.createProgram()!
  for (const [kind, source] of [[gl.VERTEX_SHADER, vertex], [gl.FRAGMENT_SHADER, fragment]] as const) {
    const shader = gl.createShader(kind)!
    gl.shaderSource(shader, source)
    gl.compileShader(shader)
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const message = gl.getShaderInfoLog(shader)
      gl.deleteShader(shader)
      gl.deleteProgram(program)
      throw new Error(message ?? 'Shader compilation failed')
    }
    gl.attachShader(program, shader)
    gl.deleteShader(shader)
  }
  gl.linkProgram(program)
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const message = gl.getProgramInfoLog(program)
    gl.deleteProgram(program)
    throw new Error(message ?? 'Water shader unavailable')
  }
  gl.useProgram(program)
  const { vertices, indices } = geometry()
  const vbo = gl.createBuffer(), ibo = gl.createBuffer()
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo)
  gl.bufferData(gl.ARRAY_BUFFER, vertices, gl.STATIC_DRAW)
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ibo)
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indices, gl.STATIC_DRAW)
  for (const [name, size, offset] of [['position', 3, 0], ['normal', 3, 12], ['skin', 2, 24]] as const) {
    const index = gl.getAttribLocation(program, name)
    gl.vertexAttribPointer(index, size, gl.FLOAT, false, 32, offset)
    gl.enableVertexAttribArray(index)
  }
  gl.enable(gl.DEPTH_TEST)
  const matrices = new Float32Array(23 * 16)
  const bones = gl.getUniformLocation(program, 'bone[0]')
  const time = gl.getUniformLocation(program, 'time'), dark = gl.getUniformLocation(program, 'dark')
  gl.uniform1f(gl.getUniformLocation(program, 'zoom'), .89)
  return {
    draw(pose: WhalePose, seconds: number, night: boolean) {
      skeleton(matrices, pose)
      gl.viewport(0, 0, canvas.width, canvas.height)
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT)
      gl.uniformMatrix4fv(bones, false, matrices)
      gl.uniform1f(time, seconds % (200 * PI))
      gl.uniform1f(dark, night ? 1 : 0)
      gl.drawElements(gl.TRIANGLES, indices.length, gl.UNSIGNED_SHORT, 0)
    },
    dispose() {
      gl.deleteBuffer(vbo)
      gl.deleteBuffer(ibo)
      gl.deleteProgram(program)
    },
  }
}
