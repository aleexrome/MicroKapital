/**
 * Convierte una URL de video de Cloudinary a su forma transcodeada,
 * que es la que los navegadores pueden reproducir con mayor seguridad.
 *
 * Los videos de desembolso se suben desde teléfonos (iPhone / Android)
 * en el formato que grabe la cámara: iOS devuelve .mov (QuickTime) y
 * algunos Android devuelven .webm con códec que Chrome no reconoce,
 * o VP9 con audio Opus que Safari no decodifica. El resultado es que
 * en /desembolsos-video el <video> carga el thumb pero no reproduce.
 *
 * Fix: agregar las transformaciones `f_auto,q_auto` entre
 * `/video/upload/` y el resto del path. Cloudinary entrega un formato
 * compatible con el user-agent (MP4 H.264 para la mayoría) y comprime
 * sin pérdida visible.
 *
 * Es idempotente: si la URL ya trae alguna transformación, la deja
 * tal cual. Y si no es una URL de Cloudinary o no matchea el patrón
 * esperado, devuelve la URL original intacta.
 */
export function cloudinaryVideoUrl(url: string | null | undefined): string {
  if (!url) return ''
  // Patrón esperado: .../video/upload/vXXXX/microkapital/...
  // Si ya hay una transformación entre upload/ y la versión, respetamos.
  const marker = '/video/upload/'
  const idx = url.indexOf(marker)
  if (idx < 0) return url
  const afterUpload = url.slice(idx + marker.length)
  // Si lo que sigue a /upload/ NO es una versión v###### (es decir, ya
  // trae transformaciones), no insertamos de nuevo para no duplicarlas.
  if (!/^v\d+\//.test(afterUpload)) return url
  return url.slice(0, idx + marker.length) + 'f_auto,q_auto/' + afterUpload
}
