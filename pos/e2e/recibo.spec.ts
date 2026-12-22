import { expect, test, type Page } from '@playwright/test';
import { generarRecibo, type DatosDelRecibo } from '../src/fiado/recibo';

/**
 * El recibo de un pago, medido en el navegador.
 *
 * Los tests de `src/fiado/recibo.test.ts` miran **qué dice** el papel. Esto
 * mira **cuánto mide**, que es otra cosa y no se puede comprobar leyendo el
 * HTML: hay que renderizarlo. Es la clase de error que ya salió dos veces en
 * el comprobante de venta —una hoja que se pasa un milímetro y sale una
 * página de más, con el pie solo— y que solo se ve imprimiendo.
 *
 * Lo que se sostiene acá son dos cosas. Que el recibo **nunca necesita dos
 * páginas**, ni en el peor caso. Y que el de todos los días es **media hoja**:
 * es lo que el local pidió —una sola copia, para el cliente, que se corta y se
 * entrega— y es algo que solo se comprueba midiendo.
 */

const A4_MM = 297;

/*
 * El techo de la media hoja.
 *
 * Media A4 son 148,5mm. El margen es para lo que el papel no controla —el
 * nombre largo del cliente, un importe de siete cifras— y no para que el
 * recibo crezca sin que nadie se entere: medido, el caso de todos los días da
 * alrededor de 152mm.
 */
const MEDIA_HOJA_MM = 160;

/** Un plan de cinco cuotas con la segunda recién pagada. */
const CUOTAS: DatosDelRecibo['cuotas'] = {
  total: 5,
  tocadas: [
    {
      numero: 2,
      montoCentavos: 100_000_00,
      pagadoAntesCentavos: 0,
      imputadoCentavos: 100_000_00,
      vencimiento: '2026-11-22',
    },
  ],
  pendientes: ['2026-12-22', '2027-01-22', '2027-02-22'].map((vencimiento, i) => ({
    numero: i + 3,
    montoCentavos: 100_000_00,
    pagadoAntesCentavos: 0,
    imputadoCentavos: 0,
    vencimiento,
  })),
  faltaCentavos: 300_000_00,
};

const BASE: DatosDelRecibo = {
  codigo: 'RC-A1B2C3D4',
  fecha: new Date('2026-10-21T18:30:00Z'),
  cliente: 'Gabriela González de los Santos',
  documento: '28.456.789',
  montoCentavos: 50_000_00,
  monedaDeuda: 'ARS',
  medio: 'efectivo',
  saldoCentavos: 120_000_00,
  cobradoPor: 'Rocío',
};

/** Una nota de las largas, de las que escribe alguien en el mostrador. */
const NOTA_LARGA =
  'Pagó la cuota de octubre y adelantó parte de la de noviembre, quedó en pasar el viernes ' +
  'con el resto del dinero y a retirar el cargador que había dejado para revisar';

/** Alto de cada copia, en milímetros de verdad. */
async function copiasEnMm(page: Page, html: string): Promise<number[]> {
  await page.setContent(html);
  return page.evaluate(() => {
    const regla = document.createElement('div');
    regla.style.height = '100mm';
    document.body.appendChild(regla);
    const px = regla.getBoundingClientRect().height / 100;
    regla.remove();
    return Array.from(document.querySelectorAll('.mitad')).map(
      (m) => Math.round((m.getBoundingClientRect().height / px) * 10) / 10,
    );
  });
}

const CASOS: { nombre: string; datos: DatosDelRecibo }[] = [
  { nombre: 'un pago común', datos: BASE },
  { nombre: 'con una nota larga', datos: { ...BASE, nota: NOTA_LARGA } },
  {
    nombre: 'con la cuenta saldada',
    datos: { ...BASE, montoCentavos: 120_000_00, saldoCentavos: 0 },
  },
  {
    nombre: 'con deuda en las dos monedas',
    datos: { ...BASE, otraDeuda: { centavos: 600_00, moneda: 'USD' } },
  },
  { nombre: 'una cuota de un plan', datos: { ...BASE, cuotas: CUOTAS } },
  {
    // El más alto de todos: dos monedas, el renglón de la caja, nota larga y
    // el bloque de cuotas.
    nombre: 'el peor caso',
    datos: {
      ...BASE,
      cuotas: CUOTAS,
      monedaDeuda: 'USD',
      montoCentavos: 200_00,
      saldoCentavos: 400_00,
      medio: 'transferencia',
      enCaja: { montoCentavos: 314_200_00, moneda: 'ARS' },
      otraDeuda: { centavos: 600_000_00, moneda: 'ARS' },
      nota: NOTA_LARGA,
    },
  },
];

for (const caso of CASOS) {
  test(`el recibo entra en una página: ${caso.nombre}`, async ({ page }) => {
    const copias = await copiasEnMm(page, generarRecibo(caso.datos));

    // Una sola copia, la del cliente: el duplicado para el local ya no sale.
    expect(copias).toHaveLength(1);
    expect(copias[0]).toBeLessThan(A4_MM);
  });
}

test('el pago de una cuota es media hoja', async ({ page }) => {
  /*
   * El caso de todos los días —una cuota de un plan, un medio, sin nota— tiene
   * que entrar en media carilla. Es lo que se pidió del mostrador: el papel se
   * corta por la línea y se entrega, y la mitad de abajo no se gasta.
   */
  await page.setContent(generarRecibo({ ...BASE, cuotas: CUOTAS }));

  /*
   * Se mide la hoja entera y no la suma de sus partes: sumar lo que uno cree
   * que la compone deja afuera justo lo que se olvidó —el padding, el margen
   * del corte— que es por donde se pasa.
   */
  const hoja = await page.locator('.hoja').evaluate((el) => {
    const regla = document.createElement('div');
    regla.style.height = '100mm';
    document.body.appendChild(regla);
    const px = regla.getBoundingClientRect().height / 100;
    regla.remove();
    return el.getBoundingClientRect().height / px;
  });

  expect(hoja).toBeLessThanOrEqual(MEDIA_HOJA_MM);
});
