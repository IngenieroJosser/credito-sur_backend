-- Seed mínimo para la base de pruebas
INSERT INTO "Usuario" (id, correo, nombres, apellidos, rol, estado, "hashContrasena", "creadoEn", "actualizadoEn")
VALUES ('admin-test-001', 'admin@test.local', 'Admin', 'Test', 'SUPER_ADMINISTRADOR', 'ACTIVO', 'x', NOW(), NOW())
ON CONFLICT DO NOTHING;

INSERT INTO rutas (id, nombre, codigo, zona, activa, "cobradorId", "creadoEn", "actualizadoEn")
VALUES ('00000000-0000-4000-8000-000000000001', 'Ruta Norte',  'RT-01', 'Norte',  true, 'admin-test-001', NOW(), NOW()),
       ('00000000-0000-4000-8000-000000000002', 'Ruta Sur',    'RT-02', 'Sur',    true, 'admin-test-001', NOW(), NOW()),
       ('00000000-0000-4000-8000-000000000003', 'Ruta Centro', 'RT-03', 'Centro', true, 'admin-test-001', NOW(), NOW()),
       ('00000000-0000-4000-8000-000000000004', 'Ruta Este',   'RT-04', 'Este',   true, 'admin-test-001', NOW(), NOW()),
       ('00000000-0000-4000-8000-000000000005', 'Ruta Oeste',  'RT-05', 'Oeste',  true, 'admin-test-001', NOW(), NOW())
ON CONFLICT DO NOTHING;

SELECT 'usuarios=' || (SELECT count(*) FROM "Usuario"), 'rutas=' || (SELECT count(*) FROM rutas);
