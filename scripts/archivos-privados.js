const fs = require('node:fs');
const path = require('node:path');

function carpetaPrivada() {
  const configurada = process.env.CREDISUR_DIRECTORIO_PRIVADO;
  if (!configurada || !path.isAbsolute(configurada)) {
    throw new Error('Configure CREDISUR_DIRECTORIO_PRIVADO con una carpeta absoluta fuera de Git.');
  }
  const raiz = fs.realpathSync(configurada);
  if (raiz === path.parse(raiz).root) throw new Error('Seleccione una carpeta privada, no un disco completo.');
  return raiz;
}

function archivoPrivado(ruta, extension) {
  const raiz = carpetaPrivada();
  const nombre = path.basename(ruta);
  if (ruta !== nombre && ruta !== path.join(raiz, nombre)) {
    throw new Error('Use un archivo directamente en la carpeta privada.');
  }
  if (!/^[\p{L}\p{N}_() .-]+$/u.test(nombre) || path.extname(nombre).toLowerCase() !== extension) {
    throw new Error('El nombre o la extensión del archivo no son válidos.');
  }
  for (let dir = raiz; ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) throw new Error('Los archivos privados deben estar fuera de Git.');
    if (path.dirname(dir) === dir) break;
  }
  return path.join(raiz, path.basename(nombre));
}

function leerPrivado(ruta, extension, limite) {
  const archivo = archivoPrivado(ruta, extension);
  const info = fs.lstatSync(archivo);
  if (!info.isFile() || info.size > limite) throw new Error('Archivo inválido o demasiado grande.');
  return fs.readFileSync(archivo);
}

function reservarSalida(ruta, extension) {
  const fd = fs.openSync(archivoPrivado(ruta, extension), 'wx', 0o600);
  return {
    escribir: (datos) => fs.writeFileSync(fd, datos),
    cerrar: () => fs.closeSync(fd),
  };
}

module.exports = { leerPrivado, reservarSalida };
