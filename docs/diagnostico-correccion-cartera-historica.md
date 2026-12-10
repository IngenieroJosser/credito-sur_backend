# Diagnóstico de corrección de cartera histórica

El diagnóstico no aplica correcciones. Usa el expediente existente, conserva
el Excel original y, cuando se indica una copia local, consulta PostgreSQL en
una transacción de solo lectura. Repetirlo sobre las mismas fuentes y la misma
copia no altera contratos, cuotas, pagos ni contabilidad.

```sh
node scripts/correccion-historica-dry-run.js --cartera origen.xlsx --solo-fuentes --salida /ruta/privada/diagnostico.json
node scripts/correccion-historica-dry-run.js --cartera libro-cargado.xlsx --salida /ruta/privada/cotejo.json
```

El segundo comando requiere `CREDISUR_CORRECCION_TEST_URL` con el perfil
local autorizado, puerto no estándar y una base de pruebas admitida por el
script. La salida puede contener referencias y operaciones privadas: mantener
fuera de Git. Se puede añadir `--inventario` si viene en otro libro, y
`--decisiones` para consumir el expediente aprobado con huellas verificadas.

Usar un número de préstamo/ref. de origen estable para unir el expediente
con lo guardado. Una coincidencia por nombre o saldo no acredita identidad.
El informe muestra las alternativas de monto y de abonos; el precio actual
del catálogo no prueba el histórico. La fecha del último pago, la fecha de
corte y la fecha de carga no son intercambiables.

Resultados sobre las fuentes y la copia local del expediente:

- Libro original: 161 créditos analizados, 108 de artículo y 53 de dinero.
  De los de dinero, las filas 10 y 11 conservan los excesos observados de
  $2.360.000 y $2.550.000. No se amplió el plazo ni se generó interés
  retroactivo. Se necesitan los documentos originales, renovaciones,
  refinanciaciones, prórrogas, tasa y recibos para resolverlos.
- Libro cargado: 139 créditos cotejados por referencia con PostgreSQL local.
  Los 45 de dinero cuadran aritméticamente; se conservan sus importes sin
  certificar por ello las condiciones del contrato. En artículos, 2 quedan
  sin cambios y 92 requieren confirmación. Hay 61 calendarios ordinarios de
  15 días: 46 de artículo y 15 de dinero. El informe muestra las fechas de
  14 días como comparación, no como autorización para sustituirlas.

## Ajuste controlado de vencimientos futuros

El comando separado admite solo créditos históricos confirmados como
quincenales ordinarios, con patrón exacto de 15 días y sin evidencia de
prórrogas ni reprogramaciones. No retoca vencimientos de cuotas pagadas,
parciales o con un pago asociado. Conserva el primer cobro; ninguna fecha
existente o propuesta puede estar en el pasado ni en el día operativo actual.
Las diferencias históricas y de mora quedan fuera de la aplicación automática.

En una instancia local de pruebas dedicada, desconectada de la aplicación,
crear un manifiesto privado con `lote` único, `responsableId` administrador,
`evidencia` de la aprobación y un arreglo `creditos` con
`id`, `numero`, `huellaActual` del diagnóstico y
`calendarioOrdinarioConfirmado: true` por registro. El manifiesto exige
`origen: "ERROR_DE_IMPORTACION"`. Un cambio contractual, aunque tenga
justificación, debe tramitarse como reprogramación, no como corrección.

```sh
node scripts/corregir-calendario-historico.js --manifiesto lote.json --accion simular
node scripts/corregir-calendario-historico.js --manifiesto lote.json --accion aplicar
node scripts/corregir-calendario-historico.js --manifiesto lote.json --accion revertir
```

Se aplican todos los cambios del manifiesto o ninguno. El lote y su reversa
son idempotentes y quedan en auditoría. Si cambian los créditos, aparecen
nuevos pagos o ya llegó una fecha de vencimiento, la reversa se rechaza.
En modo calendario no modifica capital, inicial, abonos, saldos, asientos o caja.

## Ajuste de importes de artículos históricos

El mismo comando admite `modo: "IMPORTES_ARTICULO"` para un error documental
confirmado. En cada crédito se indica `condicionesConfirmadas` con `precio`,
`inicial` y `abonosPosterioresALaInicial` en pesos enteros. La simulación
devuelve `huellaPropuesta`; copiarla a la entrada de ese crédito para
autorizar la aplicación exacta que se revisó. La reversa usa el mismo
manifiesto firmado por huella y no altera el historial de pagos.

Los pagos y abonos registrados conservan sus IDs, detalles, fechas y cuotas.
Se concilian por separado del avance histórico. El procedimiento rechaza
asientos directos del préstamo, mora o interés, ajustes contractuales,
incrementos de deuda retroactivos, diferencias en la aplicación de pagos
y cierres que necesitan otra autorización. No contabiliza ni cambia fechas.

Para consolidar decisiones desde un diagnóstico ya generado, sin volver a
leer la base: `node scripts/consolidar-decisiones-articulo.js --diagnostico informe.json --salida /ruta/privada/decisiones.json`.

Antes de autorizar cualquier aplicación futura: vincular cada fila
inequívocamente, aprobar sus condiciones y el tratamiento de los abonos,
registrar fecha de corte y evidencia, y comparar el estado actual con el
snapshot revisado. Los créditos con operaciones posteriores no se reescriben
automáticamente. Ensayar primero una transacción idempotente por lote con
auditoría de antes/después y reversa condicionada a que no haya nuevos pagos
ni cambios. Este comando no ofrece modo de escritura ni se ejecuta en Neon.
