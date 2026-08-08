// ── Helpers ───────────────────────────────────────────────────────────────

function canvasWithBg(src, bgColor) {
  const dest = document.createElement('canvas')
  dest.width  = src.width
  dest.height = src.height
  const ctx = dest.getContext('2d')
  if (bgColor) { ctx.fillStyle = bgColor; ctx.fillRect(0, 0, dest.width, dest.height) }
  ctx.drawImage(src, 0, 0)
  return dest
}

function triggerDownload(blob, filename) {
  const url = URL.createObjectURL(blob)
  const a   = document.createElement('a')
  a.href = url; a.download = filename; a.click()
  URL.revokeObjectURL(url)
}

// Dibuja la fila de KPIs (label arriba, valor abajo) centrada en cada columna,
// replicando la barra de estadísticas que se ve sobre la gráfica en pantalla.
function drawKpiHeader(ctx, width, height, items, dpr) {
  const labelSize = 12 * dpr
  const valueSize = 19 * dpr
  const gap = 6 * dpr
  const colWidth = width / items.length
  ctx.textAlign = 'center'
  ctx.textBaseline = 'alphabetic'
  items.forEach((it, i) => {
    const cx = colWidth * i + colWidth / 2
    const labelY = height / 2 - gap / 2
    const valueY = labelY + gap + valueSize * 0.8
    ctx.font = `${labelSize}px sans-serif`
    ctx.fillStyle = '#6b7280' // gray-500
    ctx.fillText(it.label, cx, labelY)
    ctx.font = `bold ${valueSize}px sans-serif`
    ctx.fillStyle = it.color || '#374151' // gray-700
    ctx.fillText(it.value, cx, valueY)
  })
}

// Compone el canvas del gráfico con una banda de KPIs encima (solo para exportar;
// no afecta lo que se ve en pantalla). Si no se pasan kpiItems, se comporta igual
// que antes (solo el gráfico).
function buildExportCanvas(src, bgColor, kpiItems, dpr) {
  if (!kpiItems || !kpiItems.length) return canvasWithBg(src, bgColor)

  const headerHeight = Math.round(60 * dpr)
  const dest = document.createElement('canvas')
  dest.width = src.width
  dest.height = src.height + headerHeight
  const ctx = dest.getContext('2d')
  if (bgColor) { ctx.fillStyle = bgColor; ctx.fillRect(0, 0, dest.width, dest.height) }
  drawKpiHeader(ctx, dest.width, headerHeight, kpiItems, dpr)
  ctx.drawImage(src, 0, headerHeight)
  return dest
}

// ── Encoder TIFF mínimo (sin compresión, RGBA) ────────────────────────────
// Layout:
//   [0-7]    Header (II + magic 42 + IFD offset=8)
//   [8-145]  IFD: count(2) + 11 entries×12 + nextIFD(4)
//   [146-153] BitsPerSample data: 8,8,8,8 (4×uint16)
//   [154+]   Pixels RGBA sin comprimir
function encodeTiff(canvas) {
  const w = canvas.width
  const h = canvas.height
  const pixels = canvas.getContext('2d').getImageData(0, 0, w, h).data

  const BITS_OFFSET  = 146
  const IMAGE_OFFSET = 154
  const buf = new ArrayBuffer(IMAGE_OFFSET + w * h * 4)
  const v   = new DataView(buf)
  let p     = 0

  const u8  = x => { v.setUint8(p++, x) }
  const u16 = x => { v.setUint16(p, x, true); p += 2 }
  const u32 = x => { v.setUint32(p, x, true); p += 4 }
  const ifd = (tag, type, count, val) => { u16(tag); u16(type); u32(count); u32(val) }

  // Header
  u8(0x49); u8(0x49); u16(42); u32(8)

  // IFD (11 entries)
  u16(11)
  ifd(256, 3, 1, w)               // ImageWidth
  ifd(257, 3, 1, h)               // ImageLength
  ifd(258, 3, 4, BITS_OFFSET)     // BitsPerSample → offset a [8,8,8,8]
  ifd(259, 3, 1, 1)               // Compression = none
  ifd(262, 3, 1, 2)               // PhotometricInterpretation = RGB
  ifd(273, 4, 1, IMAGE_OFFSET)    // StripOffsets
  ifd(277, 3, 1, 4)               // SamplesPerPixel = 4 (RGBA)
  ifd(278, 3, 1, h)               // RowsPerStrip
  ifd(279, 4, 1, w * h * 4)       // StripByteCounts
  ifd(284, 3, 1, 1)               // PlanarConfiguration = chunky
  ifd(338, 3, 1, 2)               // ExtraSamples = alpha no premultiplicado
  u32(0)                          // next IFD = none

  // BitsPerSample: 8,8,8,8
  p = BITS_OFFSET
  u16(8); u16(8); u16(8); u16(8)

  // Pixels
  new Uint8Array(buf, IMAGE_OFFSET).set(pixels)

  return buf
}

// ── Exportar ─────────────────────────────────────────────────────────────
// kpiItems (opcional): [{ label, value, color }] — se dibuja como banda de
// estadísticas encima del gráfico exportado, sin mover nada en pantalla.
export function exportChart(chartRef, format, filename, kpiItems) {
  const chart = chartRef.current
  if (!chart) return
  const src = chart.canvas
  const dpr = chart.currentDevicePixelRatio || window.devicePixelRatio || 1

  if (format === 'png') {
    const c = buildExportCanvas(src, null, kpiItems, dpr)
    c.toBlob(b => triggerDownload(b, `${filename}.png`), 'image/png')

  } else if (format === 'jpeg') {
    const c = buildExportCanvas(src, '#ffffff', kpiItems, dpr)
    c.toBlob(b => triggerDownload(b, `${filename}.jpg`), 'image/jpeg', 0.95)

  } else if (format === 'tiff') {
    const c   = buildExportCanvas(src, null, kpiItems, dpr)
    const buf = encodeTiff(c)
    triggerDownload(new Blob([buf], { type: 'image/tiff' }), `${filename}.tiff`)

  } else if (format === 'svg') {
    const c    = buildExportCanvas(src, null, kpiItems, dpr)
    const png  = c.toDataURL('image/png')
    const svg  = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"
     width="${c.width}" height="${c.height}" viewBox="0 0 ${c.width} ${c.height}">
  <image xlink:href="${png}" x="0" y="0" width="${c.width}" height="${c.height}"/>
</svg>`
    triggerDownload(new Blob([svg], { type: 'image/svg+xml' }), `${filename}.svg`)
  }
}
