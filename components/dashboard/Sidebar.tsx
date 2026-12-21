'use client'

import { useState } from 'react'
import Link from 'next/link'
import { usePathname } from 'next/navigation'
import { logoutAction } from '@/app/actions/logout'
import { cn } from '@/lib/utils'
import { UserRole } from '@prisma/client'
import {
  LayoutDashboard,
  Users,
  CreditCard,
  CalendarDays,
  CalendarCheck,
  History,
  Wallet,
  Ticket,
  BarChart3,
  LogOut,
  Building2,
  ArrowLeftRight,
  Archive,
  Shield,
  FileText,
  ChevronDown,
  ChevronRight,
  Layers,
  UsersRound,
  Zap,
  Landmark,
  UserCheck,
  Navigation,
  CalendarClock,
  BriefcaseBusiness,
  ClipboardList,
  Video,
  Undo2,
  CheckCircle2,
  Fingerprint,
} from 'lucide-react'
import type { BranchTreeData } from '@/types/tree'
import { UserAvatarMenu } from '@/components/dashboard/UserAvatarMenu'

interface NavItem {
  href: string
  label: string
  icon: React.ReactNode
  roles: UserRole[]
}

const NAV_ITEMS: NavItem[] = [
  {
    href: '/dashboard',
    label: 'Dashboard',
    icon: <LayoutDashboard className="h-5 w-5" />,
    roles: ['GERENTE', 'COORDINADOR', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'GERENTE_ZONAL', 'MESA_CONTROL'],
  },
  {
    href: '/clientes',
    label: 'Cartera de Clientes',
    icon: <Users className="h-5 w-5" />,
    roles: ['GERENTE', 'COBRADOR', 'COORDINADOR', 'GERENTE_ZONAL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'MESA_CONTROL'],
  },
  {
    href: '/prestamos',
    label: 'Solicitudes',
    icon: <CreditCard className="h-5 w-5" />,
    roles: ['GERENTE', 'COBRADOR', 'COORDINADOR', 'GERENTE_ZONAL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'MESA_CONTROL'],
  },
  {
    href: '/mesa-control',
    label: 'Mesa de Control',
    icon: <ClipboardList className="h-5 w-5" />,
    roles: ['MESA_CONTROL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL'],
  },
  {
    href: '/desembolsos-video',
    label: 'Desembolsos con video',
    icon: <Video className="h-5 w-5" />,
    roles: ['MESA_CONTROL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL'],
  },
  {
    href: '/renovaciones',
    label: 'Renovaciones',
    icon: <Zap className="h-5 w-5" />,
    roles: ['MESA_CONTROL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'],
  },
  // 'Préstamos en limbo', 'Coordinadores bloqueados' y 'Aprobaciones' se
  // sacaron del sidebar: cada uno tiene su widget en el Dashboard con conteo
  // y CTA a la lista completa (/limbo, /coordinadores-bloqueados, /prestamos/
  // aprobaciones), y en la práctica el DG revisa todo desde /prestamos
  // (Solicitudes), no desde el sidebar. La entrada solo duplicaba accesos.
  // Las rutas siguen existiendo.
  {
    href: '/cobros/pactados',
    label: 'Pactados del día',
    icon: <CalendarCheck className="h-5 w-5" />,
    roles: ['COORDINADOR', 'COBRADOR', 'GERENTE', 'GERENTE_ZONAL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL'],
  },
  {
    href: '/cobros/agenda',
    label: 'Cobranza',
    icon: <CalendarDays className="h-5 w-5" />,
    roles: ['COORDINADOR', 'COBRADOR', 'GERENTE', 'GERENTE_ZONAL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL'],
  },
  {
    href: '/cobros/anticipada',
    label: 'Cobranza Anticipada',
    icon: <CalendarClock className="h-5 w-5" />,
    roles: ['COORDINADOR', 'COBRADOR', 'GERENTE', 'GERENTE_ZONAL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL'],
  },
  {
    href: '/rutas',
    label: 'Rutas',
    icon: <Navigation className="h-5 w-5" />,
    roles: ['COORDINADOR', 'COBRADOR', 'GERENTE', 'GERENTE_ZONAL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'],
  },
  {
    href: '/cobros/historial',
    label: 'Historial',
    icon: <History className="h-5 w-5" />,
    roles: ['COBRADOR', 'COORDINADOR', 'GERENTE', 'GERENTE_ZONAL'],
  },
  {
    // Checador de asistencia:
    // - Personal de campo (COORDINADOR / GERENTE_ZONAL / GERENTE):
    //   entra a /checador para checar entrada/salida.
    // - DG / DC / SA: /checador redirige a /checador/admin con el
    //   panel en tiempo real. Un solo item en el sidebar basta.
    href: '/checador',
    label: 'Checador',
    icon: <Fingerprint className="h-5 w-5" />,
    roles: ['COORDINADOR', 'GERENTE_ZONAL', 'GERENTE', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'],
  },
  {
    href: '/corte-del-dia',
    label: 'Corte del Día',
    icon: <Wallet className="h-5 w-5" />,
    roles: ['COBRADOR', 'COORDINADOR', 'GERENTE', 'GERENTE_ZONAL', 'MESA_CONTROL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'],
  },
  {
    href: '/tickets',
    label: 'Tickets',
    icon: <Ticket className="h-5 w-5" />,
    roles: ['COBRADOR', 'COORDINADOR', 'GERENTE', 'GERENTE_ZONAL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL'],
  },
  {
    href: '/transferencias',
    label: 'Transferencias',
    icon: <ArrowLeftRight className="h-5 w-5" />,
    roles: ['COORDINADOR', 'COBRADOR', 'GERENTE', 'GERENTE_ZONAL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'MESA_CONTROL', 'SUPER_ADMIN'],
  },
  {
    href: '/creditos-concluidos',
    label: 'Créditos Concluidos',
    icon: <Archive className="h-5 w-5" />,
    roles: ['GERENTE', 'COBRADOR', 'COORDINADOR', 'GERENTE_ZONAL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL'],
  },
  {
    href: '/reportes',
    label: 'Reportes',
    icon: <BarChart3 className="h-5 w-5" />,
    roles: ['COBRADOR', 'COORDINADOR', 'GERENTE', 'GERENTE_ZONAL', 'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'MESA_CONTROL'],
  },
  {
    href: '/banca',
    label: 'Banca',
    icon: <Landmark className="h-5 w-5" />,
    roles: ['DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL'],
  },
  {
    // Histórico de pagos APLICADOS — solo DG, DC y DS (SUPER_ADMIN).
    href: '/pagos-aplicados',
    label: 'Pagos aplicados',
    icon: <CheckCircle2 className="h-5 w-5" />,
    roles: ['DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'],
  },
  {
    // Histórico de pagos revertidos — solo DG, DC y DS (SUPER_ADMIN).
    href: '/pagos-revertidos',
    label: 'Pagos revertidos',
    icon: <Undo2 className="h-5 w-5" />,
    roles: ['DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'],
  },
  {
    // Arqueos sorpresivos — solo DG / DC / SA (DS = Alejandro con rol DG).
    // Los demás NO ven este botón: ellos reciben el arqueo, no lo lanzan.
    href: '/arqueos',
    label: 'Arqueos',
    icon: <ClipboardList className="h-5 w-5" />,
    roles: ['DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN'],
  },
  {
    href: '/recursos-humanos',
    label: 'Recursos Humanos',
    icon: <BriefcaseBusiness className="h-5 w-5" />,
    roles: ['DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL'],
  },
  {
    href: '/nomina',
    label: 'Nómina',
    icon: <Wallet className="h-5 w-5" />,
    roles: ['DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'SUPER_ADMIN', 'GERENTE_ZONAL', 'GERENTE', 'COORDINADOR', 'COBRADOR'],
  },
  {
    href: '/admin',
    label: 'Administración',
    icon: <Shield className="h-5 w-5" />,
    roles: ['SUPER_ADMIN'],
  },
  {
    href: '/admin/contratos-config',
    label: 'Folio y sede de contratos',
    icon: <FileText className="h-5 w-5" />,
    roles: ['SUPER_ADMIN', 'DIRECTOR_GENERAL'],
  },
  {
    // Admin: asignar concentrador del corte del día por sucursal.
    // Si alguien se da de baja o rota, desde aquí se cambia (sin
    // suplencias automáticas — así quedó con Dirección).
    href: '/admin/concentradores',
    label: 'Concentradores de corte',
    icon: <Users className="h-5 w-5" />,
    roles: ['SUPER_ADMIN', 'DIRECTOR_GENERAL'],
  },
]

const ROL_ETIQUETAS: Partial<Record<UserRole, string>> = {
  SUPER_ADMIN:        'Administrador del Sistema',
  DIRECTOR_GENERAL:   'Director General',
  DIRECTOR_COMERCIAL: 'Director Comercial',
  MESA_CONTROL:       'Mesa de Control',
  GERENTE_ZONAL:      'Gerente Zonal',
  COORDINADOR:        'Coordinador de Crédito',
  GERENTE:            'Gerente',
  COBRADOR:           'Cobrador',
  CLIENTE:            'Cliente',
}

// Roles que ven el árbol de cartera
const TREE_ROLES: UserRole[] = [
  'DIRECTOR_GENERAL', 'DIRECTOR_COMERCIAL', 'MESA_CONTROL', 'GERENTE_ZONAL', 'GERENTE', 'COORDINADOR', 'COBRADOR'
]

const TIPO_ICON: Record<string, React.ReactNode> = {
  SOLIDARIO:  <UsersRound className="h-3.5 w-3.5" />,
  INDIVIDUAL: <UserCheck   className="h-3.5 w-3.5" />,
  AGIL:       <Zap         className="h-3.5 w-3.5" />,
  FIDUCIARIO: <Landmark    className="h-3.5 w-3.5" />,
}
const TIPO_LABEL: Record<string, string> = {
  SOLIDARIO: 'Solidario', INDIVIDUAL: 'Individual', AGIL: 'Ágil', FIDUCIARIO: 'Fiduciario',
}
const TIPO_ORDER = ['SOLIDARIO', 'INDIVIDUAL', 'AGIL', 'FIDUCIARIO']

interface SidebarProps {
  userRole: UserRole
  userName: string
  /** Email del usuario — usado solo para overrides visuales puntuales
   *  (ej. mostrar "Director de Sistemas" para Alejandro aunque su rol
   *  técnico sea DIRECTOR_GENERAL por permisos). */
  userEmail?: string
  /** URL de la foto de perfil (opcional). Si null → se muestran las
   *  iniciales del nombre en el avatar circular. */
  userFotoUrl?: string | null
  companyName?: string
  branchName?: string
  treeData?: BranchTreeData[]
  /** Bypass del filtro por rol para el item /banca — se activa cuando
   *  el usuario tiene bancaViewerBranchId asignado (solo lectura). */
  puedeVerBanca?: boolean
  onNavClick?: () => void
}

export function Sidebar({
  userRole,
  userName,
  userEmail,
  userFotoUrl,
  companyName,
  branchName,
  treeData = [],
  puedeVerBanca = false,
  onNavClick,
}: SidebarProps) {
  const pathname = usePathname()
  const [expandedBranches, setExpandedBranches] = useState<Set<string>>(new Set())
  const [treeOpen, setTreeOpen] = useState(false)

  // Overrides visuales de etiqueta de rol por email. Permite mostrar
  // un título funcional distinto al enum técnico sin tocar permisos
  // (ej. Alejandro es DIRECTOR_GENERAL para que tenga acceso completo
  // pero su título real es Director de Sistemas).
  const rolLabelOverride: Record<string, string> = {
    'alejandro.romero@microkapital.com': 'Director de Sistemas',
  }
  const rolLabel = (userEmail && rolLabelOverride[userEmail]) ?? ROL_ETIQUETAS[userRole] ?? userRole

  function toggleBranch(id: string) {
    setExpandedBranches((prev) => {
      const next = new Set(prev)
      next.has(id) ? next.delete(id) : next.add(id)
      return next
    })
  }

  const visibleItems = NAV_ITEMS.filter((item) => {
    // Bypass: viewers de banca ven /banca aunque su rol no esté en la
    // lista base del item. Mismo bypass para /rutas — los observadores
    // por sucursal (p. ej. Mesa de Control) también deben ver el
    // desglose de rutas de la sucursal que vigilan.
    if ((item.href === '/banca' || item.href === '/rutas') && puedeVerBanca) return true
    return item.roles.includes(userRole)
  })
  const showTree = TREE_ROLES.includes(userRole) && treeData.length > 0

  const isActive = (href: string) => pathname === href || pathname.startsWith(href + '/')

  return (
    <aside className="flex h-full flex-col bg-primary-700/80 backdrop-blur-xl text-white w-64 min-w-[256px] border-r border-white/10 overflow-y-auto overflow-x-hidden">
      {/* Logo / Empresa */}
      <div className="flex items-center gap-3 px-5 py-5 border-b border-primary-600/60">
        <div className="bg-primary-500/20 rounded-xl ring-1 ring-primary-500/30 shrink-0 w-11 h-11 flex items-center justify-center">
          {/* Logo "Mk" en fucsia — fuente manuscrita del sistema */}
          <span
            aria-hidden
            className="text-fuchsia-500 font-black leading-none select-none"
            style={{
              fontFamily: '"Permanent Marker", "Marker Felt", "Comic Sans MS", cursive',
              fontSize: '22px',
              fontStyle: 'italic',
              letterSpacing: '-0.04em',
              transform: 'translateY(-1px)',
            }}
          >
            Mk
          </span>
        </div>
        <div className="flex-1 min-w-0">
          {/* Tamaño proporcional al logo (44px). 2 líneas con
              leading-[1.15] suman ~42px — alineadas verticalmente
              con el cuadro del logo. */}
          <p className="text-[17px] font-bold text-white leading-[1.15] break-words">{companyName ?? 'MicroKapital'}</p>
          {branchName && <p className="text-xs text-primary-300 truncate mt-1">{branchName}</p>}
        </div>
      </div>

      {/* Navigation — el scroll vive en el <aside> padre; aquí
          overflow:visible deja que el glow del hover se extienda
          naturalmente por encima del header sin recortes. */}
      <nav className="flex-1 overflow-visible px-4 py-5 space-y-0.5">
        {/* Nav items normales */}
        {visibleItems.map((item) => (
          <Link
            key={item.href}
            href={item.href}
            onClick={onNavClick}
            className={cn(
              'glass-hover-menu flex items-center gap-3 rounded-xl px-3 py-2.5 text-sm font-medium transition-all duration-150',
              isActive(item.href)
                ? 'glass-hover-menu-active bg-primary-500 text-white shadow-glow'
                : 'text-primary-200 hover:bg-white/8 hover:text-white'
            )}
          >
            {item.icon}
            {item.label}
          </Link>
        ))}

        {/* Árbol de Cartera */}
        {showTree && (
          <div className="pt-3 mt-1 border-t border-primary-600/50">
            <button
              onClick={() => setTreeOpen((v) => !v)}
              className="glass-hover-menu flex items-center gap-2 w-full px-3 py-2 rounded-xl text-sm font-medium text-primary-200 hover:bg-white/8 hover:text-white transition-all duration-150"
            >
              <Layers className="h-5 w-5" />
              <span className="flex-1 text-left">Árbol de Cartera</span>
              {treeOpen
                ? <ChevronDown className="h-4 w-4 shrink-0" />
                : <ChevronRight className="h-4 w-4 shrink-0" />
              }
            </button>

            {treeOpen && (
              <div className="mt-1 space-y-0.5">
                {treeData.map((branch) => {
                  const isExpanded = expandedBranches.has(branch.id)
                  const totalActivos = Object.values(branch.counts).reduce((s, c) => s + c, 0)
                  const tiposConDatos = TIPO_ORDER.filter((t) => branch.counts[t] > 0)

                  return (
                    <div key={branch.id}>
                      {/* Branch node: nombre = link, flecha = expand.
                          glass-hover-menu va en el div envolvente para
                          que el ring/glow envuelva TODO el renglón
                          (nombre + badge + flecha). Si estuviera solo
                          en el Link, el borde quedaba cortado a mitad
                          del toggle. */}
                      <div
                        className={cn(
                          'glass-hover-menu flex items-center rounded-xl',
                          isActive(branch.ownOnly ? '/cartera/mios' : `/cartera/${branch.id}`)
                            ? 'glass-hover-menu-active'
                            : ''
                        )}
                      >
                        <Link
                          href={branch.ownOnly ? '/cartera/mios' : `/cartera/${branch.id}`}
                          onClick={onNavClick}
                          className={cn(
                            'flex-1 flex items-center gap-2 pl-6 pr-2 py-2 text-xs font-medium transition-colors duration-150',
                            isActive(branch.ownOnly ? '/cartera/mios' : `/cartera/${branch.id}`)
                              ? 'text-white font-semibold'
                              : 'text-primary-100 hover:text-white'
                          )}
                        >
                          <Building2 className="h-3.5 w-3.5 shrink-0 text-primary-300" />
                          <span className="flex-1 truncate">{branch.nombre}</span>
                          <span className="bg-white/10 text-primary-200 rounded-full px-1.5 py-0.5 text-[10px] shrink-0">
                            {totalActivos}
                          </span>
                        </Link>
                        <button
                          onClick={() => toggleBranch(branch.id)}
                          className="pr-3 py-2 text-primary-300 hover:text-white transition-colors"
                          title={isExpanded ? 'Colapsar' : 'Expandir'}
                        >
                          {isExpanded
                            ? <ChevronDown className="h-3 w-3" />
                            : <ChevronRight className="h-3 w-3" />
                          }
                        </button>
                      </div>

                      {/* Product nodes */}
                      {isExpanded && (
                        <div className="ml-2">
                          {tiposConDatos.length === 0 && (
                            <p className="pl-10 py-1.5 text-[11px] text-primary-400 italic">Sin créditos activos</p>
                          )}
                          {tiposConDatos.map((tipo) => {
                            const count = branch.counts[tipo]
                            const href = branch.ownOnly
                              ? `/cartera/mios/${tipo}`
                              : `/cartera/${branch.id}/${tipo}`
                            const active = pathname === href

                            return (
                              <Link
                                key={tipo}
                                href={href}
                                onClick={onNavClick}
                                className={cn(
                                  'glass-hover-menu flex items-center gap-2 pl-10 pr-3 py-2 rounded-xl text-[11px] transition-all duration-150',
                                  active
                                    ? 'glass-hover-menu-active bg-primary-500 text-white font-semibold'
                                    : 'text-primary-200 hover:bg-white/8 hover:text-white'
                                )}
                              >
                                <span className="text-primary-300">{TIPO_ICON[tipo]}</span>
                                <span className="flex-1">{TIPO_LABEL[tipo]}</span>
                                <span className={cn(
                                  'rounded-full px-1.5 py-0.5 text-[10px]',
                                  active ? 'bg-white/20' : 'bg-white/10 text-primary-300'
                                )}>
                                  {count}
                                </span>
                              </Link>
                            )
                          })}
                        </div>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
          </div>
        )}
      </nav>

      {/* User info + logout */}
      <div className="border-t border-primary-600/50 p-4 space-y-3">
        <div className="flex items-center gap-3">
          <UserAvatarMenu nombre={userName} fotoUrl={userFotoUrl} size={40} />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-semibold text-white truncate">{userName}</p>
            <p className="text-xs text-primary-300 truncate">{rolLabel}</p>
          </div>
        </div>
        <form action={logoutAction}>
          <button
            type="submit"
            className="flex w-full items-center gap-2 rounded-xl px-3 py-2 text-sm text-primary-200 hover:text-white hover:bg-white/8 transition-all duration-150"
          >
            <LogOut className="h-4 w-4" />
            Cerrar sesión
          </button>
        </form>
      </div>
    </aside>
  )
}
