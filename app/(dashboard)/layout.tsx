import { redirect } from 'next/navigation'
import { headers } from 'next/headers'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { DashboardShell } from '@/components/dashboard/DashboardShell'
import { Toaster } from '@/components/ui/toaster'
import { checkLicense } from '@/lib/license-check'
import { arqueoPendienteDe } from '@/lib/arqueos'
import { cortePendienteDe }  from '@/lib/cortes'
import type { BranchTreeData } from '@/types/tree'

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode
}) {
  // PERF_LOG=true loguea tiempo total de render por ruta del dashboard.
  // Vemos en Vercel logs si una ruta particular es la lenta (vs. ser
  // problema general de latencia red / pool).
  const perfLog = process.env.PERF_LOG === 'true'
  const startedAt = perfLog ? Date.now() : 0
  const perfPath  = perfLog ? (headers().get('x-pathname') ?? '?') : ''

  const session = await getSession()
  if (!session?.user) redirect('/login')

  const { rol, companyId, branchId, id: userId } = session.user

  if (rol === 'SUPER_ADMIN') redirect('/sys-mnt-9x7k/panel')
  if (rol === 'CLIENTE')     redirect('/mi-cuenta')

  if (companyId) {
    const licenseResult = await checkLicense(companyId)
    if (!licenseResult.allowed) redirect('/licencia-suspendida')
  }

  // ── Pre-fetch TODO en paralelo (arqueo/corte pendiente + sidebar data)
  // Antes esto corría en 6-8 awaits secuenciales (arqueo, corte, company,
  // branch, treeData, extras del user). En el camino feliz ningún
  // pendiente dispara redirect — el precio por disparar los "extras"
  // juntos es mínimo y gana ~500ms-1s por render.
  //
  // Try/catch por bloque: una query lenta/rota no debe romper el layout
  // entero. Si arqueo o corte fallan, dejamos al user entrar; si tree
  // falla, no se pinta el árbol pero el resto sigue.
  const isDirectorEarly = rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL' || rol === 'MESA_CONTROL'
  const isGerenteEarly  = rol === 'GERENTE_ZONAL' || rol === 'GERENTE'
  const isCoordinadorEarly = rol === 'COORDINADOR' || rol === 'COBRADOR'

  const [
    arqueoPendienteRes,
    cortePendienteRes,
    companyRes,
    branchRes,
    userExtrasRes,
  ] = await Promise.all([
    arqueoPendienteDe(prisma, userId).catch((e) => {
      console.error('[DashboardLayout] arqueoPendienteDe falló:', e)
      return null
    }),
    cortePendienteDe(prisma, { id: userId, rol }).catch((e) => {
      console.error('[DashboardLayout] cortePendienteDe falló:', e)
      return null
    }),
    companyId
      ? prisma.company.findUnique({ where: { id: companyId }, select: { nombre: true } }).catch(() => null)
      : Promise.resolve(null),
    branchId
      ? prisma.branch.findUnique({ where: { id: branchId }, select: { nombre: true } }).catch(() => null)
      : Promise.resolve(null),
    // Trae en una sola query lo que antes eran 2 user.findUnique
    // separados (zonaBranchIds + bancaViewerBranchId + fotoPerfilUrl).
    prisma.user
      .findUnique({
        where: { id: userId },
        select: { zonaBranchIds: true, bancaViewerBranchId: true, fotoPerfilUrl: true },
      })
      .catch(() => null),
  ])

  const pendienteId = arqueoPendienteRes?.id ?? null
  if (pendienteId) {
    redirect(`/arqueo/pendiente/${pendienteId}`)
  }

  const cortePendienteId   = cortePendienteRes?.id ?? null
  const cortePendienteTipo = cortePendienteRes?.tipo ?? null
  if (cortePendienteId) {
    const pathname = headers().get('x-pathname') ?? ''
    // SEMANAL_SIN_CERRAR: el user cobró la semana pasada pero nunca
    // abrió un parcial. No hay corteId concreto — lo mandamos a
    // /corte-del-dia para que inicie uno y lo entregue a su concentradora.
    if (cortePendienteTipo === 'SEMANAL_SIN_CERRAR') {
      const esExenta = pathname === '/corte-del-dia' || pathname.startsWith('/corte-del-dia/') || pathname === '/caja' || pathname.startsWith('/caja/')
      if (!esExenta) {
        redirect('/corte-del-dia')
      }
    } else {
      const exentas = ['/caja', '/cortes/recibidos', '/corte-del-dia']
      const esExenta = exentas.some((p) => pathname === p || pathname.startsWith(p + '/'))
      if (!esExenta) {
        redirect(`/corte/pendiente/${cortePendienteId}`)
      }
    }
  }

  // Datos de empresa + sucursal + extras del user ya vienen del
  // Promise.all de arriba.
  const company = companyRes
  const branch = branchRes
  const isDirector = isDirectorEarly
  const isGerente  = isGerenteEarly
  const isCoordinador = isCoordinadorEarly

  // ── Fetch árbol de cartera ──────────────────────────────────────────────────
  let treeData: BranchTreeData[] = []

  try {
    if (isDirector || isGerente) {
      // Determinar rango de sucursales visibles
      let branchIds: string[] | undefined
      if (isDirector) {
        branchIds = undefined // ve todo
      } else if (rol === 'GERENTE_ZONAL' || rol === 'GERENTE') {
        // zonaBranchIds viene del fetch combinado de userExtrasRes.
        const z = Array.isArray(userExtrasRes?.zonaBranchIds) && userExtrasRes.zonaBranchIds.length > 0
          ? userExtrasRes.zonaBranchIds as string[]
          : null
        if (z) {
          branchIds = z
        } else if (branchId) {
          branchIds = [branchId]
        }
      }

      const [branches, loanCounts] = await Promise.all([
        prisma.branch.findMany({
          where: {
            companyId: companyId!,
            activa: true,
            ...(branchIds ? { id: { in: branchIds } } : {}),
          },
          select: { id: true, nombre: true },
          orderBy: { nombre: 'asc' },
        }),
        prisma.loan.groupBy({
          by: ['branchId', 'tipo'],
          where: {
            companyId: companyId!,
            estado: 'ACTIVE',
            ...(branchIds ? { branchId: { in: branchIds } } : {}),
          },
          _count: { _all: true },
        }),
      ])

      // Build map: branchId → tipo → count
      const countMap = new Map<string, Record<string, number>>()
      for (const row of loanCounts) {
        if (!row.branchId) continue
        if (!countMap.has(row.branchId)) countMap.set(row.branchId, {})
        countMap.get(row.branchId)![row.tipo] = row._count._all
      }

      treeData = branches.map((b) => ({
        id: b.id,
        nombre: b.nombre,
        counts: countMap.get(b.id) ?? {},
      }))
    } else if (isCoordinador) {
      // Coordinador/Cobrador: un solo nodo "virtual" con sus propios conteos
      const loanCounts = await prisma.loan.groupBy({
        by: ['tipo'],
        where: { companyId: companyId!, estado: 'ACTIVE', cobradorId: userId },
        _count: { _all: true },
      })

      const counts: Record<string, number> = {}
      for (const row of loanCounts) counts[row.tipo] = row._count._all

      // Single virtual branch using their own branchId (or 'mine')
      treeData = [{
        id: branchId ?? 'mine',
        nombre: branch?.nombre ?? 'Mi cartera',
        counts,
        ownOnly: true,
      }]
    }
  } catch (e) {
    console.error('[Layout] Error fetching tree data:', e)
    // Fail gracefully — app works without tree
    treeData = []
  }

  // Viewer de banca por sucursal + avatar: reutiliza el user.findUnique
  // combinado del Promise.all de arriba.
  const puedeVerBancaBase = rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL'
  const puedeVerBanca = puedeVerBancaBase || !!userExtrasRes?.bancaViewerBranchId
  const userFotoUrl = userExtrasRes?.fotoPerfilUrl ?? null

  if (perfLog) {
    console.log(`[PERF] layout ${perfPath} ${Date.now() - startedAt}ms`)
  }

  return (
    <>
      {/* Fondo estático rosa → azul sin pasar por morado.
          Antes había 5 blobs (pink + fuchsia + violet + sky + indigo) +
          canvas animado PlexusBackground. El cóctel se veía morado donde
          se mezclaban los colores y el canvas consumía GPU en cada
          frame al navegar. Se reemplazó por:
            • base lineal rosa-oscuro → slate neutro → azul-oscuro
              (slate en el medio evita que rosa + azul generen morado),
            • un solo blob rosa arriba-izquierda,
            • un solo blob azul abajo-derecha,
          suficientemente separados para no superponerse. 100% CSS,
          cero animación. Si se quiere restaurar el canvas o los blobs
          anteriores, revivir desde el histórico de git. */}
      <div aria-hidden className="pointer-events-none fixed inset-0 overflow-hidden print:hidden" style={{ zIndex: -20 }}>
        {/* Base: rose-900 (más claro que -950) + slate-900 neutro + sky-900.
            Blobs: pink-400 y sky-400 (más vivos que -500) al 70% de opacidad,
            más grandes (1000px) y asomando bien en pantalla para que el color
            se perciba sin ensuciar las glass-cards. */}
        <div className="absolute inset-0 bg-gradient-to-br from-rose-900 via-slate-900 to-sky-900" />
        <div className="absolute -top-60 -left-60 w-[1000px] h-[1000px] rounded-full bg-pink-400/70 blur-[160px]" />
        <div className="absolute -bottom-60 -right-60 w-[1000px] h-[1000px] rounded-full bg-sky-400/70 blur-[160px]" />
      </div>

      <DashboardShell
        userId={session.user.id}
        userRole={rol}
        userName={session.user.name ?? ''}
        userEmail={session.user.email ?? ''}
        userFotoUrl={userFotoUrl}
        companyName={company?.nombre ?? ''}
        branchName={branch?.nombre ?? ''}
        treeData={treeData}
        puedeVerBanca={puedeVerBanca}
      >
        {/* Banner persistente cuando hay corte pendiente y estamos en
            una ruta exenta (/caja, /cortes/recibidos o /corte-del-dia)
            — el user ya NO está bloqueado pero debe recordar cerrar
            el corte (o bajar el consolidado si es concentradora). */}
        {cortePendienteId && (
          <div className="sticky top-0 z-40 bg-fuchsia-600 text-white px-4 py-2 flex items-center justify-between gap-3 shadow-md">
            <p className="text-sm font-medium">
              ⚠️ {cortePendienteTipo === 'SEMANAL_SIN_CERRAR'
                    ? 'La semana pasada cobraste y no entregaste parcial. Ciérralo y entrégalo a tu concentradora.'
                    : 'Tienes un corte pendiente de entregar.'}
            </p>
            <a
              href={cortePendienteTipo === 'SEMANAL_SIN_CERRAR'
                ? '/corte-del-dia'
                : `/corte/pendiente/${cortePendienteId}`}
              className="rounded-md bg-white/20 hover:bg-white/30 px-3 py-1 text-xs font-semibold transition-colors whitespace-nowrap"
            >
              {cortePendienteTipo === 'SEMANAL_SIN_CERRAR'
                ? 'Ir a corte del día →'
                : 'Ir a cerrar corte →'}
            </a>
          </div>
        )}
        {children}
      </DashboardShell>
      <Toaster />
    </>
  )
}
