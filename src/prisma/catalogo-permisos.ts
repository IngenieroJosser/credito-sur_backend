/**
 * Catálogo único de permisos y permisos por defecto de cada rol.
 *
 * Vive fuera de `seed.ts` porque lo usan DOS consumidores que tienen que
 * decir exactamente lo mismo:
 *
 *  - `seedRolesYPermisos` (npm run seed): upsert completo, borra y recrea
 *    `rolPermiso` — es lo que quieres en una base de desarrollo.
 *  - `SincronizarPermisosArranque` (OnApplicationBootstrap): sincronización
 *    ADITIVA en producción — crea los permisos que falten y agrega a cada
 *    rol de sistema los que le falten, sin borrar nada. En producción los
 *    roles pueden tener permisos personalizados hechos desde la matriz y
 *    un seed completo los borraría.
 *
 * La 'accion' debe coincidir con el ID del módulo en el frontend
 * (`permisosPorRol` en lib/permissions.tsx del frontend).
 */
export const CATALOGO_PERMISOS = [
  // General
  {
    modulo: 'General',
    accion: 'dashboard',
    nombre: 'Dashboard',
    descripcion: 'Panel Principal',
    icono: 'LayoutDashboard',
    ruta: '/admin',
    orden: 0,
    esNavegable: true,
  },

  // Operaciones
  {
    modulo: 'Operaciones',
    accion: 'gestion-creditos',
    nombre: 'Créditos',
    descripcion: 'Gestión de créditos',
    icono: 'CreditCard',
    ruta: '/admin/creditos',
    orden: 10,
    esNavegable: true,
  },
  {
    modulo: 'Operaciones',
    accion: 'rutas',
    nombre: 'Rutas',
    descripcion: 'Gestión de rutas',
    icono: 'Route',
    ruta: '/admin/rutas',
    orden: 11,
    esNavegable: true,
  },

  // Gestión Clientes
  {
    modulo: 'Gestión Clientes',
    accion: 'clientes',
    nombre: 'Clientes',
    descripcion: 'Directorio de clientes',
    icono: 'Users',
    ruta: '/admin/clientes',
    orden: 20,
    esNavegable: true,
  },
  {
    modulo: 'Gestión Clientes',
    accion: 'cuentas-mora',
    nombre: 'Cuentas en mora',
    descripcion: 'Gestión de mora',
    icono: 'AlertCircle',
    ruta: '/cuentas-mora',
    orden: 21,
    esNavegable: true,
  },
  {
    modulo: 'Gestión Clientes',
    accion: 'cuentas-vencidas',
    nombre: 'Cuentas vencidas',
    descripcion: 'Cartera castigada',
    icono: 'FileX2',
    ruta: '/cuentas-vencidas',
    orden: 22,
    esNavegable: true,
  },
  {
    modulo: 'Gestión Clientes',
    accion: 'archivados',
    nombre: 'Archivados',
    descripcion: 'Históricos',
    icono: 'Archive',
    ruta: '/admin/archivados',
    orden: 23,
    esNavegable: true,
  },

  // Finanzas
  {
    modulo: 'Finanzas',
    accion: 'contable',
    nombre: 'Movimientos',
    descripcion: 'Contabilidad',
    icono: 'Calculator',
    ruta: '/contable',
    orden: 30,
    esNavegable: true,
  },
  {
    modulo: 'Finanzas',
    accion: 'arqueo',
    nombre: 'Arqueo de Caja',
    descripcion: 'Cierre de caja',
    icono: 'Landmark',
    ruta: '/contable/cierre-caja',
    orden: 31,
    esNavegable: true,
  },
  {
    modulo: 'Finanzas',
    accion: 'articulos',
    nombre: 'Artículos (Inventario)',
    descripcion: 'Inventario',
    icono: 'Package',
    ruta: '/articulos',
    orden: 32,
    esNavegable: true,
  },
  {
    modulo: 'Finanzas',
    accion: 'reportes-financieros',
    nombre: 'Reportes Financieros',
    descripcion: 'Balances',
    icono: 'BarChart3',
    ruta: '/reportes/financieros',
    orden: 33,
    esNavegable: true,
  },
  {
    modulo: 'Finanzas',
    accion: 'pagos-historial',
    nombre: 'Historial de Pagos y Gastos',
    descripcion: 'Cobranza, pagos y gastos registrados',
    icono: 'Banknote',
    ruta: '/pagos/historial',
    orden: 34,
    esNavegable: true,
  },

  // Administración
  {
    modulo: 'Administración',
    accion: 'usuarios',
    nombre: 'Usuarios',
    descripcion: 'Gestión de usuarios',
    icono: 'User',
    ruta: '/admin/users',
    orden: 40,
    esNavegable: true,
  },
  {
    modulo: 'Administración',
    accion: 'auditoria',
    nombre: 'Auditoría',
    descripcion: 'Logs del sistema',
    icono: 'FileText',
    ruta: '/admin/auditoria',
    orden: 41,
    esNavegable: true,
  },

  // Sistema
  {
    modulo: 'Sistema',
    accion: 'configuracion',
    nombre: 'Configuración',
    descripcion: 'Ajustes globales',
    icono: 'Settings',
    ruta: '/admin/sistema/configuracion',
    orden: 50,
    esNavegable: true,
  },
  {
    modulo: 'Sistema',
    accion: 'sincronizacion',
    nombre: 'Sincronización',
    descripcion: 'Estado de sync',
    icono: 'RefreshCw',
    ruta: '/admin/sistema/sincronizacion',
    orden: 51,
    esNavegable: true,
  },
  {
    modulo: 'Sistema',
    accion: 'backups',
    nombre: 'Backups',
    descripcion: 'Copias de seguridad',
    icono: 'HardDrive',
    ruta: '/admin/sistema/backups',
    orden: 52,
    esNavegable: true,
  },
  {
    modulo: 'Sistema',
    accion: 'importaciones',
    nombre: 'Importaciones',
    descripcion: 'Carga masiva de clientes, créditos e inventario',
    icono: 'Upload',
    ruta: '/admin/sistema/importaciones',
    orden: 53,
    esNavegable: true,
  },

  // Reportes
  {
    modulo: 'Reportes',
    accion: 'reportes-operativos',
    nombre: 'Reportes Operativos',
    descripcion: 'Métricas',
    icono: 'ClipboardList',
    ruta: '/admin/reportes/operativos',
    orden: 60,
    esNavegable: true,
  },

  // Cobranza (App/Frontend specific)
  {
    modulo: 'Cobranza',
    accion: 'prestamos-dinero',
    nombre: 'Solicitar Crédito',
    descripcion: 'Solicitudes',
    icono: 'CreditCard',
    ruta: '/cobranzas/prestamos/nuevo',
    orden: 70,
    esNavegable: true,
  },
  {
    modulo: 'Cobranza',
    accion: 'notificaciones',
    nombre: 'Notificaciones',
    descripcion: 'Alertas',
    icono: 'Bell',
    ruta: '/cobranzas/notificaciones',
    orden: 71,
    esNavegable: true,
  },

  // Créditos Artículos
  {
    modulo: 'Supervisión',
    accion: 'creditos-articulos',
    nombre: 'Créditos Artículos',
    descripcion: 'Créditos de artículos',
    icono: 'ShoppingBag',
    ruta: '/creditos-articulos',
    orden: 15,
    esNavegable: true,
  },

  // Solicitudes
  {
    modulo: 'Cobranza',
    accion: 'solicitudes',
    nombre: 'Solicitudes',
    descripcion: 'Solicitudes pendientes',
    icono: 'ClipboardList',
    ruta: '/cobranzas/solicitudes',
    orden: 72,
    esNavegable: true,
  },

  // ── Permisos granulares (verificados por ProtectedPage en el frontend) ──
  // Estos NO son navegables (no generan ítems de sidebar) pero son
  // requeridos por <ProtectedPage permiso="..."> para acceso a páginas.
  {
    modulo: 'Contable',
    accion: 'CONTABLE_VIEW',
    nombre: 'Ver Módulo Contable',
    descripcion: 'Permite acceder al módulo contable y financiero.',
    icono: 'Calculator',
    ruta: '/contable',
    orden: 30,
    esNavegable: false,
  },
  {
    modulo: 'CuentasVencidas',
    accion: 'CUENTAS_VENCIDAS_VIEW',
    nombre: 'Ver Cuentas Vencidas',
    descripcion: 'Permite acceder al módulo de cuentas vencidas.',
    icono: 'FileX2',
    ruta: '/cuentas-vencidas',
    orden: 22,
    esNavegable: false,
  },
  {
    modulo: 'Articulos',
    accion: 'ARTICULOS_VIEW',
    nombre: 'Ver Artículos',
    descripcion: 'Permite acceder al catálogo de artículos e inventario.',
    icono: 'Package',
    ruta: '/articulos',
    orden: 32,
    esNavegable: false,
  },
  {
    modulo: 'Reportes',
    accion: 'REPORTES_FINANCIEROS_VIEW',
    nombre: 'Ver Reportes Financieros',
    descripcion: 'Permite acceder a reportes financieros.',
    icono: 'BarChart3',
    ruta: '/reportes/financieros',
    orden: 33,
    esNavegable: false,
  },
  {
    modulo: 'CreditosArticulos',
    accion: 'CREDITOS_ARTICULOS_VIEW',
    nombre: 'Ver Créditos de Artículos',
    descripcion: 'Permite acceder al módulo de créditos de artículos.',
    icono: 'ShoppingBag',
    ruta: '/creditos-articulos',
    orden: 15,
    esNavegable: false,
  },
  {
    modulo: 'Auditoria',
    accion: 'AUDIT_VIEW',
    nombre: 'Ver Auditoría',
    descripcion: 'Permite acceder al módulo de auditoría.',
    icono: 'FileText',
    ruta: '/admin/auditoria',
    orden: 41,
    esNavegable: false,
  },
] as const;

/**
 * Permisos por defecto de cada rol de sistema, por `accion`.
 *
 * 'all' (SUPER_ADMINISTRADOR) se resuelve contra todo el catálogo; el resto
 * son listas explícitas. Es la MISMA asignación que hace el seed — si aquí
 * se agrega un permiso a un rol, el seed y el arranque lo comparten.
 */
export const PERMISOS_POR_ROL_DEFECTO: Record<string, readonly string[]> = {
  SUPER_ADMINISTRADOR: ['all'],
  ADMIN: [
    'dashboard',
    'gestion-creditos',
    'rutas',
    'clientes',
    'cuentas-mora',
    'cuentas-vencidas',
    'archivados',
    'contable',
    'arqueo',
    'articulos',
    'reportes-financieros',
    'pagos-historial',
    'auditoria',
    'reportes-operativos',
    // 'importaciones' NO va por defecto: ADMIN no debe tener todos los
    // módulos. El superadmin se lo concede desde la matriz de permisos.
    // Granulares (ProtectedPage)
    'CONTABLE_VIEW',
    'CUENTAS_VENCIDAS_VIEW',
    'ARTICULOS_VIEW',
    'REPORTES_FINANCIEROS_VIEW',
    'AUDIT_VIEW',
  ],
  COORDINADOR: [
    'dashboard',
    'gestion-creditos',
    'rutas',
    'clientes',
    'cuentas-mora',
    'cuentas-vencidas',
    'archivados',
    'articulos',
    'pagos-historial',
    'reportes-operativos',
    // Granulares (ProtectedPage)
    'CUENTAS_VENCIDAS_VIEW',
    'ARTICULOS_VIEW',
  ],
  SUPERVISOR: [
    'dashboard',
    'rutas',
    'clientes',
    'cuentas-mora',
    'creditos-articulos',
    'reportes-operativos',
    // Granulares (ProtectedPage)
    'CREDITOS_ARTICULOS_VIEW',
  ],
  COBRADOR: [
    'dashboard',
    'clientes',
    'prestamos-dinero',
    'notificaciones',
    'solicitudes',
  ],
  CONTADOR: [
    'dashboard',
    'cuentas-mora',
    'cuentas-vencidas',
    'contable',
    'arqueo',
    'articulos',
    'reportes-financieros',
    'pagos-historial',
    // Granulares (ProtectedPage)
    'CONTABLE_VIEW',
    'CUENTAS_VENCIDAS_VIEW',
    'ARTICULOS_VIEW',
    'REPORTES_FINANCIEROS_VIEW',
  ],
  PUNTO_DE_VENTA: [
    'dashboard',
    'creditos-articulos',
    'articulos',
    'clientes',
    // Granulares (ProtectedPage)
    'CREDITOS_ARTICULOS_VIEW',
    'ARTICULOS_VIEW',
  ],
};
