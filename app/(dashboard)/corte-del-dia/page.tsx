export const dynamic = 'force-dynamic'

import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { redirect } from 'next/navigation'
import { todayMx, esViernesMk, inicioSemanaMk } from '@/lib/timezone'
import {
  debeHacerCorte,
  esReceptorFinal,
  concentradorDeSucursal,
  receptoresValidosPara,
  snapshotParcialIncremental,
  parcialesParaConsolidar,
  efectivoPropioResiduoSemana,
  cortesPendientesPorSucursal,
  desgloseExtraDelDia,
  cortePendienteDe,
  netoBancaConcentradoraSemana,
  cortesSemanaDetalleParaUser,
} from '@/lib/cortes'
import { CorteDelDiaView } from '@/components/cortes/CorteDelDiaView'
import { PendientesCortesSection } from '@/components/cortes/PendientesCortesSection'

/**
 * /corte-del-dia — pantalla única por rol.
 *   • COBRADOR/COORD/GERENTE/GZ: panel para abrir+entregar parciales del día
 *   • MESA_CONTROL (concentradora): panel con parciales recibidos + consolidar
 *   • DG/DC/SA (receptor final): timeline + consolidados a confirmar
 *
 * Todos ven el timeline del día de su sucursal. DG/DC/SA ven el timeline
 * de TODAS las sucursales.
 */
export default async function CorteDelDiaPage() {
  const session = await getSession()
  if (!session?.user) redirect('/login')
  const { id: userId, rol, companyId, branchId, name: userNombre } = session.user

  const fecha = todayMx()
  const esReceptor = esReceptorFinal(rol)
  const hacesCorte = debeHacerCorte(rol)

  if (!esReceptor && !hacesCorte) {
    redirect('/dashboard')
  }

  // ── WAVE 1: queries sin dependencias cruzadas → todo en paralelo ────
  // Antes esta sección tenía ~15 awaits en serie con pgbouncer
  // (connection_limit bajo) y se sentía por 2-3s. Al paralelizar, el
  // tiempo total colapsa al de la query más lenta. Cada closure puede
  // hacer sus propios awaits internos si necesita encadenar.
  const haceDosSemanas = new Date(fecha.getTime() - 14 * 24 * 60 * 60 * 1000)
  const [
    branchRow,
    parcialesPropios,
    consolidadosPropios,
    concentradora,
    receptoresValidos,
    snapIncremental,
    branchMarcadaComoConcentradora,
    parcialesEntregadosRecibidos,
    consolidadosPendientesConfirmar,
    cortesHistoricos,
    sucursalIdsParaTimeline,
    desgloseDelDia,
    pendientesCortes,
    pend,
    cashSemana,
    cortesSemanaDetalle,
    cobranzaEnVivo,
  ] = await Promise.all([
    branchId
      ? prisma.branch.findUnique({ where: { id: branchId }, select: { nombre: true } })
      : Promise.resolve(null),
    // Parciales propios del día (hacesCorte).
    hacesCorte
      ? prisma.corte.findMany({
          where: { userId, fecha, tipo: 'PARCIAL' },
          orderBy: { numeroCorte: 'asc' },
          include: { receptor: { select: { id: true, nombre: true, rol: true } } },
        })
      : Promise.resolve([]),
    // Consolidados propios (hoy + colgados en ABIERTO/RECHAZADO de días
    // pasados, necesarios para que la concentradora pueda re-entregar).
    hacesCorte
      ? prisma.corte.findMany({
          where: {
            userId,
            tipo: 'CONSOLIDADO',
            OR: [
              { fecha },
              { estado: { in: ['ABIERTO', 'RECHAZADO'] } },
            ],
          },
          orderBy: [{ fecha: 'desc' }, { numeroCorte: 'asc' }],
          include: {
            receptor:         { select: { id: true, nombre: true, rol: true } },
            consolidadoHijos: { select: { id: true, numeroCorte: true, totalAEntregar: true, user: { select: { nombre: true } } } },
          },
        })
      : Promise.resolve([]),
    hacesCorte && branchId ? concentradorDeSucursal(prisma, branchId) : Promise.resolve(null),
    hacesCorte ? receptoresValidosPara(prisma, { id: userId, branchId, companyId }) : Promise.resolve([]),
    hacesCorte && branchId
      ? snapshotParcialIncremental(prisma, userId, fecha)
      : Promise.resolve({ efectivo: 0, tarjeta: 0, transferencia: 0, recibidoDeOtros: 0 }),
    // ¿Está esta user marcada como concentrador de alguna sucursal?
    // Se corre SIEMPRE en paralelo — la lógica derivada compara contra
    // `concentradora` en el bloque de abajo.
    prisma.branch.findFirst({
      where:  { companyId: companyId!, concentradorUserId: userId, activa: true },
      select: { id: true },
    }),
    // Parciales ENTREGADOS que me dirigieron (acepto como concentradora).
    // No filtramos por fecha — un coord puede entregar hoy un corte de ayer.
    hacesCorte
      ? prisma.corte.findMany({
          where: { receptorId: userId, tipo: 'PARCIAL', estado: 'ENTREGADO' },
          orderBy: { entregadoAt: 'asc' },
          include: { user: { select: { id: true, nombre: true, rol: true } } },
        })
      : Promise.resolve([]),
    // Consolidados pendientes que yo (DG/DC/SA) debo confirmar.
    esReceptor
      ? prisma.corte.findMany({
          where: {
            receptorId: userId,
            companyId:  companyId!,
            tipo:       { in: ['CONSOLIDADO', 'PARCIAL'] },
            estado:     'ENTREGADO',
          },
          orderBy: { entregadoAt: 'asc' },
          include: {
            user:   { select: { id: true, nombre: true, rol: true } },
            branch: { select: { id: true, nombre: true } },
            consolidadoHijos: {
              select: {
                id: true, numeroCorte: true, totalAEntregar: true,
                user: { select: { nombre: true } },
              },
            },
          },
        })
      : Promise.resolve([]),
    // Histórico 14 días. DG/DC/SA ven toda la empresa; el resto solo lo
    // suyo (como dueño o como receptor).
    prisma.corte.findMany({
      where: {
        companyId: companyId!,
        fecha: { gte: haceDosSemanas, lt: fecha },
        ...(esReceptor ? {} : { OR: [{ userId }, { receptorId: userId }] }),
      },
      orderBy: [{ fecha: 'desc' }, { numeroCorte: 'asc' }],
      take: 300,
      include: {
        user:     { select: { id: true, nombre: true } },
        receptor: { select: { id: true, nombre: true } },
      },
    }),
    // Lista de sucursales para el timeline del día (DG/DC/SA todas).
    esReceptor
      ? prisma.branch.findMany({ where: { companyId: companyId! }, select: { id: true } })
      : Promise.resolve(branchId ? [{ id: branchId }] : []),
    hacesCorte
      ? desgloseExtraDelDia(prisma, userId, fecha)
      : Promise.resolve({ transferPendiente: 0, transferPendienteCount: 0, comisionApertura: 0, comisionAperturaCount: 0, seguroApertura: 0, seguroAperturaCount: 0 }),
    esReceptor ? cortesPendientesPorSucursal(prisma, companyId!) : Promise.resolve([]),
    hacesCorte ? cortePendienteDe(prisma, { id: userId, rol }) : Promise.resolve(null),
    hacesCorte
      ? prisma.cashRegister.findMany({
          where: { cobradorId: userId, fecha: { gte: inicioSemanaMk(fecha), lte: fecha } },
          select: { fecha: true, cobradoEfectivo: true, cobradoTarjeta: true, cobradoTransferencia: true },
          orderBy: { fecha: 'asc' },
        })
      : Promise.resolve([]),
    cortesSemanaDetalleParaUser(
      prisma,
      { id: userId, rol, branchId, zonaBranchIds: session.user.zonaBranchIds as string[] | null | undefined },
      companyId!,
      fecha,
    ),
    (esReceptor || rol === 'MESA_CONTROL')
      ? prisma.cashRegister.findMany({
          where: { fecha, branch: { companyId: companyId! } },
          select: {
            cobradoEfectivo:      true,
            cobradoTarjeta:       true,
            cobradoTransferencia: true,
            cobrador: { select: { id: true, nombre: true, rol: true, activo: true } },
            branch:   { select: { id: true, nombre: true } },
          },
          orderBy: [{ branch: { nombre: 'asc' } }, { cobrador: { nombre: 'asc' } }],
        })
      : Promise.resolve([]),
  ])

  const branchNombre = branchRow?.nombre ?? '—'

  // esConcentradora respeta DOS formas: ser concentrador de la sucursal
  // propia (coord/gerente de la rama) o estar marcada como concentradora
  // en Branch.concentradorUserId de CUALQUIER sucursal (típico de
  // MESA_CONTROL como Carol — no tiene branchId propio pero concentra
  // Tenancingo II).
  const esConcentradoraDeOtraSucursal =
    concentradora?.id !== userId ? branchMarcadaComoConcentradora : null
  const esConcentradora = concentradora?.id === userId || !!esConcentradoraDeOtraSucursal
  const sinConcentradora = !concentradora && !esConcentradoraDeOtraSucursal

  // ── Detalle de cada parcial propio: qué Payments (cliente+monto+método)
  //    cayeron dentro de la ventana de ese parcial, y qué parciales de
  //    OTROS coords acepté entre un parcial y el siguiente (que es el
  //    origen de "Recibido $X"). Permite expandir cada card para auditar.
  //
  // La ventana del PRIMER parcial del día empieza en el inicio del día
  // (no `null`) — si no, agarraba TODOS los pagos históricos del
  // cobrador y mostraba 3,969 cobros en el desglose.
  const inicioDelDiaMx = fecha  // todayMx() ya devuelve 00:00 CDMX
  const parcialesDetalle = await Promise.all(parcialesPropios.map(async (p, idx) => {
    const limiteInferior = idx > 0 ? parcialesPropios[idx - 1].createdAt : inicioDelDiaMx
    const ventana = {
      gt:  limiteInferior,
      lte: p.createdAt,
    }
    const [pagosClientes, parcialesIngesta] = await Promise.all([
      prisma.payment.findMany({
        where: {
          cobradorId: userId,
          canceledAt: null,
          fechaHora:  ventana,
        },
        include: {
          client:   { select: { nombreCompleto: true } },
          schedule: { select: { numeroPago: true } },
        },
        orderBy: { fechaHora: 'asc' },
      }),
      prisma.corte.findMany({
        where: {
          receptorId: userId,
          tipo:       'PARCIAL',
          estado:     'ACEPTADO',
          userId:     { not: userId },
          aceptadoAt: ventana,
        },
        include: { user: { select: { nombre: true } } },
        orderBy: { aceptadoAt: 'asc' },
      }),
    ])
    return {
      corteId: p.id,
      pagosClientes: pagosClientes.map((pay) => ({
        id:         pay.id,
        clienteNombre: pay.client.nombreCompleto,
        monto:         Number(pay.monto),
        metodoPago:    pay.metodoPago,
        numeroPago:    pay.schedule?.numeroPago ?? null,
        fechaHora:     pay.fechaHora.toISOString(),
      })),
      parcialesIngesta: parcialesIngesta.map((pr) => ({
        id:            pr.id,
        numeroCorte:   pr.numeroCorte,
        total:         Number(pr.totalAEntregar),
        userNombre:    pr.user.nombre,
        aceptadoAt:    pr.aceptadoAt?.toISOString() ?? null,
      })),
    }
  }))

  // ── WAVE 2: queries que dependen de esConcentradora/sinConcentradora
  //    (derivadas de wave 1) + timeline del día que necesita la lista
  //    de sucursales ya resuelta. Se corren en paralelo entre sí.
  const puedeConsolidarResiduo = (esConcentradora || sinConcentradora) && hacesCorte
  const inicioSem = inicioSemanaMk(fecha)
  const branchIdsTimeline = sucursalIdsParaTimeline.map((b) => b.id)
  const [
    parcialesParaMiConsolidado,
    efectivoPropioSemana,
    netoBanca,
    parcialesRecibidosSemana,
    cortesTimeline,
  ] = await Promise.all([
    puedeConsolidarResiduo
      ? parcialesParaConsolidar(prisma, userId, fecha)
      : Promise.resolve([]),
    puedeConsolidarResiduo
      ? efectivoPropioResiduoSemana(prisma, userId, fecha)
      : Promise.resolve({ efectivo: 0, tarjeta: 0, transferencia: 0, desde: fecha }),
    esConcentradora && hacesCorte
      ? netoBancaConcentradoraSemana(prisma, userId, fecha)
      : Promise.resolve(null),
    hacesCorte && (esConcentradora || sinConcentradora)
      ? prisma.corte.findMany({
          where: {
            receptorId: userId,
            tipo:       'PARCIAL',
            estado:     'ACEPTADO',
            fecha:      { gte: inicioSem, lte: fecha },
          },
          select: { fecha: true, montoAceptado: true },
        })
      : Promise.resolve([]),
    branchIdsTimeline.length > 0
      ? prisma.corte.findMany({
          where: { branchId: { in: branchIdsTimeline }, fecha },
          orderBy: [{ branchId: 'asc' }, { tipo: 'asc' }, { numeroCorte: 'asc' }],
          include: {
            user:     { select: { id: true, nombre: true, rol: true } },
            receptor: { select: { id: true, nombre: true, rol: true } },
            branch:   { select: { id: true, nombre: true } },
          },
        })
      : Promise.resolve([]),
  ])

  const semanalSinCerrar = pend?.tipo === 'SEMANAL_SIN_CERRAR'

  const diasMap = new Map<string, { efectivo: number; tarjeta: number; transferencia: number; recibidoDeOtros: number }>()
  for (const r of cashSemana) {
    const key = r.fecha.toISOString().slice(0, 10)
    const prev = diasMap.get(key) ?? { efectivo: 0, tarjeta: 0, transferencia: 0, recibidoDeOtros: 0 }
    prev.efectivo      += Number(r.cobradoEfectivo)
    prev.tarjeta       += Number(r.cobradoTarjeta)
    prev.transferencia += Number(r.cobradoTransferencia)
    diasMap.set(key, prev)
  }
  for (const p of parcialesRecibidosSemana) {
    const key = p.fecha.toISOString().slice(0, 10)
    const prev = diasMap.get(key) ?? { efectivo: 0, tarjeta: 0, transferencia: 0, recibidoDeOtros: 0 }
    prev.recibidoDeOtros += Number(p.montoAceptado ?? 0)
    diasMap.set(key, prev)
  }
  const cobranzaSemanalPropia = Array.from(diasMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([fechaKey, v]) => ({
      fecha: fechaKey,
      ...v,
      total: v.efectivo + v.tarjeta + v.transferencia + v.recibidoDeOtros,
    }))

  // cobranzaEnVivo ya se cargó en wave 1; aquí solo lo normalizamos.
  const cobranzaEnVivoRows = cobranzaEnVivo
    .filter((r) => r.cobrador?.activo)
    .map((r) => {
      const efectivo      = Number(r.cobradoEfectivo)
      const tarjeta       = Number(r.cobradoTarjeta)
      const transferencia = Number(r.cobradoTransferencia)
      return {
        cobradorId:     r.cobrador.id,
        cobradorNombre: r.cobrador.nombre,
        cobradorRol:    r.cobrador.rol,
        branchId:       r.branch.id,
        branchNombre:   r.branch.nombre,
        efectivo,
        tarjeta,
        transferencia,
        total:          efectivo + tarjeta + transferencia,
      }
    })
    .filter((r) => r.total > 0)

  return (
    <>
      <CorteDelDiaView
        userId={userId}
        userNombre={userNombre}
        userRol={rol}
        branchNombre={branchNombre}
        esConcentradora={esConcentradora}
        sinConcentradora={sinConcentradora}
        concentradora={concentradora}
        parcialesPropios={JSON.parse(JSON.stringify(parcialesPropios))}
        parcialesDetalle={parcialesDetalle}
        consolidadosPropios={JSON.parse(JSON.stringify(consolidadosPropios))}
        parcialesEntregadosRecibidos={JSON.parse(JSON.stringify(parcialesEntregadosRecibidos))}
        parcialesParaConsolidar={parcialesParaMiConsolidado}
        consolidadosPendientesConfirmar={JSON.parse(JSON.stringify(consolidadosPendientesConfirmar))}
        receptoresValidos={receptoresValidos}
        snapIncremental={snapIncremental}
        cortesTimeline={JSON.parse(JSON.stringify(cortesTimeline))}
        cortesHistoricos={JSON.parse(JSON.stringify(cortesHistoricos))}
        esViernes={esViernesMk(fecha)}
        efectivoPropioSemana={JSON.parse(JSON.stringify(efectivoPropioSemana))}
        desgloseDelDia={JSON.parse(JSON.stringify(desgloseDelDia))}
        semanalSinCerrar={semanalSinCerrar}
        cobranzaEnVivo={cobranzaEnVivoRows}
        cobranzaSemanalPropia={cobranzaSemanalPropia}
        netoBanca={netoBanca ? JSON.parse(JSON.stringify(netoBanca)) : null}
        cortesSemanaDetalle={JSON.parse(JSON.stringify(cortesSemanaDetalle))}
      />
      {esReceptor && (
        <div className="px-6 pb-6">
          <PendientesCortesSection sucursales={JSON.parse(JSON.stringify(pendientesCortes))} />
        </div>
      )}
    </>
  )
}
