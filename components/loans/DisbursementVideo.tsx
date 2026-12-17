'use client'

import { useState, useRef, useEffect, useCallback } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { useToast } from '@/components/ui/use-toast'
import { cloudinaryVideoUrl } from '@/lib/cloudinary-video'
import {
  Video, Loader2, MapPin, CheckCircle, AlertTriangle, RefreshCw, X,
  Play, Square, PlayCircle, Info, SwitchCamera, Users, ExternalLink,
} from 'lucide-react'

interface DisbursementVideoProps {
  loanId: string
  /** Si el préstamo YA tiene video aprobado, se muestra en modo view. */
  videoUrl: string | null
  fotoUrl: string | null   // fallback legacy si solo hay foto
  lat: number | null
  lng: number | null
  videoAt: string | null   // desembolsoVideoSubidoAt ISO
  fotoAt: string | null
  /** Si es DG/DC/MC/SUPER_ADMIN o dueños no autorizados, se ve solo. */
  readOnly?: boolean
  /** Estado del loan — solo IN_ACTIVATION o ACTIVE (legacy sin video) permiten grabar. */
  estadoLoan: string
  /**
   * Info del grupo si el prestamo es SOLIDARIO. Se usa para:
   * - Coord: mostrar "video del grupo" en el header + guion grupal.
   * - No coord: NO renderizar el flujo, mostrar en su lugar un mensaje
   *   apuntando a la coord (unico lugar donde se graba y activa).
   */
  grupoInfo?: {
    nombre: string
    esCoord: boolean
    coordLoanId: string | null
    coordCliente: string | null
    /** Video de la coord (si ya se grabó) para mostrarlo aqui tambien. */
    coordVideoUrl?: string | null
    coordVideoAt?: string | null
  } | null
}

type Fase = 'idle' | 'preparando' | 'listo' | 'grabando' | 'preview' | 'subiendo' | 'rechazado'
type CameraFacing = 'environment' | 'user'

interface SesionDesembolso {
  palabraDelDia: string
  guion: string
  expiraEnMs: number
  iniciadaAt: string
  prestamo: { clienteNombre: string; capital: number }
}

interface ValidacionCheck {
  ok: boolean
  detalle: string
}

interface ValidacionResp {
  aprobado: boolean
  videoUrl: string
  validacion: {
    checks: {
      nombre: ValidacionCheck
      fecha: ValidacionCheck
      monto: ValidacionCheck
      palabraDelDia: ValidacionCheck
      dineroVisible: ValidacionCheck
    }
  }
  razones?: string[]
  message?: string
}

// Duracion maxima y bitrate elegidos para que el video quepa dentro
// del limite de 4.5 MB de Vercel serverless functions. Con
// videoBitsPerSecond=600_000 + audioBitsPerSecond=48_000, un video
// de 20s pesa aprox 1.6 MB — margen amplio para variaciones de la
// escena. Si Vercel algun dia levanta el limite o se migra a
// signed upload directo a Cloudinary, se puede subir la calidad.
const MAX_DURACION_SEG = 20
const VIDEO_BITS_PER_SECOND = 600_000
const AUDIO_BITS_PER_SECOND = 48_000

export function DisbursementVideo({
  loanId,
  videoUrl,
  fotoUrl,
  lat,
  lng,
  videoAt,
  fotoAt,
  readOnly = false,
  estadoLoan,
  grupoInfo = null,
}: DisbursementVideoProps) {
  const esGrupalNoCoord = grupoInfo && !grupoInfo.esCoord
  const esGrupalCoord   = grupoInfo && grupoInfo.esCoord
  const router = useRouter()
  const { toast } = useToast()

  const [fase, setFase] = useState<Fase>('idle')
  const [sesion, setSesion] = useState<SesionDesembolso | null>(null)
  const [tiempoRestanteSesion, setTiempoRestanteSesion] = useState(0)   // ms
  const [duracionGrabacion, setDuracionGrabacion] = useState(0)         // s
  const [videoBlob, setVideoBlob] = useState<Blob | null>(null)
  const [previewUrl, setPreviewUrl] = useState<string | null>(null)
  const [gpsCoords, setGpsCoords] = useState<{ lat: number; lng: number } | null>(null)
  const [rechazo, setRechazo] = useState<ValidacionResp | null>(null)
  // Por defecto camara trasera — es lo que sirve para enfocar el
  // dinero y al cliente al mismo tiempo. El coordinador puede
  // voltear a la frontal si le acomoda mejor (p.ej. selfie con
  // cliente al lado).
  const [cameraFacing, setCameraFacing] = useState<CameraFacing>('environment')
  const [volteandoCamara, setVolteandoCamara] = useState(false)

  const streamRef       = useRef<MediaStream | null>(null)
  const recorderRef     = useRef<MediaRecorder | null>(null)
  const chunksRef       = useRef<Blob[]>([])
  const videoElRef      = useRef<HTMLVideoElement | null>(null)
  const grabacionTickRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Countdown de sesión (5 min). Empieza cuando `sesion` se setea.
  useEffect(() => {
    if (!sesion) { setTiempoRestanteSesion(0); return }
    const iniciada = new Date(sesion.iniciadaAt).getTime()
    const iv = setInterval(() => {
      const restante = Math.max(0, iniciada + sesion.expiraEnMs - Date.now())
      setTiempoRestanteSesion(restante)
      if (restante === 0) clearInterval(iv)
    }, 500)
    return () => clearInterval(iv)
  }, [sesion])

  // Limpia stream/preview al desmontar
  useEffect(() => () => cleanupStream(), [])

  function cleanupStream() {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    if (previewUrl) URL.revokeObjectURL(previewUrl)
    if (grabacionTickRef.current) clearInterval(grabacionTickRef.current)
  }

  // ── VIEW: ya hay video aprobado ─────────────────────────────────────
  if (videoUrl) {
    return (
      <Card className="glass-hover-card">
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Video className="h-4 w-4 text-primary-600" />
            Evidencia de desembolso (video)
            <span className="ml-auto flex items-center gap-1 text-xs text-emerald-600 font-normal">
              <CheckCircle className="h-3.5 w-3.5" />
              Verificado automáticamente
            </span>
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <video
            src={cloudinaryVideoUrl(videoUrl)}
            controls
            playsInline
            className="w-full rounded-lg bg-black max-h-96"
          />
          <div className="text-xs text-muted-foreground flex items-center gap-4 flex-wrap">
            {videoAt && <span>Grabado: {new Date(videoAt).toLocaleString('es-MX')}</span>}
            {lat !== null && lng !== null && (
              <a
                href={`https://www.google.com/maps?q=${lat},${lng}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 hover:underline text-primary-600"
              >
                <MapPin className="h-3 w-3" />
                Ver ubicación
              </a>
            )}
          </div>
        </CardContent>
      </Card>
    )
  }

  // ── VIEW: solo hay foto (legacy) ───────────────────────────────────
  if (fotoUrl && !videoUrl) {
    return (
      <Card className="glass-hover-card">
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <PlayCircle className="h-4 w-4 text-primary-600" />
            Evidencia de desembolso (foto — sistema anterior)
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <img src={fotoUrl} alt="Foto de desembolso" className="w-full rounded-lg max-h-96 object-contain bg-black/5" />
          <p className="text-[11px] text-muted-foreground flex items-start gap-1">
            <Info className="h-3 w-3 mt-0.5 shrink-0" />
            Este crédito se activó con el sistema anterior de foto. Los créditos nuevos usan video con validación automática.
          </p>
          <div className="text-xs text-muted-foreground flex items-center gap-4 flex-wrap">
            {fotoAt && <span>Foto: {new Date(fotoAt).toLocaleString('es-MX')}</span>}
            {lat !== null && lng !== null && (
              <a
                href={`https://www.google.com/maps?q=${lat},${lng}`}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-center gap-1 hover:underline text-primary-600"
              >
                <MapPin className="h-3 w-3" />
                Ver ubicación
              </a>
            )}
          </div>
        </CardContent>
      </Card>
    )
  }

  // ── VIEW: integrante NO-coord de un grupo solidario ───────────────
  // No renderiza el flujo de grabacion — la activacion se hace desde el
  // perfil de la coordinadora. Si la coord ya subio el video, lo
  // mostramos aqui como evidencia (misma video URL) para que la
  // integrante y su cobrador puedan verlo.
  if (esGrupalNoCoord) {
    const cVideo = grupoInfo!.coordVideoUrl
    const cVideoAt = grupoInfo!.coordVideoAt
    return (
      <Card className="glass-hover-card">
        <CardHeader className="pb-3">
          <CardTitle className="text-base flex items-center gap-2">
            <Users className="h-4 w-4 text-primary-600" />
            {cVideo ? 'Evidencia de desembolso grupal (video)' : 'Activación grupal — coordinadora'}
            {cVideo && (
              <span className="ml-auto flex items-center gap-1 text-xs text-emerald-600 font-normal">
                <CheckCircle className="h-3.5 w-3.5" />
                Verificado
              </span>
            )}
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          {cVideo ? (
            <>
              <video src={cloudinaryVideoUrl(cVideo)} controls playsInline className="w-full rounded-lg bg-black max-h-96" />
              <div className="text-xs text-muted-foreground flex items-center gap-4 flex-wrap">
                {cVideoAt && <span>Grabado: {new Date(cVideoAt).toLocaleString('es-MX')}</span>}
                <span>
                  Grupo: <strong>{grupoInfo!.nombre}</strong>
                  {grupoInfo!.coordCliente && ` — Coord: ${grupoInfo!.coordCliente}`}
                </span>
              </div>
            </>
          ) : (
            <div className="rounded-lg bg-primary-50 border border-primary-200 p-4 text-sm text-primary-900">
              <p className="mb-2">
                Este préstamo forma parte del grupo solidario <strong>{grupoInfo!.nombre}</strong> y
                se activa junto con las demás integrantes.
              </p>
              <p className="mb-3">
                La coordinadora graba <strong>un solo video</strong> con todas las integrantes juntas.
                Cuando ese video se apruebe, este préstamo también quedará activo automáticamente.
              </p>
              {grupoInfo!.coordLoanId && (
                <Link
                  href={`/prestamos/${grupoInfo!.coordLoanId}`}
                  className="inline-flex items-center gap-1 text-primary-600 hover:underline font-medium"
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  Ir al perfil de la coordinadora
                  {grupoInfo!.coordCliente && ` (${grupoInfo!.coordCliente})`}
                </Link>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    )
  }

  // ── Sin evidencia ──────────────────────────────────────────────────
  // Read-only + sin evidencia → nada.
  if (readOnly) return null

  // Solo permitir grabar si loan está en un estado apto.
  const estadoApto = estadoLoan === 'IN_ACTIVATION' || estadoLoan === 'ACTIVE'
  if (!estadoApto) return null

  // ── Handlers ────────────────────────────────────────────────────────
  // Helper que pide la camara con un facingMode dado. Se usa en
  // iniciarSesion (arranque) y en voltearCamara (toggle). En mobile
  // los navegadores respetan facingMode; en desktop puede ignorarlo
  // si solo hay una camara — lo tratamos como un no-op amistoso.
  async function pedirStream(facing: CameraFacing): Promise<MediaStream> {
    // Resolucion moderada — 640x480 alcanza para que Claude Vision
    // detecte el dinero sin generar archivos gigantes. En movil
    // muchas veces el navegador ignora estos hints y da mas
    // resolucion; el bitrate del MediaRecorder es el que realmente
    // caps el tamano final.
    return navigator.mediaDevices.getUserMedia({
      video: {
        facingMode: facing,
        width:  { ideal: 640 },
        height: { ideal: 480 },
      },
      audio: true,
    })
  }

  async function iniciarSesion() {
    setRechazo(null)
    setFase('preparando')
    try {
      // 1. Pedir permisos (cámara + micrófono + GPS) primero. Si el
      //    usuario niega alguno, no gastamos una sesión en el server.
      const stream = await pedirStream(cameraFacing)
      streamRef.current = stream

      const coords = await new Promise<GeolocationPosition | null>((res) => {
        if (!navigator.geolocation) return res(null)
        navigator.geolocation.getCurrentPosition(
          (p) => res(p),
          () => res(null),
          { enableHighAccuracy: true, timeout: 10000 },
        )
      })
      if (coords) setGpsCoords({ lat: coords.coords.latitude, lng: coords.coords.longitude })

      // 2. Iniciar sesión en el server
      const r = await fetch(`/api/loans/${loanId}/desembolso/iniciar-sesion`, { method: 'POST' })
      const data = await r.json()
      if (!r.ok) throw new Error(data.error ?? 'No se pudo iniciar sesión')
      setSesion(data as SesionDesembolso)

      // 3. Enganchar el stream al <video> preview. NO arrancamos la
      //    grabacion todavia — pasamos a fase 'listo' para que el
      //    usuario pueda voltear la camara si lo necesita antes de
      //    presionar "Grabar ahora".
      if (videoElRef.current) {
        videoElRef.current.srcObject = stream
        videoElRef.current.muted = true
        await videoElRef.current.play().catch(() => {})
      }
      setFase('listo')
    } catch (err) {
      cleanupStream()
      setFase('idle')
      toast({
        title: 'No se pudo acceder a la cámara',
        description: err instanceof Error ? err.message : 'Concede permisos de cámara, micrófono y ubicación.',
        variant: 'destructive',
      })
    }
  }

  // Voltea la camara entre trasera y frontal. Solo permitido antes de
  // que el MediaRecorder haya empezado (fase 'listo'). Si el
  // dispositivo no tiene la camara opuesta, `getUserMedia` va a
  // fallar y avisamos con un toast — el stream anterior se
  // reestablece.
  async function voltearCamara() {
    if (fase !== 'listo') return
    if (volteandoCamara) return
    const streamPrev = streamRef.current
    const facingActual = cameraFacing
    const facingNext: CameraFacing = facingActual === 'environment' ? 'user' : 'environment'
    setVolteandoCamara(true)
    try {
      // CRITICO para mobile: el OS de Android/iOS solo permite UN
      // stream de camara activo a la vez. Si pedimos la nueva camara
      // ANTES de liberar la actual, getUserMedia falla con "Could not
      // start video source". Por eso: detach + stop tracks + pequeño
      // delay para que el OS termine de liberar el hardware, y
      // recien despues pedimos la opuesta.
      if (videoElRef.current) {
        videoElRef.current.srcObject = null
      }
      streamPrev?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
      // 300ms suele bastar; en algunos Samsung viejos se necesita mas.
      await new Promise((res) => setTimeout(res, 300))

      const nuevo = await pedirStream(facingNext)
      streamRef.current = nuevo
      if (videoElRef.current) {
        videoElRef.current.srcObject = nuevo
        videoElRef.current.muted = true
        await videoElRef.current.play().catch(() => {})
      }
      setCameraFacing(facingNext)
    } catch (err) {
      // La nueva camara fallo (probable: dispositivo con una sola
      // camara, o el OS aun no libera el hardware). Intentamos
      // reabrir la original para no dejar al usuario sin video.
      let recuperado = false
      try {
        const restaurado = await pedirStream(facingActual)
        streamRef.current = restaurado
        if (videoElRef.current) {
          videoElRef.current.srcObject = restaurado
          videoElRef.current.muted = true
          await videoElRef.current.play().catch(() => {})
        }
        recuperado = true
      } catch { /* si tampoco se pudo, el usuario debe reiniciar */ }
      toast({
        title: 'No se pudo voltear la cámara',
        description: recuperado
          ? 'Este dispositivo parece tener solo una cámara. Se restauró la actual — sigue grabando.'
          : `${err instanceof Error ? err.message : 'Error desconocido'}. Cancela y vuelve a iniciar la grabación.`,
        variant: 'destructive',
      })
    } finally {
      setVolteandoCamara(false)
    }
  }

  function arrancarGrabacion(stream: MediaStream) {
    chunksRef.current = []
    setDuracionGrabacion(0)

    // Elegir mime type compatible con el navegador; Safari iOS necesita mp4.
    const mimeTypes = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4']
    const mime = mimeTypes.find((m) => MediaRecorder.isTypeSupported(m)) ?? ''
    // Bitrates bajos para caber en el limite de 4.5 MB de Vercel.
    // Si el navegador no respeta estos hints (raro), igual el video
    // se comprime con los ajustes de codec del mime elegido.
    const recorderOpts: MediaRecorderOptions = {
      videoBitsPerSecond: VIDEO_BITS_PER_SECOND,
      audioBitsPerSecond: AUDIO_BITS_PER_SECOND,
    }
    if (mime) recorderOpts.mimeType = mime
    const recorder = new MediaRecorder(stream, recorderOpts)
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunksRef.current.push(e.data)
    }
    recorder.onstop = () => {
      const type = recorder.mimeType || 'video/webm'
      const blob = new Blob(chunksRef.current, { type })
      setVideoBlob(blob)
      const url = URL.createObjectURL(blob)
      setPreviewUrl(url)
      // Cortar el stream — ya se puede liberar la cámara.
      streamRef.current?.getTracks().forEach((t) => t.stop())
      streamRef.current = null
      setFase('preview')
    }
    recorderRef.current = recorder
    recorder.start()
    setFase('grabando')

    // Timer para mostrar duración + auto-stop a los 25s.
    grabacionTickRef.current = setInterval(() => {
      setDuracionGrabacion((prev) => {
        const next = prev + 1
        if (next >= MAX_DURACION_SEG) {
          detenerGrabacion()
        }
        return next
      })
    }, 1000)
  }

  function detenerGrabacion() {
    if (grabacionTickRef.current) {
      clearInterval(grabacionTickRef.current)
      grabacionTickRef.current = null
    }
    recorderRef.current?.stop()
  }

  function descartarPreview() {
    if (previewUrl) URL.revokeObjectURL(previewUrl)
    // Si venimos de 'listo' (todavia con stream vivo) o de 'preview'
    // (el stream ya se corto en recorder.onstop) igual llamamos a
    // cleanupStream — es idempotente y libera la camara si sigue
    // abierta.
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    setPreviewUrl(null)
    setVideoBlob(null)
    setSesion(null)
    setFase('idle')
  }

  async function subir() {
    if (!videoBlob) return
    setFase('subiendo')
    try {
      // 1. Pedir firma para subir directo a Cloudinary. Asi evitamos
      //    el limite de 4.5MB de Vercel serverless functions — el
      //    binario grande no pasa por nuestro backend.
      const sigRes = await fetch(`/api/loans/${loanId}/desembolso/signature`, { method: 'POST' })
      if (!sigRes.ok) {
        const err = await sigRes.json().catch(() => ({}))
        throw new Error(err.error ?? 'No se pudo firmar el upload')
      }
      const sig = await sigRes.json() as {
        cloudName: string; apiKey: string; timestamp: number;
        folder: string; publicId: string; signature: string;
      }

      // 2. Subir directo a Cloudinary. El binario ya no toca Vercel.
      const cloudForm = new FormData()
      const ext = videoBlob.type.includes('mp4') ? 'mp4' : 'webm'
      cloudForm.append('file', new File([videoBlob], `desembolso-${loanId}.${ext}`, { type: videoBlob.type }))
      cloudForm.append('api_key',   sig.apiKey)
      cloudForm.append('timestamp', String(sig.timestamp))
      cloudForm.append('folder',    sig.folder)
      cloudForm.append('public_id', sig.publicId)
      cloudForm.append('signature', sig.signature)

      const cloudRes = await fetch(
        `https://api.cloudinary.com/v1_1/${sig.cloudName}/video/upload`,
        { method: 'POST', body: cloudForm },
      )
      if (!cloudRes.ok) {
        const err = await cloudRes.json().catch(() => ({}))
        throw new Error(err.error?.message ?? `Cloudinary rechazó el video (${cloudRes.status})`)
      }
      const cloudData = await cloudRes.json() as { secure_url: string; public_id: string }

      // 3. Llamar al backend con la URL para que corra la validacion.
      //    Solo va JSON pequeno — no hay riesgo de 413.
      const r = await fetch(`/api/loans/${loanId}/desembolso/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoUrl: cloudData.secure_url,
          publicId: cloudData.public_id,
          lat: gpsCoords?.lat ?? null,
          lng: gpsCoords?.lng ?? null,
        }),
      })

      const contentType = r.headers.get('content-type') ?? ''
      if (!contentType.includes('application/json')) {
        const texto = await r.text().catch(() => '')
        throw new Error(texto.slice(0, 200) || `Error ${r.status}`)
      }

      const data: ValidacionResp & { error?: string; debug?: string } = await r.json()
      if (!r.ok && !data?.validacion) {
        // Si el server incluyo 'debug', lo pegamos al mensaje asi el
        // coord ve el motivo tecnico y puede reportarlo a soporte en
        // lugar de que quede oculto en logs de Vercel.
        const detalle = data?.debug ? ` [${data.debug}]` : ''
        throw new Error((data?.error ?? 'Error al validar el video') + detalle)
      }

      if (data.aprobado) {
        toast({
          title: '✅ Desembolso aprobado',
          description: 'El préstamo quedó activo. Se generó el calendario de pagos.',
        })
        cleanupStream()
        router.refresh()
      } else {
        setRechazo(data)
        setFase('rechazado')
      }
    } catch (err) {
      toast({
        title: 'Error al subir el video',
        description: err instanceof Error ? err.message : 'Revisa tu conexión y reintenta.',
        variant: 'destructive',
      })
      setFase('preview') // vuelve al preview para reintentar upload
    }
  }

  const mmSs = (ms: number) => {
    const total = Math.ceil(ms / 1000)
    const m = Math.floor(total / 60)
    const s = total % 60
    return `${m}:${s.toString().padStart(2, '0')}`
  }

  // ── RENDER ─────────────────────────────────────────────────────────
  return (
    <Card className="glass-hover-card">
      <CardHeader className="pb-3">
        <CardTitle className="text-base flex items-center gap-2">
          {esGrupalCoord
            ? <Users className="h-4 w-4 text-primary-600" />
            : <Video className="h-4 w-4 text-primary-600" />}
          {esGrupalCoord ? 'Video de desembolso grupal' : 'Video de desembolso'}
          <span className="text-xs font-normal text-muted-foreground">
            (evidencia con validación automática)
          </span>
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">

        {fase === 'idle' && (
          <div className="space-y-3">
            {esGrupalCoord ? (
              <div className="rounded-lg bg-primary-50 border border-primary-200 p-3 text-sm text-primary-900 space-y-2">
                <p className="font-semibold">Video del grupo <span className="font-bold">{grupoInfo!.nombre}</span></p>
                <p>
                  Junta a <strong>TODAS las integrantes</strong> frente a la cámara y graben un
                  solo video diciendo el guion (nombre del grupo, fecha, total prestado y palabra del día).
                </p>
                <p className="text-primary-800">
                  📸 <strong>Cada integrante debe tener billetes en la mano visibles a la cámara</strong> —
                  el sistema verifica que todas las mujeres del grupo aparezcan con dinero.
                </p>
                <p className="text-xs text-primary-700">
                  🔊 En calle con ruido el audio se distorsiona — no pasa nada, solo procura que se escuche
                  claramente la <strong>palabra del día</strong> al final. Con eso basta si el resto se pierde.
                </p>
                <p className="text-xs text-primary-700">
                  Al aprobar, <strong>todos los préstamos del grupo</strong> quedan activos automáticamente.
                </p>
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">
                El cliente va a grabar un video corto diciendo su nombre, la fecha, el monto y una palabra
                del día que se genera al iniciar. El sistema valida todo automáticamente antes de activar el préstamo.
              </p>
            )}
            <Button onClick={iniciarSesion} size="lg">
              <Video className="h-4 w-4 mr-2" />
              Iniciar grabación
            </Button>
            <p className="text-[11px] text-muted-foreground flex items-start gap-1">
              <Info className="h-3 w-3 mt-0.5 shrink-0" />
              Se van a pedir permisos de cámara, micrófono y ubicación. Concédelos todos.
            </p>

            {/* Excepción del 2026-09-22 — sube video pre-grabado ayer
                offline (sin pasar por IA). El botón se auto-esconde
                pasando la fecha, el server tambien lo rechaza. */}
            <BypassManualBloque loanId={loanId} onDone={() => router.refresh()} />
          </div>
        )}

        {fase === 'preparando' && (
          <div className="flex items-center gap-2 py-4">
            <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            <span className="text-sm text-muted-foreground">Preparando cámara y generando palabra del día...</span>
          </div>
        )}

        {(fase === 'listo' || fase === 'grabando' || (fase === 'preview' && sesion)) && sesion && (
          <div className="space-y-3">
            {/* Guion + palabra del día */}
            <div className="rounded-xl bg-primary-50 border border-primary-200 p-3">
              <div className="flex items-center justify-between gap-2 mb-2">
                <p className="text-xs font-semibold uppercase tracking-widest text-primary-700">
                  Guion — que el cliente diga esto:
                </p>
                <span className="text-xs text-primary-700 font-mono">
                  Sesión: {mmSs(tiempoRestanteSesion)}
                </span>
              </div>
              <p className="text-sm text-primary-900 leading-relaxed">"{sesion.guion}"</p>
              <div className="mt-2 pt-2 border-t border-primary-200 flex items-center justify-between">
                <span className="text-xs text-primary-700">Palabra del día:</span>
                <span className="font-mono text-base font-bold text-primary-900 tracking-wider">
                  {sesion.palabraDelDia}
                </span>
              </div>
            </div>

            {/* Video preview / grabación en vivo */}
            <div className="relative">
              <video
                ref={videoElRef}
                autoPlay
                playsInline
                muted={fase === 'listo' || fase === 'grabando'}
                controls={fase === 'preview'}
                src={fase === 'preview' && previewUrl ? previewUrl : undefined}
                className="w-full rounded-lg bg-black max-h-96"
              />
              {fase === 'grabando' && (
                <div className="absolute top-2 left-2 flex items-center gap-1.5 bg-red-500 text-white text-xs font-bold px-2 py-1 rounded-full animate-pulse">
                  <span className="h-1.5 w-1.5 bg-white rounded-full" />
                  REC {duracionGrabacion}s / {MAX_DURACION_SEG}s
                </div>
              )}
              {fase === 'listo' && (
                <button
                  type="button"
                  onClick={voltearCamara}
                  disabled={volteandoCamara}
                  className="absolute top-2 right-2 flex items-center gap-1.5 bg-black/60 hover:bg-black/80 text-white text-xs font-medium px-2.5 py-1.5 rounded-full disabled:opacity-50"
                  title={cameraFacing === 'environment' ? 'Cambiar a cámara frontal' : 'Cambiar a cámara trasera'}
                >
                  {volteandoCamara
                    ? <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    : <SwitchCamera className="h-3.5 w-3.5" />}
                  {cameraFacing === 'environment' ? 'Frontal' : 'Trasera'}
                </button>
              )}
            </div>

            {fase === 'listo' && (
              <div className="flex gap-2 flex-wrap">
                <Button
                  onClick={() => streamRef.current && arrancarGrabacion(streamRef.current)}
                  size="lg"
                  className="flex-1"
                >
                  <Video className="h-4 w-4 mr-2" />
                  Grabar ahora
                </Button>
                <Button onClick={descartarPreview} variant="outline" size="lg">
                  <X className="h-4 w-4 mr-2" />
                  Cancelar
                </Button>
              </div>
            )}
            {fase === 'grabando' && (
              <div className="flex gap-2">
                <Button onClick={detenerGrabacion} variant="destructive" size="lg" className="flex-1">
                  <Square className="h-4 w-4 mr-2" />
                  Detener grabación
                </Button>
              </div>
            )}
            {fase === 'preview' && (
              <div className="flex gap-2 flex-wrap">
                <Button onClick={subir} size="lg" className="flex-1">
                  <CheckCircle className="h-4 w-4 mr-2" />
                  Enviar para validar
                </Button>
                <Button onClick={descartarPreview} variant="outline" size="lg">
                  <X className="h-4 w-4 mr-2" />
                  Descartar y regrabar
                </Button>
              </div>
            )}
          </div>
        )}

        {fase === 'subiendo' && (
          <div className="flex items-center gap-2 py-6 justify-center">
            <Loader2 className="h-6 w-6 animate-spin text-primary-600" />
            <div>
              <p className="text-sm font-medium">Subiendo y validando video...</p>
              <p className="text-xs text-muted-foreground">Whisper transcribe el audio y Claude Vision revisa los frames. Puede tardar 15-30 segundos.</p>
            </div>
          </div>
        )}

        {fase === 'rechazado' && rechazo && (
          <div className="space-y-3">
            <div className="rounded-xl bg-red-50 border border-red-200 p-4">
              <div className="flex items-center gap-2 mb-2">
                <AlertTriangle className="h-5 w-5 text-red-600" />
                <p className="font-semibold text-red-900">Video rechazado — algunos checks no pasaron</p>
              </div>
              <ul className="space-y-1 text-sm text-red-800 mt-2">
                {rechazo.razones?.map((r, i) => (
                  <li key={i} className="flex items-start gap-1.5">
                    <span className="text-red-500 mt-0.5">•</span>
                    <span>{r}</span>
                  </li>
                ))}
              </ul>
            </div>

            {/* Detalle de cada check */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {Object.entries(rechazo.validacion.checks).map(([nombre, check]) => (
                <div
                  key={nombre}
                  className={`text-xs p-2 rounded border ${
                    check.ok
                      ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
                      : 'bg-red-50 border-red-200 text-red-900'
                  }`}
                >
                  <div className="flex items-center gap-1.5">
                    {check.ok
                      ? <CheckCircle className="h-3.5 w-3.5 shrink-0" />
                      : <X className="h-3.5 w-3.5 shrink-0" />}
                    <span className="font-semibold capitalize">{nombre}</span>
                  </div>
                  <p className="mt-1 text-[11px]">{check.detalle}</p>
                </div>
              ))}
            </div>

            <Button onClick={() => { setRechazo(null); iniciarSesion() }} size="lg" className="w-full">
              <RefreshCw className="h-4 w-4 mr-2" />
              Regrabar con palabra del día nueva
            </Button>
          </div>
        )}
      </CardContent>
    </Card>
  )
}


// ─────────────────────────────────────────────────────────────────────
// Bloque de excepcion del 2026-09-22 — permite subir un video
// pre-grabado offline y activar el prestamo sin pasar por Whisper /
// Vision. Se auto-esconde despues del deadline. El server tambien
// valida el deadline como backstop, asi que si alguien deja abierta
// la pagina, no puede abusar del bypass despues del corte.
// ─────────────────────────────────────────────────────────────────────
const BYPASS_MANUAL_EXPIRA_MS = new Date('2026-09-23T06:00:00Z').getTime()

function BypassManualBloque({ loanId, onDone }: { loanId: string; onDone: () => void }) {
  const { toast } = useToast()
  const [subiendo, setSubiendo] = useState(false)
  const [archivo, setArchivo] = useState<File | null>(null)

  // Guarda el timestamp de "vigente hasta" — el componente se re-monta
  // en cada navegacion. No hace falta hook exotico, un check simple
  // al render alcanza.
  if (Date.now() > BYPASS_MANUAL_EXPIRA_MS) return null

  async function subir() {
    if (!archivo) return
    setSubiendo(true)
    try {
      // 1. Pedir firma con flag manual — el server valida el deadline
      //    y devuelve una firma valida solo si estamos dentro del corte.
      const sigRes = await fetch(`/api/loans/${loanId}/desembolso/signature`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ manual: true }),
      })
      if (!sigRes.ok) {
        const err = await sigRes.json().catch(() => ({}))
        throw new Error(err.error ?? 'No se pudo firmar el upload')
      }
      const sig = await sigRes.json() as {
        cloudName: string; apiKey: string; timestamp: number;
        folder: string; publicId: string; signature: string;
      }

      // 2. Subida directa a Cloudinary — como el flujo normal.
      const cloudForm = new FormData()
      cloudForm.append('file', archivo)
      cloudForm.append('api_key',   sig.apiKey)
      cloudForm.append('timestamp', String(sig.timestamp))
      cloudForm.append('folder',    sig.folder)
      cloudForm.append('public_id', sig.publicId)
      cloudForm.append('signature', sig.signature)
      const cloudRes = await fetch(
        `https://api.cloudinary.com/v1_1/${sig.cloudName}/video/upload`,
        { method: 'POST', body: cloudForm },
      )
      if (!cloudRes.ok) {
        const err = await cloudRes.json().catch(() => ({}))
        throw new Error(err.error?.message ?? `Cloudinary rechazó el video (${cloudRes.status})`)
      }
      const cloudData = await cloudRes.json() as { secure_url: string; public_id: string }

      // 3. Llamar al upload en modo manual — activa sin IA.
      const r = await fetch(`/api/loans/${loanId}/desembolso/upload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          videoUrl: cloudData.secure_url,
          publicId: cloudData.public_id,
          manual: true,
        }),
      })
      const data = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(data?.error ?? `Error al activar (${r.status})`)

      toast({
        title: '✅ Préstamo activado (excepción del día)',
        description: 'El video se guardó sin validación automática. Auditoría queda registrada.',
      })
      onDone()
    } catch (err) {
      toast({
        title: 'Error subiendo video pre-grabado',
        description: err instanceof Error ? err.message : 'Error desconocido',
        variant: 'destructive',
      })
    } finally {
      setSubiendo(false)
    }
  }

  return (
    <div className="mt-4 rounded-lg border border-amber-300 bg-amber-50 p-3 space-y-2">
      <div className="flex items-start gap-2">
        <AlertTriangle className="h-4 w-4 text-amber-700 mt-0.5 shrink-0" />
        <div className="text-xs text-amber-900">
          <p className="font-semibold mb-1">Excepción del día — subir video pre-grabado</p>
          <p>
            Ayer el sistema de IA falló y algunos desembolsos se grabaron offline. Solo por hoy
            (hasta media noche) puedes subir esos videos aquí sin validación automática. El
            préstamo se activa directo y queda auditado con tu nombre.
          </p>
        </div>
      </div>
      <div className="flex items-center gap-2 flex-wrap">
        <input
          type="file"
          accept="video/*"
          onChange={(e) => setArchivo(e.target.files?.[0] ?? null)}
          disabled={subiendo}
          className="text-xs flex-1 min-w-0"
        />
        <Button
          onClick={subir}
          disabled={!archivo || subiendo}
          size="sm"
          variant="outline"
          className="border-amber-400 text-amber-900 hover:bg-amber-100"
        >
          {subiendo
            ? <><Loader2 className="h-3.5 w-3.5 mr-1 animate-spin" /> Subiendo</>
            : <>Subir y activar</>}
        </Button>
      </div>
    </div>
  )
}
