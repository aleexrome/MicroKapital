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

  const branchRow = branchId
    ? await prisma.branch.findUnique({ where: { id: branchId }, select: { nombre: true } })
    : null
  const branchNombre = branchRow?.nombre ?? '—'

  // ── Datos del user (COORD/CONC/GERENTE) ─────────────────────────────
  const [parcialesPropios, consolidadosPropios, concentradora, receptoresValidos, snapIncremental] = await Promise.all([
    // Lectura solo por userId — no requiere branchId. Las concentradoras
    // tipo MESA_CONTROL (Carol) no tienen branchId propio porque son
    // rol empresa; antes el check "hacesCorte && branchId" bloqueaba
    // esta lectura y dejaba a Carol sin ver sus consolidados fantasma
    // colgados del viernes, imposibles de entregar desde la UI.
    hacesCorte
      ? prisma.corte.findMany({
          where: { userId, fecha, tipo: 'PARCIAL' },
          orderBy: { numeroCorte: 'asc' },
          include: {
            receptor: { select: { id: true, nombre: true, rol: true } },
          },
        })
      : Promise.resolve([]),
    hacesCorte
      ? prisma.corte.findMany({
          where: {
            userId,
            tipo: 'CONSOLIDADO',
            // Hoy + consolidados colgados de días pasados en estado
            // ABIERTO o RECHAZADO (necesarios para que la concentradora
            // pueda entregar o re-entregar los que la bloquean, aunque
            // sean del viernes pasado y no de hoy).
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
    // receptoresValidosPara ya maneja el caso MESA_CONTROL sin branchId
    // (busca si el user es concentrador de alguna sucursal activa).
    hacesCorte
      ? receptoresValidosPara(prisma, { id: userId, branchId, companyId })
      : Promise.resolve([]),
    hacesCorte && branchId ? snapshotParcialIncremental(prisma, userId, fecha) : Promise.resolve({ efectivo: 0, tarjeta: 0, transferencia: 0, recibidoDeOtros: 0 }),
  ])

  // esConcentradora respeta DOS formas: ser concentrador de la sucursal
  // propia (coord/gerente de la rama) o estar marcada como concentradora
  // en Branch.concentradorUserId de CUALQUIER sucursal (típico de
  // MESA_CONTROL como Carol en Tenancingo II, que no tiene branchId
  // propio porque es rol empresa). Sin este fallback, el panel no le
  // mostraba 'Parciales por aceptar' aunque los cortes le llegaban.
  const esConcentradoraDeOtraSucursal = concentradora?.id !== userId
    ? await prisma.branch.findFirst({
        where:  { companyId: companyId!, concentradorUserId: userId, activa: true },
        select: { id: true },
      })
    : null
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

  // ── Si soy concentradora/coord-sin-concentradora: parciales a consolidar ─
  const parcialesParaMiConsolidado = (esConcentradora || sinConcentradora) && hacesCorte
    ? await parcialesParaConsolidar(prisma, userId, fecha)
    : []

  // ── Si soy concentradora: efectivo propio no registrado esta semana
  //    (se registra automáticamente al Iniciar Consolidado el viernes).
  const efectivoPropioSemana = (esConcentradora || sinConcentradora) && hacesCorte
    ? await efectivoPropioResiduoSemana(prisma, userId, fecha)
    : { efectivo: 0, tarjeta: 0, transferencia: 0, desde: fecha }

  // ── Neto Banca de la semana — fuente de verdad del consolidado.
  //    Lo que efectivamente debe entregar a Dirección es:
  //      Σ Cortes físico + Σ Adicional − Σ Desembolsos − Σ Retiros.
  //    Mismo cálculo que la vista Banca.
  const netoBanca = esConcentradora && hacesCorte
    ? await netoBancaConcentradoraSemana(prisma, userId, fecha)
    : null

  // ── Parciales ENTREGADOS que me dirigieron (acepto como concentradora) ─
  // No filtramos por fecha: un coord puede entregar hoy un corte de un
  // día de operación anterior (por ejemplo, el cron le abrió ayer un
  // parcial a las 18:00 pero recién hoy pudo entregarlo). Lo que importa
  // para la concentradora es el estado ENTREGADO, no la fecha del día
  // de operación.
  const parcialesEntregadosRecibidos = hacesCorte
    ? await prisma.corte.findMany({
        where: {
          receptorId: userId,
          tipo:       'PARCIAL',
          estado:     'ENTREGADO',
        },
        orderBy: { entregadoAt: 'asc' },
        include: {
          user: { select: { id: true, nombre: true, rol: true } },
        },
      })
    : []

  // ── Consolidados ENTREGADOS dirigidos a mí (confirmo como DG/DC/SA) ─
  // Para DG/DC/SA: incluye los CONSOLIDADOS entregados a ellos (flujo
  // normal del concentrador) Y los PARCIALES entregados directo
  // (sucursales sin concentradorUserId, donde el coord entrega al
  // receptor final sin pasar por un consolidado intermedio). Antes solo
  // tipo=CONSOLIDADO, por eso los parciales directos como el de Diana
  // Elizabeth Ayala a Ixmel quedaban en limbo sin forma de aceptarse.
  const consolidadosPendientesConfirmar = esReceptor
    ? await prisma.corte.findMany({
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
    : []

  // ── Histórico: cortes de los últimos 14 días (sin incluir hoy) ───
  // Para DG/DC/SA (receptores finales con alcance empresa) mostramos
  // los cortes de TODA la empresa — no solo donde él es dueño/receptor.
  // Esto permite al Director de Sistemas ver los montos de ayer/antier
  // aunque no haya participado en la cadena.
  const haceDosSemanas = new Date(fecha.getTime() - 14 * 24 * 60 * 60 * 1000)
  const cortesHistoricos = await prisma.corte.findMany({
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
  })

  // ── Timeline por sucursal (para DG/DC/SA ve todas; coord/conc ve la suya) ─
  const sucursalIdsParaTimeline = esReceptor
    ? (await prisma.branch.findMany({ where: { companyId: companyId! }, select: { id: true } })).map((b) => b.id)
    : branchId ? [branchId] : []

  const cortesTimeline = sucursalIdsParaTimeline.length > 0
    ? await prisma.corte.findMany({
        where: {
          branchId: { in: sucursalIdsParaTimeline },
          fecha,
        },
        orderBy: [{ branchId: 'asc' }, { tipo: 'asc' }, { numeroCorte: 'asc' }],
        include: {
          user:     { select: { id: true, nombre: true, rol: true } },
          receptor: { select: { id: true, nombre: true, rol: true } },
          branch:   { select: { id: true, nombre: true } },
        },
      })
    : []

  // Desglose extra del día del user actual (transferencias no verificadas
  // + comisiones y seguros de apertura cobrados). Se muestra en el
  // resumen del día del propio coord/concentradora como vista detallada
  // de "qué más entró a mi caja aparte de las cuotas". No cambia la
  // contabilidad del corte — solo visibilidad.
  const desgloseDelDia = hacesCorte
    ? await desgloseExtraDelDia(prisma, userId, fecha)
    : { transferPendiente: 0, transferPendienteCount: 0, comisionApertura: 0, comisionAperturaCount: 0, seguroApertura: 0, seguroAperturaCount: 0 }

  // Radar "Pendientes de corte" — solo roles del último eslabón de la
  // cadena de cortes (DG/DC/SA). MESA_CONTROL NO lo ve: en operación
  // no es su rol vigilar el cierre de corte, aunque tenga alcance
  // empresa en otros reportes.
  const puedeVerPendientesEmpresa = esReceptor
  const pendientesCortes = puedeVerPendientesEmpresa
    ? await cortesPendientesPorSucursal(prisma, companyId!)
    : []

  // Flag "la semana pasada no cerraste parcial" — el layout ya habrá
  // redirigido al user aquí; mostramos banner llamativo en la vista.
  const pend = hacesCorte
    ? await cortePendienteDe(prisma, { id: userId, rol })
    : null
  const semanalSinCerrar = pend?.tipo === 'SEMANAL_SIN_CERRAR'

  // ── Mi cobranza semanal (sáb → hoy) para quien hace corte ────────────
  // Lee CashRegister del user propio desde el inicio de la semana MK
  // hasta hoy, día por día. Muestra el acumulado "en vivo" sin esperar
  // al cierre del viernes. Para una concentradora/coord-sin-concentradora
  // se complementa con lo que llevan RECIBIDO de otros coord en la
  // semana (parciales ACEPTADOS cuya receptorId = userId).
  const inicioSem = inicioSemanaMk(fecha)
  const cashSemana = hacesCorte
    ? await prisma.cashRegister.findMany({
        where: {
          cobradorId: userId,
          fecha:      { gte: inicioSem, lte: fecha },
        },
        select: {
          fecha:                true,
          cobradoEfectivo:      true,
          cobradoTarjeta:       true,
          cobradoTransferencia: true,
        },
        orderBy: { fecha: 'asc' },
      })
    : []
  const parcialesRecibidosSemana = hacesCorte && (esConcentradora || sinConcentradora)
    ? await prisma.corte.findMany({
        where: {
          receptorId: userId,
          tipo:       'PARCIAL',
          estado:     'ACEPTADO',
          fecha:      { gte: inicioSem, lte: fecha },
        },
        select: { fecha: true, montoAceptado: true },
      })
    : []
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

  // ── Cortes del día — semana actual (sáb→vie), mismo cálculo que /banca ─
  // Fuente Payments filtrados por sucursal del COBRADOR. Incluye los 7
  // días (sáb/dom también) y el total cuadra exacto con el banner "Cortes
  // (físico)" de /banca. Reemplaza el resumen día-por-día viejo que solo
  // leía CashRegister propio y no cuadraba cuando había más coords.
  const cortesSemanaDetalle = await cortesSemanaDetalleParaUser(
    prisma,
    { id: userId, rol, branchId, zonaBranchIds: session.user.zonaBranchIds as string[] | null | undefined },
    companyId!,
    fecha,
  )

  // ── Cobranza en tiempo real (DG/DC/SA + MC) ──────────────────────────
  // Snapshot del CashRegister del día agrupado por cobrador y sucursal.
  // Se actualiza con cada pago (upsert increment en el flujo de /api/payments
  // y /mora/cobrar) — refleja lo cobrado AL MOMENTO, aunque todavía no se
  // haya entregado el parcial. Útil para que Dirección vea el pulso del
  // día sin esperar al cierre.
  const puedeVerCobranzaVivo = esReceptor || rol === 'MESA_CONTROL'
  const cobranzaEnVivo = puedeVerCobranzaVivo
    ? await prisma.cashRegister.findMany({
        where: {
          fecha,
          branch: { companyId: companyId! },
        },
        select: {
          cobradoEfectivo:      true,
          cobradoTarjeta:       true,
          cobradoTransferencia: true,
          cobrador: { select: { id: true, nombre: true, rol: true, activo: true } },
          branch:   { select: { id: true, nombre: true } },
        },
        orderBy: [{ branch: { nombre: 'asc' } }, { cobrador: { nombre: 'asc' } }],
      })
    : []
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
      {puedeVerPendientesEmpresa && (
        <div className="px-6 pb-6">
          <PendientesCortesSection sucursales={JSON.parse(JSON.stringify(pendientesCortes))} />
        </div>
      )}
    </>
  )
}
