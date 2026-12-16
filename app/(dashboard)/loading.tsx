// Loading UI para TODAS las rutas dentro del (dashboard) group.
// Antes no había loading.tsx en ningún lado → cada navegación se
// sentía congelada por 1-3 segundos mientras el server renderiza.
// Con esto el cliente muestra el skeleton al instante en el momento
// del click y la UI sigue "viva" hasta que el contenido real cae.
//
// Diseño: 4 placeholders con pulso suave sobre el fondo oscuro ya
// existente del layout. No carga nada del server — es puramente CSS.

export default function DashboardLoading() {
  return (
    <div className="p-6 space-y-6 animate-pulse">
      {/* Título */}
      <div className="space-y-2">
        <div className="h-7 w-64 rounded-md bg-white/10" />
        <div className="h-4 w-96 rounded-md bg-white/5" />
      </div>

      {/* Fila de 4 metric cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        {[0, 1, 2, 3].map((i) => (
          <div
            key={i}
            className="rounded-2xl border border-white/10 bg-white/5 p-4 space-y-3"
          >
            <div className="h-3 w-20 rounded bg-white/10" />
            <div className="h-7 w-28 rounded bg-white/15" />
            <div className="h-3 w-24 rounded bg-white/5" />
          </div>
        ))}
      </div>

      {/* Dos tarjetas anchas */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {[0, 1].map((i) => (
          <div
            key={i}
            className="rounded-2xl border border-white/10 bg-white/5 p-5 space-y-4 min-h-[18rem]"
          >
            <div className="h-5 w-40 rounded bg-white/10" />
            <div className="space-y-2">
              {[0, 1, 2, 3, 4].map((j) => (
                <div key={j} className="flex items-center gap-3">
                  <div className="h-3 w-3 rounded-full bg-white/10 shrink-0" />
                  <div className="h-3 flex-1 rounded bg-white/5" />
                  <div className="h-3 w-16 rounded bg-white/10 shrink-0" />
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      {/* Tarjeta larga */}
      <div className="rounded-2xl border border-white/10 bg-white/5 p-5 space-y-3">
        <div className="h-5 w-48 rounded bg-white/10" />
        <div className="space-y-2">
          {[0, 1, 2, 3, 4, 5, 6, 7].map((j) => (
            <div key={j} className="h-8 rounded bg-white/5" />
          ))}
        </div>
      </div>

      {/* Indicador discreto para dejar claro que SÍ está cargando */}
      <div className="fixed bottom-6 right-6 rounded-full bg-white/10 backdrop-blur px-4 py-2 text-xs text-white/70 shadow-lg border border-white/10 flex items-center gap-2">
        <div className="h-3 w-3 rounded-full border-2 border-white/30 border-t-white/80 animate-spin" />
        Cargando…
      </div>
    </div>
  )
}
