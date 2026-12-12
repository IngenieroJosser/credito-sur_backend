export function codigoNumerico(codigo: string): string {
  return /^\d+$/.test(codigo) ? codigo.replace(/^0+(?=\d)/, '') : codigo;
}

export function indexarReferenciasArticulo(codigos: Iterable<string>) {
  const exactos = new Set(codigos);
  const numericos = new Map<string, string[]>();
  for (const codigo of exactos) {
    if (!/^\d+$/.test(codigo)) continue;
    const clave = codigoNumerico(codigo);
    const coincidencias = numericos.get(clave) ?? [];
    coincidencias.push(codigo);
    numericos.set(clave, coincidencias);
  }
  return (codigo: string) => {
    if (exactos.has(codigo) || !/^\d+$/.test(codigo))
      return { codigo, ambiguo: false };
    const opciones = numericos.get(codigoNumerico(codigo)) ?? [];
    return {
      codigo: opciones.length === 1 ? opciones[0] : codigo,
      ambiguo: opciones.length > 1,
    };
  };
}

// Excel compara texto, sin convertir a números ni perder dígitos de un código.
export function claveArticuloExcel(celda: string): string {
  const texto = `TRIM(${celda}&"")`;
  const sinDigitos = [...'0123456789'].reduce(
    (valor, digito) => `SUBSTITUTE(${valor},"${digito}","")`,
    texto,
  );
  const sinCeros = `SUBSTITUTE(${texto},"0","")`;
  return `IF(OR(${texto}="",${sinDigitos}<>""),"","N:"&IF(${sinCeros}="","0",MID(${texto},FIND(LEFT(${sinCeros},1),${texto}),LEN(${texto}))))`;
}
