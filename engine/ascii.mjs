// Lean video frame processing for WaveDeck's optional Video mode.

export function frameToPixels(rgb, cols, rows) {
  const n = cols * rows, out = new Uint8Array(n * 3)
  const hist = new Uint32Array(64)
  for (let j = 0; j < n * 3; j += 9) hist[Math.min(63, ((0.2126 * rgb[j] + 0.7152 * rgb[j + 1] + 0.0722 * rgb[j + 2]) / 4) | 0)]++
  const total = Math.ceil(n / 3)
  let acc = 0, lo = 0, hi = 63
  for (let i = 0; i < 64; i++) { acc += hist[i]; if (acc > total * 0.01) { lo = i; break } }
  acc = 0
  for (let i = 63; i >= 0; i--) { acc += hist[i]; if (acc > total * 0.01) { hi = i; break } }
  const l0 = lo * 4, k = 255 / Math.max(96, (hi + 1) * 4 - l0)
  for (let j = 0; j < n * 3; j += 3) {
    let r = (rgb[j] - l0) * k, g = (rgb[j + 1] - l0) * k, b = (rgb[j + 2] - l0) * k
    const y = 0.2126 * r + 0.7152 * g + 0.0722 * b
    r = y + (r - y) * 1.18; g = y + (g - y) * 1.18; b = y + (b - y) * 1.18
    out[j] = r < 0 ? 0 : r > 255 ? 255 : r
    out[j + 1] = g < 0 ? 0 : g > 255 ? 255 : g
    out[j + 2] = b < 0 ? 0 : b > 255 ? 255 : b
  }
  return { colors: out }
}

export function fit(src, SW, SH, W, H) {
  if (W === SW && H === SH) return src
  const out = new Uint8Array(W * H * 3)
  for (let y = 0; y < H; y++) {
    const y0 = Math.floor((y * SH) / H), y1 = Math.max(y0 + 1, Math.floor(((y + 1) * SH) / H))
    for (let x = 0; x < W; x++) {
      const x0 = Math.floor((x * SW) / W), x1 = Math.max(x0 + 1, Math.floor(((x + 1) * SW) / W))
      let r = 0, g = 0, b = 0, n = 0
      for (let yy = y0; yy < y1; yy++) {
        for (let xx = x0, p = (yy * SW + x0) * 3; xx < x1; xx++, p += 3) { r += src[p]; g += src[p + 1]; b += src[p + 2]; n++ }
      }
      const k = (y * W + x) * 3
      out[k] = r / n; out[k + 1] = g / n; out[k + 2] = b / n
    }
  }
  return out
}
