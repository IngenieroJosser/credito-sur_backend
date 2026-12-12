import { ValidationPipe } from '@nestjs/common';
import { ConfirmarCorreccionArticuloHistoricoDto, SimularCorreccionArticuloHistoricoDto } from './corregir-articulo-historico.dto';

const pipe = new ValidationPipe({ transform: true, whitelist: true,
  transformOptions: { enableImplicitConversion: true } });
const metadatos = { type: 'body' as const, metatype: SimularCorreccionArticuloHistoricoDto };
const importes = { precio: 300000, inicial: 0, abonosPosterioresALaInicial: 0 };

it('acepta cero explícito sin confundirlo con un campo vacío', async () => {
  await expect(pipe.transform(importes, metadatos)).resolves.toMatchObject(importes);
});

it.each([undefined, null, '', false, '0', -1, 0.5])('rechaza importe inválido: %p', async inicial => {
  await expect(pipe.transform({ ...importes, inicial }, metadatos)).rejects.toMatchObject({ status: 400 });
});

it('exige una huella válida y un motivo real', async () => {
  const confirmar = { ...metadatos, metatype: ConfirmarCorreccionArticuloHistoricoDto };
  const huella = 'f'.repeat(64);
  await expect(pipe.transform({ ...importes, huella, motivo: '    ' }, confirmar)).rejects.toMatchObject({ status: 400 });
  await expect(pipe.transform({ ...importes, huella: 'no-válida', motivo: 'Verificado en cartera' }, confirmar))
    .rejects.toMatchObject({ status: 400 });
  await expect(pipe.transform({ ...importes, huella, motivo: '  Verificado en cartera  ' }, confirmar))
    .resolves.toMatchObject({ ...importes, huella, motivo: 'Verificado en cartera' });
});
