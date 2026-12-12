/**
 * Error de dominio de la preparación histórica: la persona puede leer el
 * mensaje y corregir su archivo o sus decisiones. Los controladores lo
 * traducen a 400 tal cual; cualquier otro error (parseo de Excel, bugs)
 * sigue su camino hasta el filtro global, que no expone detalles técnicos.
 */
export class ErrorDeValidacionHistorica extends Error {
  constructor(mensaje: string) {
    super(mensaje);
    this.name = 'ErrorDeValidacionHistorica';
  }
}
