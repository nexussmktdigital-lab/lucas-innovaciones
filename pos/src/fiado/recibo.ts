/**
 * Recibo de un pago de fiado.
 *
 * Hasta acá, el que venía a pagar una cuota se iba **sin nada en la mano**. El
 * pago quedaba en el sistema y en la libreta del local, y del lado del cliente
 * no había ninguna constancia de que había pagado ni de cuánto le quedaba
 * debiendo. En una deuda que se paga de a poco durante meses, eso es
 * exactamente de lo que después se discute en el mostrador.
 *
 * El papel contesta las dos preguntas que trae el que paga: **cuánto entregué**
 * y **cuánto me queda**. El saldo va grande, al lado del monto, porque es el
 * número por el que vuelve.
 *
 * Usa la misma hoja que el comprobante de venta —mismo membrete, misma hoja de
 * estilos, misma impresora— para que el día que cambie el membrete cambien los
 * dos juntos.
 */
import type { CuotaDelRecibo, CuotasDelPago } from '@/fiado/plan';
import { formatearARS, formatearUSD } from '@/lib/dinero';
import { formatearFechaHora } from '@/lib/fecha';
import {
  documento,
  escapar,
  fechaCorta,
  fechaLarga,
  nombreDelMedio,
  NEGOCIO_POR_DEFECTO,
  type DatosDelNegocio,
} from '@/ventas/ticket';

/** Un importe en su moneda. */
function cifraEn(centavos: number, moneda: 'ARS' | 'USD'): string {
  return moneda === 'USD' ? formatearUSD(centavos) : formatearARS(centavos);
}

export interface DatosDelRecibo {
  /** Código corto del pago, para poder encontrarlo. Ver `codigoDeRecibo`. */
  codigo: string;
  fecha: Date;
  cliente: string;
  documento?: string | null;
  /** Lo que se le descontó a la deuda, **en la moneda de esa deuda**. */
  montoCentavos: number;
  monedaDeuda: 'ARS' | 'USD';
  medio: string;
  /**
   * Lo que de verdad entró a la caja, cuando el medio no es de la moneda de la
   * deuda.
   *
   * Una cuota de US$ 200 pagada por transferencia cancela doscientos dólares y
   * hace entrar los pesos que valgan hoy. Son dos hechos y el papel dice los
   * dos: si dijera uno solo, el cliente que pagó pesos se lleva un recibo que
   * habla de dólares y no reconoce el número.
   */
  enCaja?: { montoCentavos: number; moneda: 'ARS' | 'USD' } | null;
  /**
   * Lo que se cobró de más, con su motivo, en la moneda de la deuda.
   *
   * **No bajó la deuda**: el cliente entregó monto + recargo y la cuenta bajó
   * solo por el monto. El papel dice los dos números porque si dijera uno
   * solo, el que pagó $22.000 y ve que le descontaron $20.000 va a creer que
   * le faltaron dos mil.
   */
  recargo?: { centavos: number; motivo: string } | null;
  /** Lo que queda debiendo DESPUÉS de este pago, en la moneda de la deuda. */
  saldoCentavos: number;
  /**
   * El saldo de la otra deuda, si tiene las dos.
   *
   * Un cliente puede deber pesos por un vidrio y dólares por un iPhone: son
   * dos deudas que no se suman (D62). Si el recibo mostrara solo la que se
   * pagó, diría «le queda $0» a alguien que debe US$ 600, y sería mentira por
   * omisión justo en el papel que se lleva.
   */
  otraDeuda?: { centavos: number; moneda: 'ARS' | 'USD' } | null;
  /**
   * El plan de cuotas visto desde este pago: cuál tapó y cuáles quedan.
   *
   * Es lo que el que paga de a poco viene a preguntar —«¿por qué número voy?»,
   * «¿cuánto me falta?»— y lo que el saldo solo no contesta. `null` cuando la
   * cuenta no tiene plan: el fiado sin fechas lleva el recibo de siempre.
   */
  cuotas?: CuotasDelPago | null;
  nota?: string | null;
  cobradoPor?: string | null;
}

/**
 * Un código corto y estable para el recibo, sacado del id del pago.
 *
 * Los pagos no llevan correlativo —el correlativo es de las ventas— y un
 * recibo sin ninguna identificación no se puede buscar cuando el cliente lo
 * trae de vuelta. Los ocho primeros dígitos del UUID alcanzan para encontrar
 * el pago, y son los mismos siempre: no hay nada que guardar ni que numerar.
 */
export function codigoDeRecibo(pagoId: string): string {
  return `RC-${pagoId.replace(/-/g, '').slice(0, 8).toUpperCase()}`;
}

export function generarRecibo(
  datos: DatosDelRecibo,
  opciones: { negocio?: DatosDelNegocio } = {},
): string {
  const negocio = opciones.negocio ?? NEGOCIO_POR_DEFECTO;
  const cancelada = datos.saldoCentavos <= 0;

  /*
   * El renglón de la caja: solo cuando las monedas no coinciden.
   *
   * Cuando se paga pesos de una deuda en pesos, los dos números son el mismo y
   * repetirlo sería ruido en un papel que tiene que leerse de un vistazo.
   */
  const recargoCentavos = datos.recargo?.centavos ?? 0;
  const PORQUE: Record<string, string> = {
    cheque: 'Recargo por pagar con cheque',
    demora: 'Recargo por la demora',
    otro: 'Recargo',
  };

  const renglonDeRecargo =
    recargoCentavos > 0
      ? `
      <div class="renglon">
        <div>
          <div class="producto">${escapar(PORQUE[datos.recargo!.motivo] ?? 'Recargo')}</div>
          <div class="detalle-chico">No descuenta deuda</div>
        </div>
        <div class="importe">${escapar(cifraEn(recargoCentavos, datos.monedaDeuda))}</div>
      </div>
      <div class="renglon">
        <div><div class="producto">Total entregado</div></div>
        <div class="importe">${escapar(
          cifraEn(datos.montoCentavos + recargoCentavos, datos.monedaDeuda),
        )}</div>
      </div>`
      : '';

  const renglonDeCaja = datos.enCaja
    ? `
      <div class="renglon">
        <div>
          <div class="producto">Entregó</div>
          <div class="detalle-chico">${escapar(nombreDelMedio(datos.medio))}</div>
        </div>
        <div class="importe">${escapar(cifraEn(datos.enCaja.montoCentavos, datos.enCaja.moneda))}</div>
      </div>`
    : '';

  /*
   * El bloque de cuotas: cuál se pagó y cuáles le quedan.
   *
   * El saldo grande contesta «cuánto debo»; esto contesta las otras dos
   * preguntas del que paga en cuotas, que son «por qué número voy» y «cuándo
   * vence la que sigue». Sin esto, el que entregaba la segunda de cinco se iba
   * con un papel que no nombraba ninguna cuota.
   */
  const falta = (c: CuotaDelRecibo) =>
    Math.max(0, c.montoCentavos - c.pagadoAntesCentavos - c.imputadoCentavos);

  const renglonDeCuota = (c: CuotaDelRecibo, pagada: boolean, cortas: boolean) => {
    const vence = cortas
      ? `${pagada ? 'Vencía' : 'Vence'} ${fechaCorta(c.vencimiento)}`
      : `${pagada ? 'Vencía' : 'Vence'} el ${fechaLarga(c.vencimiento)}`;
    /*
     * Una cuota que se pagó en dos veces lleva el aclarado: decir «PAGADA» de
     * la que todavía debe tres mil, o callar que este pago tapó solo una parte,
     * es de lo que después se discute en el mostrador.
     */
    const estado = pagada
      ? falta(c) > 0
        ? ` · pagó ${cifraEn(c.imputadoCentavos, datos.monedaDeuda)}, falta ${cifraEn(falta(c), datos.monedaDeuda)}`
        : ' · PAGADA'
      : c.pagadoAntesCentavos > 0
        ? ` · falta ${cifraEn(falta(c), datos.monedaDeuda)}`
        : '';
    return `
      <div class="cuota">
        <span class="cuota-n">${c.numero}</span>
        <span class="cuota-fecha">${escapar(vence)}${escapar(estado)}</span>
        <span class="cuota-monto">${escapar(cifraEn(c.montoCentavos, datos.monedaDeuda))}</span>
      </div>`;
  };

  const bloqueDeCuotas = (() => {
    const cuotas = datos.cuotas;
    if (!cuotas) return '';

    const numeros = cuotas.tocadas.map((c) => c.numero);
    const resumen =
      numeros.length === 0
        ? `${cuotas.total} ${cuotas.total === 1 ? 'cuota' : 'cuotas'} en total`
        : numeros.length === 1
          ? `pagó la ${numeros[0]} de ${cuotas.total}`
          : `pagó las ${numeros.slice(0, -1).join(', ')} y ${numeros.at(-1)} de ${cuotas.total}`;

    /*
     * La lista es corta a propósito: la que pagó y la que viene.
     *
     * El calendario entero ya se lo llevó firmado el día de la compra, en el
     * acuerdo de pago. Repetir las doce acá convertía la media hoja en una hoja
     * entera otra vez, que es justo lo que se quería sacar. Lo que el que paga
     * viene a saber son tres cosas y están las tres: cuál pagó, cuándo es la
     * próxima y cuánto le falta en total.
     */
    const siguiente = cuotas.pendientes.slice(0, 1);
    const enDos = cuotas.tocadas.length + siguiente.length >= 5;

    const lista = [
      ...cuotas.tocadas.map((c) => renglonDeCuota(c, true, enDos)),
      ...siguiente.map((c) => renglonDeCuota(c, false, enDos)),
    ].join('');

    const quedan =
      cuotas.pendientes.length > 0
        ? `
    <div class="cuota">
      <span class="cuota-n"></span>
      <span class="cuota-fecha"><strong>${
        cuotas.pendientes.length === 1
          ? 'Le queda 1 cuota'
          : `Le quedan ${cuotas.pendientes.length} cuotas`
      }</strong>${
        cuotas.pendientes.length > 1
          ? `, hasta el ${escapar(fechaLarga(cuotas.pendientes.at(-1)!.vencimiento))}`
          : ''
      }</span>
      <span class="cuota-monto">${escapar(cifraEn(cuotas.faltaCentavos, datos.monedaDeuda))}</span>
    </div>`
        : `
    <div class="cuota">
      <span class="cuota-n"></span>
      <span class="cuota-fecha"><strong>No le queda ninguna cuota por pagar</strong></span>
      <span class="cuota-monto"></span>
    </div>`;

    return `
  <section class="cuotas">
    <div class="cuotas-encabezado">
      <span class="etiqueta acento">CUOTAS</span>
      <span class="detalle-chico">${escapar(resumen)}</span>
    </div>
    <div class="cuotas-lista${enDos ? ' en-dos' : ''}">${lista}
    </div>${quedan}
  </section>`;
  })();

  /**
   * La media hoja que se lleva el cliente.
   *
   * Es una sola. El recibo salía dos veces en la misma hoja —una para el
   * cliente y un duplicado para el local— y el duplicado no lo usaba nadie: el
   * pago ya está en el sistema, con quién lo cobró y a qué hora. Esa segunda
   * copia era una firma más que juntar y un papel más que guardar. Queda la del
   * cliente, se corta por la línea y listo.
   */
  const mitad = () =>
    `<div class="mitad">
  <header class="membrete">
    <div>
      <img class="marca" src="/marca/lucas-innovaciones-negro.png" alt="${escapar(negocio.nombre)}">
      <div class="rubro">Tecnología y electrónica · desde 2007</div>
    </div>
    <div class="domicilio">
      ${escapar(negocio.direccion)}<br>
      ${escapar(negocio.localidad)}<br>
      ${negocio.telefono ? `<strong>${escapar(negocio.telefono)}</strong>` : ''}
    </div>
  </header>

  <div class="regla"></div>

  <div class="titulo">
    <span class="tipo acento">RECIBO DE PAGO</span>
    <span class="numero">${escapar(datos.codigo)}</span>
  </div>
  <div class="copia">PARA EL CLIENTE</div>

  <div class="datos">
    <div>
      <span class="etiqueta">FECHA</span>
      <div class="dato">${escapar(formatearFechaHora(datos.fecha))}</div>
    </div>
    <div>
      <span class="etiqueta">CLIENTE</span>
      <div class="dato">${escapar(datos.cliente)}</div>
    </div>
    <div>
      <span class="etiqueta">DNI</span>
      <div class="dato">${escapar(datos.documento ?? '—')}</div>
    </div>
  </div>

  <div class="regla-fina"></div>

  <div class="encabezado-detalle">
    <span class="etiqueta">CONCEPTO</span>
    <span class="etiqueta">IMPORTE</span>
  </div>

  <div class="renglon">
    <div>
      <div class="producto">Pago a cuenta de su deuda</div>
      <div class="detalle-chico">${escapar(
        datos.enCaja
          ? `Se le descuentan de la deuda${datos.monedaDeuda === 'USD' ? ' en dólares' : ' en pesos'}`
          : nombreDelMedio(datos.medio),
      )}</div>
    </div>
    <div class="importe">${escapar(cifraEn(datos.montoCentavos, datos.monedaDeuda))}</div>
  </div>
  ${renglonDeRecargo}
  ${renglonDeCaja}

  ${datos.nota ? `<div class="detalle-chico">${escapar(datos.nota)}</div>` : ''}

  <div class="regla-fina"></div>

  <!-- El saldo es lo que el cliente viene a saber, así que va donde en el
       comprobante de venta va el total: el renglón más grande de la hoja. -->
  <div class="total">
    <div>
      <span class="etiqueta acento">${cancelada ? 'DEUDA CANCELADA' : 'SALDO QUE QUEDA'}</span>
      <div class="detalle-chico">${escapar(
        cancelada
          ? datos.monedaDeuda === 'USD'
            ? 'No queda nada debiendo en dólares'
            : 'No queda nada debiendo'
          : 'Después de este pago',
      )}</div>
    </div>
    <div class="cifra">${escapar(cifraEn(Math.max(0, datos.saldoCentavos), datos.monedaDeuda))}</div>
  </div>
${bloqueDeCuotas}
  ${
    datos.otraDeuda && datos.otraDeuda.centavos > 0
      ? `<div class="aviso">
    <strong>ADEMÁS DEBE ${datos.otraDeuda.moneda === 'USD' ? 'EN DÓLARES' : 'EN PESOS'}</strong>
    Esta cuenta tiene otra deuda, de ${escapar(
      cifraEn(datos.otraDeuda.centavos, datos.otraDeuda.moneda),
    )}, que no se toca con este pago. Son dos deudas separadas y se pagan por separado.
  </div>`
      : ''
  }

  <!-- La constancia se fue al pie, en un renglón.
       Eran cuatro líneas que decían lo que el papel ya dice —que el local
       recibió la plata y la imputó a la cuenta—, y en media hoja esas cuatro
       líneas eran catorce milímetros que no le hacían falta a nadie. -->
  <div class="relleno"></div>

  <!-- Una sola firma: la del local, que es la que le da valor al papel que se
       lleva el cliente. La del cliente estaba porque el local se quedaba con
       un duplicado firmado; sin ese duplicado, era una línea para firmar un
       papel que nadie iba a juntar. -->
  <div class="firmas">
    <div>
      <div class="linea-firma"></div>
      <span>Firma y sello del local${datos.cobradoPor ? ` · ${escapar(datos.cobradoPor)}` : ''}</span>
    </div>
  </div>

  <footer class="pie">
    <span>${
      cancelada
        ? 'Con este pago la cuenta queda saldada.'
        : 'El local recibió este importe y lo imputó a su cuenta.'
    } Documento no válido como factura.</span>
    <span>Consultas: ${escapar(negocio.telefono ?? '')}</span>
  </footer>

</div>`;

  /*
   * Media hoja, y la línea de corte **abajo**: el recibo ocupa la mitad de
   * arriba de la A4 y la de abajo queda en blanco para la próxima vez. La línea
   * está para que el que corta sepa dónde, no para separar dos copias.
   */
  const hoja = `<section class="hoja recibo media">
${mitad()}
  <div class="corte"><span>CORTAR POR ACÁ</span></div>
</section>`;

  return documento(`Recibo ${datos.codigo}`, [hoja]);
}
