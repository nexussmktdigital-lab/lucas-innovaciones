'use server';

/**
 * Acciones de clientes y cuenta corriente.
 *
 * Fiar es dar credito y lo decide el dueno (`fiado.crear`). Cobrar lo puede
 * hacer el vendedor (`fiado.cobrar`): que alguien venga a pagar y no se le
 * pueda recibir la plata seria peor que cualquier control.
 */
import { revalidatePath } from 'next/cache';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { auth } from '@/auth';
import { db } from '@/db';
import { puede } from '@/auth/permisos';
import { config } from '@/lib/config';
import { leerLibreta } from '@/fiado/libreta';
import { registrarMercaderiaDevuelta } from '@/fiado/mercaderia-devuelta';
import { quitarRecargoDeFinanciacion } from '@/fiado/quita-recargo';
import { ErrorStock } from '@/catalogo/stock';
import { aCentavos, ErrorDinero, formatearARS, formatearUSD } from '@/lib/dinero';
import { sesionAbierta } from '@/caja/sesion';
import { cotizacionVigente } from '@/cotizacion/cotizacion';
import { esMotivoDeRecargo } from '@/lib/recargo';
import { crearCliente, editarCliente, ErrorCliente } from '@/clientes/clientes';
import { cobrarFiado, ErrorFiado, migrarFichaDePapel, ponerLimite } from '@/fiado/cuenta';
import { ErrorDevolucion, marcarDevuelta } from '@/fiado/devoluciones';

export interface EstadoFiado {
  error?: string;
  ok?: string;
  /** Id del cliente recién creado, para que la pantalla lo pueda seleccionar. */
  clienteId?: string;
  /**
   * Id del pago recién registrado, para imprimir su recibo.
   *
   * La pantalla abre `/recibo/<id>` con esto. Va en el estado y no en una
   * redirección porque el formulario se queda donde está: el que cobra sigue
   * atendiendo y el papel sale en una ventana aparte.
   */
  pagoId?: string;
}

const esquemaCliente = z.object({
  nombre: z.string().min(2).max(120),
  telefono: z.string().max(40).optional(),
  dni: z.string().max(20).optional(),
  email: z.string().max(120).optional(),
  direccion: z.string().max(200).optional(),
  notas: z.string().max(500).optional(),
});

function leerCliente(datos: FormData) {
  return esquemaCliente.safeParse({
    nombre: String(datos.get('nombre') ?? ''),
    telefono: String(datos.get('telefono') ?? ''),
    dni: String(datos.get('dni') ?? ''),
    email: String(datos.get('email') ?? ''),
    direccion: String(datos.get('direccion') ?? ''),
    notas: String(datos.get('notas') ?? ''),
  });
}

function refrescar() {
  revalidatePath('/clientes');
  revalidatePath('/fiado');
  revalidatePath('/vender');
  revalidatePath('/');
}

/**
 * Marca que se le devolvió al cliente la plata que había quedado en la caja.
 *
 * No mueve el cajón: sacar el efectivo es un acto de una persona y puede pasar
 * en otro turno o por otro medio del que entró. Esto cierra el recordatorio y
 * deja quién lo cerró.
 *
 * Lo puede hacer el vendedor: es el que está en el mostrador cuando el cliente
 * viene a buscar su plata, y no poder cerrarlo sería peor que el control.
 */
export async function marcarDevueltaAccion(
  _previo: EstadoFiado,
  datos: FormData,
): Promise<EstadoFiado> {
  const sesion = await auth();
  if (!sesion?.user) return { error: 'Se cerró la sesión. Volvé a entrar.' };

  const id = String(datos.get('devolucionId') ?? '');
  if (!z.string().uuid().safeParse(id).success) {
    return { error: 'No se reconoce esa devolución.' };
  }

  try {
    const d = await marcarDevuelta(db, {
      id,
      usuarioId: sesion.user.id,
      nota: String(datos.get('nota') ?? '').trim() || null,
    });

    refrescar();
    return { ok: `Anotado: se le devolvieron ${formatearARS(d.montoCentavos)}.` };
  } catch (error) {
    if (error instanceof ErrorDevolucion) return { error: error.message };
    console.error('[fiado] Falló al marcar la devolución:', error);
    return { error: 'No se pudo registrar la devolución.' };
  }
}

export async function crearClienteAccion(
  _previo: EstadoFiado,
  datos: FormData,
): Promise<EstadoFiado> {
  const sesion = await auth();
  if (!sesion?.user) return { error: 'Se cerró la sesión. Volvé a entrar.' };

  const validado = leerCliente(datos);
  if (!validado.success) return { error: 'Falta el nombre del cliente.' };

  try {
    const c = await crearCliente(db, validado.data);
    refrescar();
    return { ok: `«${c.nombre}» quedó cargado.`, clienteId: c.id };
  } catch (error) {
    if (error instanceof ErrorCliente) return { error: error.message };
    console.error('[clientes] Falló el alta:', error);
    return { error: 'No se pudo cargar el cliente.' };
  }
}

export async function editarClienteAccion(
  _previo: EstadoFiado,
  datos: FormData,
): Promise<EstadoFiado> {
  const sesion = await auth();
  if (!sesion?.user) return { error: 'Se cerró la sesión. Volvé a entrar.' };

  const id = String(datos.get('clienteId') ?? '');
  if (!z.string().uuid().safeParse(id).success) return { error: 'No se reconoce ese cliente.' };

  const validado = leerCliente(datos);
  if (!validado.success) return { error: 'Falta el nombre del cliente.' };

  try {
    await editarCliente(db, id, validado.data);
    refrescar();
    return { ok: 'Datos guardados.' };
  } catch (error) {
    if (error instanceof ErrorCliente) return { error: error.message };
    console.error('[clientes] Falló la edición:', error);
    return { error: 'No se pudieron guardar los datos.' };
  }
}

/*
 * Con qué se puede pagar una cuota.
 *
 * `dolares` y `cheque` están porque el cliente paga con lo que tiene, y eso vale
 * para cualquier producto. `cuenta_corriente` no: una deuda no se paga con más
 * deuda, y el dominio también lo rechaza.
 */
const mediosDeCobro = z.enum([
  'efectivo',
  'dolares',
  'transferencia',
  'debito',
  'credito',
  'mercadopago',
  'cheque',
]);

/**
 * Cobra a cuenta de una deuda. La plata entra a la caja del turno, así que hace
 * falta que haya una caja abierta: si no, el arqueo del día no cerraría.
 */
export async function cobrarFiadoAccion(
  _previo: EstadoFiado,
  datos: FormData,
): Promise<EstadoFiado> {
  const sesion = await auth();
  if (!sesion?.user) return { error: 'Se cerró la sesión. Volvé a entrar.' };
  if (!puede(sesion.user.rol, 'fiado.cobrar')) {
    return { error: 'No tenés permiso para cobrar fiado.' };
  }

  const customerId = String(datos.get('clienteId') ?? '');
  if (!z.string().uuid().safeParse(customerId).success) {
    return { error: 'No se reconoce ese cliente.' };
  }

  const medio = mediosDeCobro.safeParse(String(datos.get('medio') ?? 'efectivo'));
  if (!medio.success) return { error: 'Ese medio de pago no sirve para cobrar fiado.' };

  // A cuál de las dos deudas se imputa. Por omisión la de pesos, que es la de
  // siempre: una pantalla vieja que no manda el campo sigue cobrando pesos.
  const monedaDeuda = String(datos.get('monedaDeuda') ?? 'ARS') === 'USD' ? 'USD' : 'ARS';

  let montoCentavos: number;
  try {
    montoCentavos = aCentavos(String(datos.get('monto') ?? ''));
  } catch (error) {
    return {
      error: error instanceof ErrorDinero ? 'Escribí cuánto está pagando.' : 'Monto inválido.',
    };
  }

  const caja = await sesionAbierta(db, config().POS_TERMINAL);
  if (!caja) {
    return { error: 'No hay una caja abierta. Abrila antes de recibir la plata.' };
  }

  /*
   * La cotización se busca solo cuando el medio y la deuda no son de la misma
   * moneda: una cuota en dólares pagada por transferencia, o una deuda en pesos
   * pagada con billetes verdes. Pagar dólares con dólares, o pesos con pesos, no
   * necesita ninguna conversión y no tiene por qué depender de que el dólar esté
   * cargado.
   */
  /*
   * El recargo de este cobro, ya calculado por la pantalla.
   *
   * Viaja como monto y no como porcentaje: lo que se guarda es el hecho. El
   * motivo es obligatorio cuando hay recargo —lo exige el dominio y lo exige
   * la base— porque un número sin explicación no se le puede justificar al
   * cliente que lo reclama seis meses después.
   */
  const recargoCentavos = Math.max(0, Math.round(Number(datos.get('recargo') ?? 0) || 0));
  const motivoCrudo = String(datos.get('recargoMotivo') ?? '');
  const recargoMotivo = esMotivoDeRecargo(motivoCrudo) ? motivoCrudo : null;
  if (recargoCentavos > 0 && !recargoMotivo) {
    return { error: 'Elegí por qué se cobra el recargo.' };
  }

  const pagaConDolares = medio.data === 'dolares';
  const necesitaCotizacion = pagaConDolares !== (monedaDeuda === 'USD');
  const cotizacion = necesitaCotizacion ? await cotizacionVigente(db) : null;

  /*
   * El `try` abraza **solo** el cobro, y por una razón concreta.
   *
   * Antes abrazaba también lo de abajo —el refresco de las pantallas y el
   * armado del mensaje—, y cualquier cosa que fallara después de que la
   * transacción cerrara caía en el mismo `catch`, que contesta «No se tocó
   * nada: probá de nuevo». El pago estaba cobrado y el papel decía lo
   * contrario: el mostrador lo cargaba otra vez, la clave de idempotencia lo
   * frenaba, y el cliente se iba sin recibo con la cuota ya pagada. Es
   * exactamente lo que se reportó del local.
   */
  let r;
  try {
    r = await cobrarFiado(db, {
      customerId,
      montoCentavos,
      recargoCentavos,
      recargoMotivo,
      monedaDeuda,
      cotizacionCentavos: cotizacion?.valorCentavos ?? null,
      medio: medio.data,
      cashSessionId: caja.id,
      usuarioId: sesion.user.id,
      // Una clave por envío: reintentar el formulario no cobra dos veces, y dos
      // pagos iguales el mismo día siguen siendo dos pagos.
      idempotencyKey: String(datos.get('clave') ?? randomUUID()),
      nota: String(datos.get('nota') ?? '').trim() || null,
    });
  } catch (error) {
    if (error instanceof ErrorFiado) return { error: error.message };
    console.error('[fiado] Falló el cobro:', error);
    return { error: 'No se pudo registrar el cobro. No se tocó nada: probá de nuevo.' };
  }

  /*
   * De acá para abajo el pago ya está cobrado y nada puede devolver un error
   * que diga lo contrario. Si el refresco falla, el pago sigue estando: se
   * anota en el log y la pantalla se entera en la próxima navegación.
   */
  try {
    refrescar();
    revalidatePath('/caja');
  } catch (error) {
    console.error('[fiado] El cobro entró pero falló el refresco de las pantallas:', error);
  }

  {
    /*
     * Un cobro que ya existía no se anuncia como cobrado.
     *
     * La clave de idempotencia está para que un reintento no cobre dos veces, y
     * eso funciona. Lo que no puede pasar es que la pantalla diga «Cobrado
     * $10.000» cuando no entró nada: el mostrador cree que cobró, al cajón le
     * sobra la plata y la deuda del cliente sigue arriba. Pasó de verdad —dos
     * pagos seguidos desde la misma tarjeta— y lo encontró el recorrido a mano.
     */
    if (r.yaExistia) {
      return {
        // El id va igual: el pago existe, y lo que el cliente está esperando es
        // su recibo. Sin esto, el único cobro que de verdad entró era el único
        // que no se podía imprimir.
        pagoId: r.id,
        error:
          'Ese pago ya estaba registrado, así que no se cobró de nuevo. ' +
          'El recibo es el de abajo. Si el cliente está pagando otra vez, cargalo de nuevo.',
      };
    }

    /*
     * El mensaje habla en la moneda de la deuda que se cobró, y aclara lo que
     * entró a la caja cuando son distintas: «cobré US$ 200» y «entraron
     * $314.200» son dos hechos y el que cierra la caja necesita los dos.
     */
    const cifra = r.monedaDeuda === 'USD' ? formatearUSD : formatearARS;
    const enCaja =
      r.montoCajaCentavos !== r.montoCentavos
        ? ` Entraron ${r.monedaDeuda === 'USD' ? formatearARS(r.montoCajaCentavos) : formatearUSD(r.montoCajaCentavos)} a la caja.`
        : '';

    // Con recargo son dos números y los dos importan: lo que entregó y lo
    // que le bajó la deuda. Decir solo el primero haría creer que pagó más
    // de lo que descontó.
    const conRecargo =
      r.recargoCentavos > 0
        ? ` Entregó ${cifra(r.montoCentavos + r.recargoCentavos)}, con ${cifra(r.recargoCentavos)} de recargo.`
        : '';

    return {
      // El id va siempre, haya pedido o no el recibo al cobrar: si el cliente
      // lo pide después de guardar, el enlace tiene que estar ahí y no obligar
      // a buscar el pago en la ficha.
      pagoId: r.id,
      ok:
        r.saldoCentavos === 0
          ? `Cobrado ${cifra(r.montoCentavos)}.${conRecargo}${enCaja} Quedó al día${r.monedaDeuda === 'USD' ? ' con los dólares' : ''}.`
          : `Cobrado ${cifra(r.montoCentavos)}.${conRecargo}${enCaja} Le queda una deuda de ${cifra(r.saldoCentavos)}.`,
    };
  }
}

/**
 * Carga el saldo de una ficha de papel.
 *
 * Es la puerta de entrada de la libreta al sistema, y por eso es del dueño: es
 * declarar una deuda que nadie más vio nacer.
 */
export async function migrarFichaAccion(
  _previo: EstadoFiado,
  datos: FormData,
): Promise<EstadoFiado> {
  const sesion = await auth();
  if (!sesion?.user) return { error: 'Se cerró la sesión. Volvé a entrar.' };
  if (!puede(sesion.user.rol, 'fiado.crear')) {
    return { error: 'Cargar una ficha de papel lo hace el dueño.' };
  }

  const customerId = String(datos.get('clienteId') ?? '');
  if (!z.string().uuid().safeParse(customerId).success) {
    return { error: 'No se reconoce ese cliente.' };
  }

  /*
   * El saldo anterior puede ser cero: cuando el cuaderno empieza de cero, lo
   * que hay para cargar son las compras. El dominio rechaza el caso de que no
   * haya ni una cosa ni la otra.
   */
  const crudo = String(datos.get('saldo') ?? '').trim();
  let saldoCentavos = 0;
  if (crudo !== '') {
    try {
      saldoCentavos = aCentavos(crudo);
    } catch {
      return { error: `«${crudo}» no es un saldo.` };
    }
  }

  /*
   * Las entregas se vuelven a leer acá aunque la pantalla ya las haya leído:
   * lo que llega del navegador es texto, y la lectura del servidor es la que
   * decide. Si algún renglón no se entiende no se carga nada —media libreta
   * cargada es peor que ninguna, porque el saldo igual queda escrito y nadie
   * se entera de lo que falta—.
   */
  const lectura = leerLibreta(String(datos.get('entregas') ?? ''));
  if (lectura.conProblema > 0) {
    const malos = lectura.lineas.filter((l) => l.problema);
    return {
      error:
        `No pude leer ${malos.length} ${malos.length === 1 ? 'renglón' : 'renglones'}: ` +
        malos.map((l) => `«${l.texto}» (${l.problema})`).join('; '),
    };
  }

  try {
    const cuenta = await migrarFichaDePapel(db, {
      customerId,
      saldoCentavos,
      usuarioId: sesion.user.id,
      nota: String(datos.get('nota') ?? '').trim() || null,
      entregas: lectura.entregas,
      compras: lectura.compras.map((c) => ({
        fecha: c.fecha,
        fechaEstimada: c.fechaEstimada,
        montoCentavos: c.montoCentavos,
        detalle: c.renglones.map((r) => r.texto).join('\n'),
      })),
    });

    refrescar();
    /*
     * Este texto casi no se ve, y está bien: al refrescar, la ficha se dibuja
     * con la deuda puesta y el formulario desaparece porque ya no corresponde.
     * La confirmación que queda es la pantalla —el saldo, la marca de que vino
     * de la libreta y las entregas listadas—, que dura y se puede revisar.
     */
    const partes = [`Ficha cargada: debe ${formatearARS(cuenta.saldoCentavos)}.`];
    if (cuenta.comprasCargadas > 0) {
      partes.push(
        `Se guardaron ${cuenta.comprasCargadas} compras por ${formatearARS(lectura.totalComprasCentavos)}`,
      );
    }
    if (cuenta.entregasCargadas > 0) {
      partes.push(
        `${cuenta.comprasCargadas > 0 ? 'y' : 'Se guardaron'} ${cuenta.entregasCargadas} entregas por ${formatearARS(lectura.totalCentavos)}.`,
      );
    }
    return { ok: partes.join(' ') };
  } catch (error) {
    if (error instanceof ErrorFiado) return { error: error.message };
    console.error('[fiado] Falló la migración:', error);
    return { error: 'No se pudo cargar la ficha.' };
  }
}

/**
 * El cliente trajo mercadería de vuelta.
 *
 * Vuelve al stock y se le descuenta de la deuda, en una sola transacción. No
 * es un pago: no entró plata, entraron cosas, así que no toca ninguna caja.
 */
export async function registrarDevolucionAccion(
  _previo: EstadoFiado,
  datos: FormData,
): Promise<EstadoFiado> {
  const sesion = await auth();
  if (!sesion?.user) return { error: 'Se cerró la sesión. Volvé a entrar.' };
  if (!puede(sesion.user.rol, 'venta.anular')) {
    return { error: 'Registrar una devolución lo hace el dueño.' };
  }

  const customerId = String(datos.get('clienteId') ?? '');
  if (!z.string().uuid().safeParse(customerId).success) {
    return { error: 'No se reconoce ese cliente.' };
  }

  const esquema = z
    .array(
      z.object({
        productId: z.string().uuid(),
        cantidad: z.number().int().positive(),
        montoCentavos: z.number().int().positive(),
      }),
    )
    .min(1);

  let renglones: z.infer<typeof esquema>;
  try {
    renglones = esquema.parse(JSON.parse(String(datos.get('renglones') ?? '[]')));
  } catch {
    return { error: 'No se entiende qué se devolvió. Revisá las unidades y los importes.' };
  }

  try {
    const r = await registrarMercaderiaDevuelta(db, {
      customerId,
      renglones,
      usuarioId: sesion.user.id,
      nota: String(datos.get('nota') ?? '').trim() || null,
    });

    refrescar();
    return {
      ok:
        `Devolución registrada por ${formatearARS(r.totalCentavos)}. ` +
        `Volvió al stock y queda debiendo ${formatearARS(r.saldoCentavos)}.`,
    };
  } catch (error) {
    if (error instanceof ErrorFiado) return { error: error.message };
    if (error instanceof ErrorStock) return { error: error.message };
    console.error('[fiado] Falló la devolución:', error);
    return { error: 'No se pudo registrar la devolución.' };
  }
}

/**
 * Pagó antes de tiempo: se le saca el recargo por financiar.
 *
 * El teléfono valió lo que valió —la venta no se toca—; lo que se saca es el
 * precio de haberlo pagado en el tiempo, que ya no corresponde. No es un pago:
 * no entró plata, se dejó de cobrar algo, así que no toca ninguna caja.
 */
export async function quitarRecargoAccion(
  _previo: EstadoFiado,
  datos: FormData,
): Promise<EstadoFiado> {
  const sesion = await auth();
  if (!sesion?.user) return { error: 'Se cerró la sesión. Volvé a entrar.' };
  if (!puede(sesion.user.rol, 'venta.anular')) {
    return { error: 'Sacarle el recargo a una venta lo hace el dueño.' };
  }

  const saleId = String(datos.get('saleId') ?? '');
  if (!z.string().uuid().safeParse(saleId).success) {
    return { error: 'No se reconoce esa venta.' };
  }

  let montoCentavos: number;
  try {
    montoCentavos = aCentavos(String(datos.get('monto') ?? ''));
  } catch (error) {
    if (error instanceof ErrorDinero) return { error: error.message };
    throw error;
  }

  try {
    const r = await quitarRecargoDeFinanciacion(db, {
      saleId,
      montoCentavos,
      usuarioId: sesion.user.id,
      nota: String(datos.get('nota') ?? '').trim() || null,
    });

    const cifra = r.moneda === 'USD' ? formatearUSD : formatearARS;
    refrescar();
    return {
      ok:
        `Se le sacaron ${cifra(r.montoCentavos)} de recargo de la venta ${r.venta}. ` +
        (r.saldoCentavos === 0
          ? 'No queda debiendo nada.'
          : `Queda debiendo ${cifra(r.saldoCentavos)}.`),
    };
  } catch (error) {
    if (error instanceof ErrorFiado) return { error: error.message };
    console.error('[fiado] Falló la quita del recargo:', error);
    return { error: 'No se pudo sacar el recargo.' };
  }
}

/** Pone o saca el tope de fiado de un cliente. Vacío es sin tope. */
export async function ponerLimiteAccion(
  _previo: EstadoFiado,
  datos: FormData,
): Promise<EstadoFiado> {
  const sesion = await auth();
  if (!sesion?.user) return { error: 'Se cerró la sesión. Volvé a entrar.' };
  if (!puede(sesion.user.rol, 'fiado.crear')) {
    return { error: 'El límite de fiado lo pone el dueño.' };
  }

  const customerId = String(datos.get('clienteId') ?? '');
  if (!z.string().uuid().safeParse(customerId).success) {
    return { error: 'No se reconoce ese cliente.' };
  }

  const crudo = String(datos.get('limite') ?? '').trim();
  let limiteCentavos: number | null = null;
  if (crudo !== '') {
    try {
      limiteCentavos = aCentavos(crudo);
    } catch {
      return { error: `«${crudo}» no es un monto.` };
    }
  }

  try {
    await ponerLimite(db, { customerId, limiteCentavos, usuarioId: sesion.user.id });
    refrescar();
    return {
      ok:
        limiteCentavos === null
          ? 'Sin tope: se le puede fiar lo que sea.'
          : `Tope de fiado en ${formatearARS(limiteCentavos)}.`,
    };
  } catch (error) {
    if (error instanceof ErrorFiado) return { error: error.message };
    console.error('[fiado] Falló el límite:', error);
    return { error: 'No se pudo guardar el límite.' };
  }
}
