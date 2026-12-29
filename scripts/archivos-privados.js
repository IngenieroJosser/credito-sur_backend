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

function comprobarDentro(raiz, destino) {
  const relativo = path.relative(raiz, destino);
  if (path.isAbsolute(relativo) || relativo.split(path.sep).includes('..')) {
    throw new Error('El archivo debe estar dentro de la carpeta privada.');
  }
}

function archivoPrivado(ruta, extension, salida = false) {
  const raiz = carpetaPrivada();
  const destino = path.resolve(raiz, ruta);
  comprobarDentro(raiz, destino);
  const real = salida
    ? path.join(fs.realpathSync(path.dirname(destino)), path.basename(destino))
    : fs.realpathSync(destino);
  comprobarDentro(raiz, real);
  if (path.extname(real).toLowerCase() !== extension || path.basename(real).includes(':')) {
    throw new Error('La extensión del archivo no es válida.');
  }
  for (let dir = path.dirname(real); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, '.git'))) throw new Error('Los archivos privados deben estar fuera de Git.');
    if (path.dirname(dir) === dir) break;
  }
  return real;
}

function leerPrivado(ruta, extension, limite) {
  const archivo = archivoPrivado(ruta, extension);
  const info = fs.statSync(archivo);
  if (!info.isFile() || info.size > limite) throw new Error('Archivo inválido o demasiado grande.');
  return fs.readFileSync(archivo);
}

function reservarSalida(ruta, extension) {
  const fd = fs.openSync(archivoPrivado(ruta, extension, true), 'wx', 0o600);
  return {
    escribir: (datos) => fs.writeFileSync(fd, datos),
    cerrar: () => fs.closeSync(fd),
  };
}

module.exports = { leerPrivado, reservarSalida };
