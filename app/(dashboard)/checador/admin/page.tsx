import { redirect } from 'next/navigation'
import { getSession } from '@/lib/session'
import { prisma } from '@/lib/prisma'
import { canVerChecadorAdmin, ROLES_CHECABLES } from '@/lib/checador'
import { todayMxYMD } from '@/lib/timezone'
import { ChecadorAdminClient } from '@/components/checador/ChecadorAdminClient'

export const dynamic = 'force-dynamic'

export default async function ChecadorAdminPage() {
  const session = await getSession()
  if (!session?.user) redirect('/login')
  if (!canVerChecadorAdmin(session.user.rol)) redirect('/checador')

  const { companyId } = session.user

  const branches = await prisma.branch.findMany({
    where: { companyId: companyId! },
    select: { id: true, nombre: true },
    orderBy: { nombre: 'asc' },
  })

  return (
    <ChecadorAdminClient
      branches={branches}
      rolesChecables={ROLES_CHECABLES as unknown as string[]}
      fechaInicial={todayMxYMD()}
    />
  )
}
