# Propuesta de Arquitectura: Activación Dinámica de Módulos por Permisos

Este documento describe la estrategia para implementar un sistema de permisos granular que permita activar o desactivar módulos y funcionalidades específicas para cada usuario o rol.

## 1. Modelo de Datos (Backend)

Actualmente, el schema de Prisma ya soporta una estructura robusta para esto:

- **Rol**: Define un grupo de permisos (ej. "Administrador", "Cajero", "Cobrador").
- **Permiso**: La unidad más pequeña de acceso (ej. `CLIENTES_VER`, `PRESTAMOS_CREAR`, `REPORTES_EXPORTAR`).
- **RolPermiso**: Tabla intermedia para asignar permisos a roles.

### Flujo de Datos

1. Al crear un Rol, se le asignan N Permisos.
2. Al crear un Usuario, se le asigna un Rol.
3. El Usuario hereda todos los permisos de su Rol.

## 2. Estrategia de Autenticación y Envío de Permisos

Cuando el usuario hace login (`/auth/login`) o verifica su sesión (`/auth/profile`), el backend debe devolver no solo el token y el rol, sino también **la lista plana de códigos de permisos**.

**Ejemplo de respuesta `/auth/profile`:**

```json
{
  "id": "uuid-...",
  "nombres": "Juan Pérez",
  "rol": "COORDINADOR",
  "permisos": [
    "DASHBOARD_VIEW",
    "CLIENTES_CREATE",
    "CLIENTES_EDIT",
    "PRESTAMOS_approve",
    "REPORTES_ALL"
  ]
}
```

## 3. Implementación en Frontend (Next.js)

### A. Contexto de Auth (`AuthContext`)

El contexto de autenticación debe almacenar el array de `permisos` junto con el usuario.

### B. Hook Personalizado (`usePermission`)

Crear un hook para verificar permisos fácilmente en cualquier componente:

```typescript
// hooks/usePermission.ts
export const usePermission = () => {
  const { user } = useAuth();

  const can = (permissionCode: string) => {
    if (user?.rol === "ADMIN") return true; // Superusuario
    return user?.permisos?.includes(permissionCode);
  };

  return { can };
};
```

### C. Renderizado Condicional del Menú (Sidebar)

El componente `Sidebar` no debe hardcodear las rutas. Debe verificar si el usuario tiene permiso para ver cada sección.

```tsx
// components/Sidebar.tsx
const { can } = usePermission();

return (
  <nav>
    {can("DASHBOARD_VIEW") && <NavItem href="/dashboard">Dashboard</NavItem>}
    {can("CLIENTES_VIEW") && <NavItem href="/clientes">Clientes</NavItem>}
    {/* ... */}
  </nav>
);
```

### D. Protección de Rutas (Middleware/Layout)

Además de ocultar el menú, se debe proteger la ruta para evitar acceso directo por URL. Se puede crear un componente `ProtectedRoute`.

```tsx
// components/ProtectedRoute.tsx
export const ProtectedRoute = ({ requiredPermission, children }) => {
  const { can, isLoading } = usePermission();
  const router = useRouter();

  if (isLoading) return <Loader />;

  if (!can(requiredPermission)) {
    router.push("/unauthorized"); // o retorno null
    return null;
  }

  return children;
};
```

## 4. Implementación del Backend (Guards)

Para mayor seguridad, los endpoints de la API también deben protegerse.

### Decorador `@RequirePermission()`

Crear un decorador que se use junto con un Guard.

```typescript
// loans.controller.ts
@Post()
@UseGuards(JwtAuthGuard, PermissionsGuard)
@RequirePermission('PRESTAMOS_CREAR') // Solo si tiene este permiso específico
createLoan(@Body() dto: CreateLoanDto) {
  // ...
}
```

## 5. Resumen de Pasos para Implementar

1. **Semillas (Seeds):** Poblar la base de datos con todos los permisos posibles (`CLIENTES_CREAR`, `CLIENTES_EDITAR`, etc.).
2. **Endpoint Auth:** Modificar `AuthService` para incluir los permisos en el JWT o en la respuesta de login.
3. **Frontend Hook:** Implementar `usePermission`.
4. **Sidebar:** Conectar el sidebar con `usePermission`.
5. **Vistas:** Envolver botones sensibles (ej. "Eliminar") con `can('ELIMINAR_X')`.

Esta arquitectura permite un control total sin necesidad de redeploy, simplemente ajustando los permisos de un rol en la base de datos.
