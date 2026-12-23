/**
 * One small hidden drawing surface, opened before the map: it tells which graphics chip is in use
 * and is then handed to the terrain painter, so finding out costs no extra surface.
 */
export interface GpuProbe {
  canvas: HTMLCanvasElement;
  gl: WebGL2RenderingContext;
  renderer: string;
}

let current: GpuProbe | null = null;
let taken = false;

function readRendererName(gl: WebGL2RenderingContext): string {
  const plain = String(gl.getParameter(gl.RENDERER) ?? '');
  // Chrome and Safari answer "WebKit WebGL" here and keep the real name behind an extension
  if (plain && !/^webkit webgl$/i.test(plain)) return plain;
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? '') : '';
}

function openProbe(): GpuProbe | null {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 4;
    canvas.height = 4;
    const gl = canvas.getContext('webgl2', {
      alpha: true,
      premultipliedAlpha: true,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: true,
    });
    if (!gl || gl.isContextLost()) return null;
    return { canvas, gl, renderer: readRendererName(gl) };
  } catch {
    return null;
  }
}

/** Null means this browser cannot draw the 3D map at all. */
export function probeGpu(): GpuProbe | null {
  if (!current || current.gl.isContextLost()) {
    current = openProbe();
    taken = false;
  }
  return current;
}

/** Hand the surface to its one owner. Later callers get a fresh one. */
export function takeGpuProbe(): GpuProbe | null {
  if (taken) current = null;
  const probe = probeGpu();
  taken = probe !== null;
  return probe;
}
