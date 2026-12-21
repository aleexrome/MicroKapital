import { redirect } from 'next/navigation'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { scopedLoanWhere, canVerifyTransfer, type AccessUser } from '@/lib/access'
import { TransferenciasView, type TransferRow } from '@/components/transferencias/TransferenciasView'

export default async function TransferenciasPage() {
  const session = await getSession()
  if (!session?.user) redirect('/login')

  const { rol, companyId } = session.user

  // Scope extra para DG/DC/SA cuando tienen permisoVerificarTransferBranchIds
  // como whitelist: solo mostramos transfers de esas sucursales en la lista.
  // Sin esto verían toda la empresa aunque no pudieran verificar nada
  // (`puedeVerificar` sería false en todas) — UX confusa.
  const esDireccion = rol === 'DIRECTOR_GENERAL' || rol === 'DIRECTOR_COMERCIAL' || rol === 'SUPER_ADMIN'
  const overrideBranchIds = session.user.permisoVerificarTransferBranchIds ?? []
  const direccionRestringida = esDireccion && overrideBranchIds.length > 0

  const payments = await prisma.payment.findMany({
    where: {
      metodoPago: 'TRANSFER',
      loan: {
        companyId: companyId!,
        AND: [scopedLoanWhere(session.user)],
        ...(direccionRestringida ? { branchId: { in: overrideBranchIds } } : {}),
      },
    },
    orderBy: [
      { statusTransferencia: 'asc' }, // PENDIENTE antes que VERIFICADO alfabéticamente
      { fechaHora: 'desc' },
    ],
    select: {
      id: true,
      monto: true,
      fechaHora: true,
      idTransferencia: true,
      statusTransferencia: true,
      verificadoAt: true,
      comprobanteFotoUrl: true,
      referenciaBanco: true,
      cobradorId: true,
      aclaracionSolicitadaAt: true,
      aclaracionNota: true,
      aclaracionRespuesta: true,
      aclaracionRespondidaAt: true,
      aclaracionSolicitadaPor: { select: { nombre: true } },
      cuentaDestino: { select: { banco: true, titular: true, clabe: true } },
      cobrador: { select: { nombre: true } },
      verificadoPor: { select: { nombre: true } },
      client: { select: { nombreCompleto: true } },
      loan: {
        select: {
          tipo: true,
          branchId: true,
          branch: { select: { id: true, nombre: true, verificacionCentralizada: true } },
        },
      },
    },
    take: 300,
  })

  const accessUser: AccessUser = {
    id: session.user.id,
    rol,
    branchId: session.user.branchId ?? null,
    zonaBranchIds: session.user.zonaBranchIds as string[] | null | undefined,
    permisoVerificarTransferBranchIds: session.user.permisoVerificarTransferBranchIds ?? null,
  }

  const rows: TransferRow[] = payments.map((p) => ({
    id: p.id,
    monto: p.monto.toString(),
    fechaHora: p.fechaHora.toISOString(),
    idTransferencia: p.idTransferencia,
    statusTransferencia: p.statusTransferencia,
    verificadoAt: p.verificadoAt ? p.verificadoAt.toISOString() : null,
    comprobanteFotoUrl: p.comprobanteFotoUrl,
    referenciaBanco: p.referenciaBanco,
    cuentaDestino: p.cuentaDestino,
    cobrador: p.cobrador,
    cobradorId: p.cobradorId,
    verificadoPor: p.verificadoPor,
    client: p.client,
    loan: { tipo: p.loan.tipo },
    // Permiso por fila: DG/DC/MC/SUPER_ADMIN pueden todas; GZ solo las
    // sucursales de su zona que NO son centralizadas.
    puedeVerificar: canVerifyTransfer(accessUser, p.loan.branch),
    sucursalNombre: p.loan.branch.nombre,
    aclaracionSolicitadaAt: p.aclaracionSolicitadaAt ? p.aclaracionSolicitadaAt.toISOString() : null,
    aclaracionNota: p.aclaracionNota,
    aclaracionRespuesta: p.aclaracionRespuesta,
    aclaracionRespondidaAt: p.aclaracionRespondidaAt ? p.aclaracionRespondidaAt.toISOString() : null,
    aclaracionSolicitadaPor: p.aclaracionSolicitadaPor,
  }))

  // Header "puedes verificar algo" — para el subtítulo. Alguien que ve
  // pero no puede verificar nada tiene un mensaje distinto.
  const puedeVerificarAlgo = rows.some((r) => r.puedeVerificar)

  return <TransferenciasView rows={rows} puedeVerificar={puedeVerificarAlgo} rol={rol} userId={session.user.id} />
}
