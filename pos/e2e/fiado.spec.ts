import { expect, test, type Page } from '@playwright/test';

/**
 * Clientes y fiado, de punta a punta.
 *
 * Necesita la base migrada y sembrada:
 *   npm run db:migrate && npm run db:seed -- --reset
 *
 * Corren en serie y comparten el turno: el fiado nace en una venta y se cobra
 * después, que es exactamente lo que pasa en el mostrador.
 */

const EMAIL = 'lucas@lucasinnovaciones.com.ar';
const PASSWORD = process.env.SEED_PASSWORD_DUENIO ?? 'lucas-desarrollo-2026';
const PIN = process.env.SEED_PIN_VENDEDOR ?? '4827';

test.describe.configure({ mode: 'serial' });

/*
 * El recibo del pago se manda a imprimir solo, igual que el comprobante de
 * venta. En las pruebas se lo deja pasar: `window.print()` en un navegador sin
 * pantalla cuelga la pestaña y no prueba nada.
 */
test.beforeEach(async ({ context }) => {
  await context.addInitScript(() => {
    window.print = () => {};
  });
});

async function entrarComoDuenio(page: Page) {
  await page.goto('/ingresar');
  await page.getByRole('tab', { name: 'Dueño' }).click();
  await page.getByLabel('Email').fill(EMAIL);
  await page.getByLabel('Contraseña').fill(PASSWORD);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: 'Estado del sistema' })).toBeVisible();
}

async function asegurarCajaAbierta(page: Page) {
  await page.goto('/caja');
  if (
    await page
      .getByRole('button', { name: 'Abrir caja' })
      .isVisible()
      .catch(() => false)
  ) {
    await page.getByLabel('Efectivo inicial').fill('0');
    await page.getByRole('button', { name: 'Abrir caja' }).click();
  }
  await expect(page.getByText('Turno abierto')).toBeVisible();
}

async function elegirCliente(page: Page, nombre: string) {
  const opciones = await page.locator('#cliente option').allTextContents();
  const i = opciones.findIndex((t) => t.includes(nombre));
  expect(i).toBeGreaterThan(-1);
  await page.locator('#cliente').selectOption({ index: i });
}

/**
 * Los clientes de prueba llevan un sufijo por corrida: la base no se vacía entre
 * corridas y un teléfono repetido es, con razón, un error de carga.
 */
const SUFIJO = Date.now().toString().slice(-5);
const CLIENTE = `Rubén de los tests ${SUFIJO}`;
const TELEFONO = `3573 4${SUFIJO}`;
const DE_LA_LIBRETA = `Doña de la libreta ${SUFIJO}`;

test('se carga un cliente nuevo desde el fichero', async ({ page }) => {
  await entrarComoDuenio(page);
  await page.goto('/clientes');

  await page.getByRole('button', { name: '+ Cliente nuevo' }).click();
  await page.getByLabel('Nombre y apellido').fill(CLIENTE);
  await page.getByLabel('Teléfono').fill(TELEFONO);
  await page.getByRole('button', { name: 'Guardar' }).click();

  await expect(page.getByText(`«${CLIENTE}» quedó cargado`)).toBeVisible();
  await expect(page.getByRole('link', { name: CLIENTE })).toBeVisible();
});

test('el mismo teléfono no se puede cargar dos veces', async ({ page }) => {
  // Dos fichas del mismo cliente son dos deudas que no se ven juntas.
  await entrarComoDuenio(page);
  await page.goto('/clientes');

  await page.getByRole('button', { name: '+ Cliente nuevo' }).click();
  await page.getByLabel('Nombre y apellido').fill(`Otro con el mismo número ${SUFIJO}`);
  await page.getByLabel('Teléfono').fill(`0${TELEFONO.replace(/\s/g, '')}`);
  await page.getByRole('button', { name: 'Guardar' }).click();

  await expect(page.getByText(new RegExp(`ya es de «${CLIENTE}»`))).toBeVisible();
});

test('fiar deja la deuda registrada y no mueve plata', async ({ page, context }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);

  // El comprobante se manda a imprimir solo; acá se lo deja pasar.
  await context.addInitScript(() => {
    window.print = () => {};
  });

  await page.goto('/vender');

  await page.getByPlaceholder('Buscar por nombre').fill('vidrio templado');
  await page
    .getByRole('button', { name: /Vidrio templado/ })
    .first()
    .waitFor();
  await page.getByPlaceholder('Buscar por nombre').press('Enter');

  await elegirCliente(page, CLIENTE);

  await page.getByRole('button', { name: /^Cobrar/ }).click();
  const cobro = page.getByRole('dialog', { name: 'Cobrar' });
  await cobro.getByRole('button', { name: '+ Cuenta corriente' }).click();

  await expect(cobro.getByText(/Le vas a fiar/)).toBeVisible();
  await expect(cobro.getByText(/Es la primera vez que le fiás/)).toBeVisible();

  /*
   * Fiado «cuando pueda», sin cuotas: el papel del cliente no habla de la
   * deuda —a propósito— así que el acuerdo es lo único firmado que queda. Sale
   * en el mismo documento que la boleta, sin un segundo botón: si dependiera de
   * que alguien se acuerde, el cliente se iría con el teléfono sin firmar nada.
   */
  const [papeles] = await Promise.all([
    context.waitForEvent('page'),
    cobro.getByRole('button', { name: /Confirmar venta/ }).click(),
  ]);
  await expect(page.getByText('Buscá un producto')).toBeVisible({ timeout: 15_000 });

  await papeles.waitForLoadState('domcontentloaded');
  await expect(papeles.locator('.hoja')).toHaveCount(2);
  const papel = (await papeles.locator('.hoja').nth(1).innerText()).replace(/\u00a0/g, ' ');

  expect(papel).toContain('ACUERDO DE PAGO');
  expect(papel).toContain('sin fechas pactadas');
  expect(papel).toContain('Queda debiendo');
  expect(papel).toContain('$ 5.000,00');
  expect(papel).toContain('No se pactaron fechas de pago');
  expect(papel).toContain('Firma del cliente');

  await page.goto('/fiado');
  const fila = page.getByRole('listitem').filter({ hasText: CLIENTE });
  await expect(fila).toContainText('$ 5.000,00');
});

test('cobrar el fiado baja la deuda y entra a la caja', async ({ page }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/fiado');

  const fila = page.getByRole('listitem').filter({ hasText: CLIENTE });
  await fila.getByRole('button', { name: 'Recibir un pago' }).click();
  await fila.getByLabel('¿Cuánto paga?').fill('2000');
  await fila.getByLabel('Nota (opcional)').fill('A cuenta');
  await fila.getByRole('button', { name: 'Registrar el pago' }).click();

  await expect(page.getByText(/Cobrado .* Le queda una deuda de/)).toBeVisible();
  await expect(page.getByRole('listitem').filter({ hasText: CLIENTE })).toContainText('$ 3.000,00');

  // Y la plata está en la caja del turno.
  await page.goto('/caja');
  await expect(page.getByText('Efectivo esperado')).toBeVisible();
});

test('el tope frena la venta antes de que entre', async ({ page }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);

  // Tope por debajo de lo que ya debe.
  await page.goto('/clientes');
  await page.getByRole('link', { name: CLIENTE }).click();
  await page.waitForURL(/\/clientes\//);
  await page.getByLabel('Hasta cuánto se le puede fiar').fill('1000');
  await page.getByRole('button', { name: 'Guardar el tope' }).click();
  await expect(page.getByText(/Tope de fiado en/)).toBeVisible();

  await page.goto('/vender');
  await page.getByPlaceholder('Buscar por nombre').fill('vidrio templado');
  await page
    .getByRole('button', { name: /Vidrio templado/ })
    .first()
    .waitFor();
  await page.getByPlaceholder('Buscar por nombre').press('Enter');
  await elegirCliente(page, CLIENTE);

  await page.getByRole('button', { name: /^Cobrar/ }).click();
  const cobro = page.getByRole('dialog', { name: 'Cobrar' });
  await cobro.getByRole('button', { name: '+ Cuenta corriente' }).click();

  // La pantalla avisa antes…
  await expect(cobro.getByText(/Se pasa del tope/)).toBeVisible();

  // …y el servidor no lo deja pasar igual.
  await cobro.getByRole('button', { name: /Confirmar venta/ }).click();
  await expect(cobro.getByText(/su límite es/)).toBeVisible();

  // Lo dejamos sin tope para los tests que sigan.
  await page.goto('/clientes');
  await page.getByRole('link', { name: CLIENTE }).click();
  await page.waitForURL(/\/clientes\//);
  await page.getByLabel('Hasta cuánto se le puede fiar').fill('');
  await page.getByRole('button', { name: 'Guardar el tope' }).click();
  await expect(page.getByText(/Sin tope/)).toBeVisible();
});

test('el vendedor fía y recibe pagos', async ({ page }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);

  await page.goto('/ingresar');
  await page.getByLabel('PIN').fill(PIN);
  await page.getByRole('button', { name: 'Entrar' }).click();
  await expect(page.getByRole('heading', { name: 'Estado del sistema' })).toBeVisible();

  await page.goto('/vender');
  await page.getByPlaceholder('Buscar por nombre').fill('vidrio templado');
  await page
    .getByRole('button', { name: /Vidrio templado/ })
    .first()
    .waitFor();
  await page.getByPlaceholder('Buscar por nombre').press('Enter');

  await page.getByRole('button', { name: /^Cobrar/ }).click();
  const cobro = page.getByRole('dialog', { name: 'Cobrar' });
  // Fiar dejó de ser del dueño: el fiado es el corazón del mostrador y mandar
  // al cliente a esperar era el motivo por el que se seguía usando la libreta.
  await expect(cobro.getByRole('button', { name: '+ Cuenta corriente' })).toBeVisible();
  await cobro.getByRole('button', { name: 'Volver' }).click();

  // Y cobrar, como siempre.
  await page.goto('/fiado');
  const fila = page.getByRole('listitem').filter({ hasText: CLIENTE });
  await expect(fila.getByRole('button', { name: 'Recibir un pago' })).toBeVisible();
});

test('la ficha de papel entra una sola vez', async ({ page }) => {
  await entrarComoDuenio(page);
  await page.goto('/clientes');

  await page.getByRole('button', { name: '+ Cliente nuevo' }).click();
  await page.getByLabel('Nombre y apellido').fill(DE_LA_LIBRETA);
  await page.getByRole('button', { name: 'Guardar' }).click();
  await expect(page.getByText(/quedó cargado/)).toBeVisible();

  await page.getByRole('link', { name: DE_LA_LIBRETA }).click();
  await page.waitForURL(/\/clientes\//);

  await page.getByRole('button', { name: 'Cargar una ficha de papel' }).click();
  await page.getByLabel(/Saldo anterior/).fill('45000');
  await page.getByLabel('De dónde sale (opcional)').fill('Libreta, hoja 12');
  await page.getByRole('button', { name: 'Cargar la ficha' }).click();

  // La ficha desaparece de la pantalla porque ya no corresponde: lo que queda
  // es la deuda cargada y la marca de que vino de la libreta.
  await expect(page.getByText('Viene de una ficha de papel migrada')).toBeVisible();
  await expect(page.getByText('$ 45.000,00')).toBeVisible();

  await page.reload();
  await expect(page.getByText('Viene de una ficha de papel migrada')).toBeVisible();

  // Ya no se ofrece de nuevo: sumar dos veces la misma deuda es el error a evitar.
  await expect(page.getByRole('button', { name: 'Cargar una ficha de papel' })).toHaveCount(0);
});

/**
 * La libreta de un cliente de cuenta corriente, con sus entregas.
 *
 * El caso que lo pidió: un cliente que compra al por mayor y viene pagando
 * desde junio. Lo que importa es que su historia no se pierda al entrar al
 * sistema —«¿cuándo pagó la última vez?» es lo que se mira antes de
 * reclamarle— y que esa plata vieja no se cuente como ingreso de hoy.
 *
 * Las entregas están copiadas de la libreta de verdad, con sus asteriscos y
 * su «tranferencia» sin la s.
 */
test('la libreta entra con sus entregas, y no las cuenta como plata de hoy', async ({ page }) => {
  const MAYORISTA = `Uriel de prueba ${SUFIJO}`;
  await entrarComoDuenio(page);
  await page.goto('/clientes');

  await page.getByRole('button', { name: '+ Cliente nuevo' }).click();
  await page.getByLabel('Nombre y apellido').fill(MAYORISTA);
  await page.getByRole('button', { name: 'Guardar' }).click();
  await expect(page.getByText(/quedó cargado/)).toBeVisible();

  await page.getByRole('link', { name: MAYORISTA }).click();
  await page.waitForURL(/\/clientes\//);
  await page.getByRole('button', { name: 'Cargar una ficha de papel' }).click();
  await page.getByLabel(/Saldo anterior/).fill('205500');

  // Un renglón sin fecha frena todo, y lo dice antes de mandar nada.
  await page.getByLabel('La libreta').fill('*ENTREGA $97.000*');
  await expect(page.getByText(/no lo entendí/)).toBeVisible();
  await expect(page.getByText(/Falta la fecha/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Cargar la ficha' })).toBeDisabled();

  // Con las fechas puestas, dice qué leyó antes de guardar.
  await page
    .getByLabel('La libreta')
    .fill(
      [
        '1 x Auricular NETMAK NM Live *$22.000*',
        '1 x Silla oficina *$87.000*',
        '*ENTREGA $22.000 (16/6/26)*',
        '1 x Glass *$3.500*',
        '*ENTREGA $21.000 (19/06/26) (efectivo)*',
        '*ENTREGA $44.000 (19/06/26) (tranferencia)*',
        '*ENTREGA $50.000 (27/10/26) (tranferencia)*',
        '1 x power bank IBEK *$36.000*',
      ].join('\n'),
    );
  await expect(
    page.getByText(/Leí 3 compras por .*148\.500.*4 entregas por .*137\.000/s),
  ).toBeVisible();
  // La del final no tiene entrega debajo: lo dice en vez de inventar la fecha.
  await expect(page.getByText(/queda con la fecha de la última entrega/)).toBeVisible();

  await page.getByRole('button', { name: 'Cargar la ficha' }).click();

  /*
   * La confirmación es la ficha misma, no un cartel: al cargarla, la pantalla
   * se vuelve a dibujar con la deuda puesta y el formulario desaparece —ya no
   * corresponde—, así que un mensaje dentro del formulario se iría con él.
   */
  await expect(page.getByText('Viene de una ficha de papel migrada')).toBeVisible({
    timeout: 15_000,
  });
  // 205.500 + 148.500 de compras − 137.000 de entregas = 217.000.
  await expect(page.getByText('$ 217.000,00').first()).toBeVisible();

  // Las compras quedaron, con su detalle a la vista.
  const compras = page.getByRole('listitem').filter({ hasText: 'Compra de la libreta' });
  await expect(compras).toHaveCount(3);
  await compras.first().getByText('Ver qué se llevó').click();
  await expect(compras.first()).toContainText('power bank IBEK');
  await expect(compras.first()).toContainText('fecha aproximada');

  // Y las entregas, con su fecha y su medio, y se reimprimen. Se filtran por
  // el enlace del recibo: «Compra de la libreta» también dice «la libreta».
  const movimientos = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name: 'Imprimir recibo' }) });
  await expect(movimientos).toHaveCount(4);
  await expect(movimientos.filter({ hasText: '16/06/2026' })).toContainText('Efectivo');
  await expect(movimientos.filter({ hasText: '27/10/2026' })).toContainText('Transferencia');
  await expect(movimientos.first().getByRole('link', { name: 'Imprimir recibo' })).toBeVisible();

  // Ya cargada, no se ofrece de nuevo: sumar dos veces la misma deuda es el
  // error a evitar, y ahora lo que lo impide es la marca y no el saldo.
  await expect(page.getByRole('button', { name: 'Cargar una ficha de papel' })).toHaveCount(0);

  /*
   * Y lo que importa de los números: esa plata entró meses atrás y fuera del
   * sistema. Contarla en el reporte sería inventar un ingreso que ninguna
   * sesión de caja respalda.
   */
  await page.goto('/reportes');
  await expect(page.getByText(/137\.000/)).toHaveCount(0);
});

/**
 * La libreta de un cliente que ya venía comprando en el sistema.
 *
 * Pasó de verdad: el cliente volvió al local y se llevó mercadería antes de
 * que nadie cargara su libreta. Esas ventas sacaron la cuenta de cero y, con
 * la regla vieja, cerraban la única puerta que había para meter el saldo
 * viejo. Lo que impide cargarla dos veces es la marca de la cuenta.
 */
test('la libreta entra aunque el cliente ya tenga ventas, y se suma', async ({ page }) => {
  const CLIENTE = `Uriel con ventas ${SUFIJO}`;
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);

  await page.goto('/clientes');
  await page.getByRole('button', { name: '+ Cliente nuevo' }).click();
  await page.getByLabel('Nombre y apellido').fill(CLIENTE);
  await page.getByRole('button', { name: 'Guardar' }).click();
  await expect(page.getByText(/quedó cargado/)).toBeVisible();

  // Después una venta fiada de verdad, como las tres de octubre.
  await page.addInitScript(() => {
    window.print = () => {};
  });
  await page.goto('/vender');
  await page.getByPlaceholder('Buscar por nombre').fill('vidrio templado');
  await page
    .getByRole('button', { name: /Vidrio templado/ })
    .first()
    .waitFor();
  await page.getByPlaceholder('Buscar por nombre').press('Enter');
  await elegirCliente(page, CLIENTE);
  await page.getByRole('button', { name: /^Cobrar/ }).click();
  const cobro = page.getByRole('dialog', { name: 'Cobrar' });
  await cobro.getByRole('button', { name: '+ Cuenta corriente' }).click();
  await cobro.getByRole('button', { name: /Confirmar venta/ }).click();
  await expect(page.getByText('Buscá un producto')).toBeVisible({ timeout: 15_000 });

  await page.goto('/clientes');
  await page.getByRole('link', { name: CLIENTE }).click();
  await page.waitForURL(/\/clientes\//);

  // La cuenta ya no está en cero, y el formulario sigue estando.
  const ficha = page.getByRole('button', { name: 'Cargar una ficha de papel' });
  await expect(ficha).toBeVisible();
  await ficha.click();

  // Avisa lo que ya debe, para que no se escriba el total del cuaderno.
  await expect(page.getByText(/Esta cuenta ya debe/)).toBeVisible();
  await page.getByLabel(/Saldo anterior/).fill('100000');
  await expect(page.getByText(/que ya debe \+/)).toBeVisible();

  await page.getByRole('button', { name: 'Cargar la ficha' }).click();
  await expect(page.getByText('Viene de una ficha de papel migrada')).toBeVisible({
    timeout: 15_000,
  });

  // La venta sigue contada: el saldo es la suma, no el reemplazo.
  await expect(page.getByText('$ 105.000,00')).toBeVisible();
});

/**
 * El cliente trae mercadería de vuelta.
 *
 * El caso del mayorista: lleva cosas todas las semanas y cada tanto devuelve
 * lo que no vendió. La pantalla de Devoluciones no sirve —trabaja contra una
 * venta, y lo suyo vino de la libreta—, así que esto entra por su ficha.
 *
 * Lo que importa es que pasen las dos cosas a la vez: la mercadería vuelve al
 * stock y la deuda baja. Y una que no pasa: no entra plata a la caja.
 */
test('la mercadería devuelta vuelve al stock y baja la deuda, sin tocar la caja', async ({
  page,
}) => {
  const CLIENTE = `Mayorista que devuelve ${SUFIJO}`;
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);

  await page.goto('/clientes');
  await page.getByRole('button', { name: '+ Cliente nuevo' }).click();
  await page.getByLabel('Nombre y apellido').fill(CLIENTE);
  await page.getByRole('button', { name: 'Guardar' }).click();
  await expect(page.getByText(/quedó cargado/)).toBeVisible();

  await page.getByRole('link', { name: CLIENTE }).click();
  await page.waitForURL(/\/clientes\//);
  await page.getByRole('button', { name: 'Cargar una ficha de papel' }).click();
  await page.getByLabel(/Saldo anterior/).fill('200000');
  await page.getByRole('button', { name: 'Cargar la ficha' }).click();
  await expect(page.getByText('$ 200.000,00').first()).toBeVisible({ timeout: 15_000 });

  // Cuánto hay en el catálogo antes de que vuelva nada.
  await page.goto('/catalogo');
  await page.getByLabel('Buscar un producto').fill('vidrio templado');
  const ficha = page
    .getByRole('listitem')
    .filter({ hasText: /Vidrio templado/ })
    .first();
  await expect(ficha).toBeVisible();
  const antes = Number((await ficha.innerText()).match(/Quedan (\d+)/)?.[1]);
  expect(antes).toBeGreaterThan(0);

  // Devuelve dos, y se le reconocen $9.000 —no el precio de lista—.
  await page.goBack();
  await page.getByRole('button', { name: 'Devolvió mercadería' }).click();
  await page.getByLabel('Buscar el producto que devolvió').fill('vidrio templado');
  await page
    .getByRole('button', { name: /Vidrio templado/ })
    .first()
    .click();
  await page.getByLabel('Unidades').fill('2');
  await page.getByLabel('Se le descuenta').fill('9000');
  await expect(page.getByText(/Va a quedar debiendo/)).toContainText('191.000');

  await page.getByRole('button', { name: 'Registrar la devolución' }).click();
  await expect(page.getByText(/Devolución registrada/)).toBeVisible({ timeout: 15_000 });

  // La deuda bajó y queda el movimiento con su detalle.
  await expect(page.getByText('$ 191.000,00').first()).toBeVisible();
  const movimiento = page.getByRole('listitem').filter({ hasText: 'Devolución de mercadería' });
  await expect(movimiento).toHaveCount(1);
  await movimiento.getByText('Ver qué devolvió').click();
  await expect(movimiento).toContainText('2 x Vidrio templado');

  // Y el stock subió dos.
  await page.goto('/catalogo');
  await page.getByLabel('Buscar un producto').fill('vidrio templado');
  const despues = page
    .getByRole('listitem')
    .filter({ hasText: /Vidrio templado/ })
    .first();
  await expect(despues).toContainText(`Quedan ${antes + 2}`);
});

/**
 * El papel de la visita completa.
 *
 * La visita del mayorista no es un hecho sino tres: trae mercadería, entrega
 * plata y a veces se lleva algo. El recibo de pago habla de uno solo, y el
 * cliente se iba sin saber con cuánto quedaba. Este comprobante es el que se
 * firma y se lleva: lo que devolvió, lo que entregó y el saldo del final.
 */
test('la visita completa se imprime en un papel: devolvió, entregó y con cuánto se va', async ({
  page,
  context,
}) => {
  const CLIENTE = `Mayorista visita ${SUFIJO}`;
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);

  await page.goto('/clientes');
  await page.getByRole('button', { name: '+ Cliente nuevo' }).click();
  await page.getByLabel('Nombre y apellido').fill(CLIENTE);
  await page.getByRole('button', { name: 'Guardar' }).click();
  await expect(page.getByText(/quedó cargado/)).toBeVisible();

  await page.getByRole('link', { name: CLIENTE }).click();
  await page.waitForURL(/\/clientes\//);
  await page.getByRole('button', { name: 'Cargar una ficha de papel' }).click();
  await page.getByLabel(/Saldo anterior/).fill('500000');
  await page.getByRole('button', { name: 'Cargar la ficha' }).click();
  await expect(page.getByText('$ 500.000,00').first()).toBeVisible({ timeout: 15_000 });

  // Primero trae mercadería: se le reconocen $80.000.
  await page.getByRole('button', { name: 'Devolvió mercadería' }).click();
  await page.getByLabel('Buscar el producto que devolvió').fill('vidrio templado');
  await page
    .getByRole('button', { name: /Vidrio templado/ })
    .first()
    .click();
  await page.getByLabel('Unidades').fill('2');
  await page.getByLabel('Se le descuenta').fill('80000');
  await page.getByRole('button', { name: 'Registrar la devolución' }).click();
  await expect(page.getByText(/Devolución registrada/)).toBeVisible({ timeout: 15_000 });

  // Y después paga una parte: $70.000 por transferencia.
  const url = page.url();
  await page.goto('/fiado');
  const tarjeta = page.getByRole('listitem').filter({ hasText: CLIENTE });
  await tarjeta.getByRole('button', { name: 'Recibir un pago' }).click();
  await tarjeta.getByLabel('¿Cuánto paga?').fill('70000');
  await tarjeta.getByLabel('Con qué').selectOption('transferencia');
  await tarjeta.getByLabel(/Imprimir el recibo/).uncheck();
  await tarjeta.getByRole('button', { name: 'Registrar el pago' }).click();
  await expect(tarjeta.getByText(/Cobrado/)).toBeVisible({ timeout: 15_000 });

  // Un solo papel con las dos cosas, desde el renglón de la devolución.
  await page.goto(url);
  const movimiento = page.getByRole('listitem').filter({ hasText: 'Devolución de mercadería' });
  const [comprobante] = await Promise.all([
    context.waitForEvent('page'),
    movimiento.getByRole('link', { name: 'Imprimir comprobante' }).click(),
  ]);
  await comprobante.waitForURL(/\/comprobante\//, { timeout: 15_000 });

  const papel = (await comprobante.locator('.hoja').innerText()).replace(/\s/g, ' ');
  expect(papel).toContain('COMPROBANTE DE CUENTA');
  expect(papel).toContain(CLIENTE);
  expect(papel).toContain('Devolvió mercadería');
  expect(papel).toContain('2 x Vidrio templado');
  expect(papel).toContain('$ 80.000,00');
  expect(papel).toContain('Entregó');
  expect(papel).toContain('Transferencia');
  expect(papel).toContain('$ 70.000,00');
  // 500.000 − 80.000 − 70.000
  expect(papel).toContain('$ 350.000,00');
  expect(papel).toContain('SALDO QUE QUEDA');
});

test('no se puede descontar más de lo que el cliente debe', async ({ page }) => {
  // El fiado no admite negativos a propósito: «te debo» y «me debes» son dos
  // cosas. Recortar en cero haría desaparecer la plata que el local le queda
  // debiendo, así que el botón no deja.
  const CLIENTE = `Mayorista tope ${SUFIJO}`;
  await entrarComoDuenio(page);

  await page.goto('/clientes');
  await page.getByRole('button', { name: '+ Cliente nuevo' }).click();
  await page.getByLabel('Nombre y apellido').fill(CLIENTE);
  await page.getByRole('button', { name: 'Guardar' }).click();
  await page.getByRole('link', { name: CLIENTE }).click();
  await page.waitForURL(/\/clientes\//);
  await page.getByRole('button', { name: 'Cargar una ficha de papel' }).click();
  await page.getByLabel(/Saldo anterior/).fill('10000');
  await page.getByRole('button', { name: 'Cargar la ficha' }).click();
  await expect(page.getByText('$ 10.000,00').first()).toBeVisible({ timeout: 15_000 });

  await page.getByRole('button', { name: 'Devolvió mercadería' }).click();
  await page.getByLabel('Buscar el producto que devolvió').fill('vidrio templado');
  await page
    .getByRole('button', { name: /Vidrio templado/ })
    .first()
    .click();
  await page.getByLabel('Se le descuenta').fill('50000');

  await expect(page.getByText(/Es más de lo que debe/)).toBeVisible();
  await expect(page.getByRole('button', { name: 'Registrar la devolución' })).toBeDisabled();
});

/*
 * Hallazgo 21 de la auditoría.
 *
 * Anular una venta fiada que el cliente ya pagó en parte dejaba esa plata en la
 * caja sin ninguna pantalla donde se viera: el sistema decía que estaban a mano
 * y el negocio se quedaba con el dinero.
 */
test('anular una venta fiada ya cobrada en parte deja anotada la devolución', async ({ page }) => {
  const CLIENTE_DEV = `Devolución ${SUFIJO}`;

  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);

  await page.goto('/clientes');
  await page.getByRole('button', { name: '+ Cliente nuevo' }).click();
  await page.getByLabel('Nombre y apellido').fill(CLIENTE_DEV);
  await page.getByRole('button', { name: 'Guardar' }).click();
  await expect(page.getByText(`«${CLIENTE_DEV}» quedó cargado`)).toBeVisible();

  // Se le fía un vidrio de $5.000.
  await page.goto('/vender');
  await page.getByPlaceholder('Buscar por nombre').fill('vidrio templado');
  await page
    .getByRole('button', { name: /Vidrio templado/ })
    .first()
    .waitFor();
  await page.getByPlaceholder('Buscar por nombre').press('Enter');
  await elegirCliente(page, CLIENTE_DEV);

  await page.getByRole('button', { name: /^Cobrar/ }).click();
  const cobro = page.getByRole('dialog', { name: 'Cobrar' });
  await cobro.getByRole('button', { name: '+ Cuenta corriente' }).click();
  await cobro.getByRole('button', { name: /Confirmar venta/ }).click();
  await expect(page.getByText('Buscá un producto')).toBeVisible({ timeout: 15_000 });

  // Pasa y paga $2.000 a cuenta.
  await page.goto('/fiado');
  const fila = page.getByRole('listitem').filter({ hasText: CLIENTE_DEV });
  await fila.getByRole('button', { name: 'Recibir un pago' }).click();
  await fila.getByLabel('¿Cuánto paga?').fill('2000');
  await fila.getByRole('button', { name: 'Registrar el pago' }).click();
  await expect(page.getByText(/Cobrado/)).toBeVisible();

  // Y se anula la venta.
  await page.goto('/ventas');
  const filaVenta = page
    .getByRole('listitem')
    .filter({ hasText: /Vidrio templado/ })
    .first();
  await filaVenta.getByRole('button', { name: 'Anular' }).click();
  await page
    .getByLabel(/¿Por qué se anula/)
    .first()
    .fill('Se arrepintió');
  await page.getByRole('button', { name: 'Anular la venta' }).click();

  // El aviso rojo queda en la fila de la venta anulada, puesto por el servidor:
  // así sigue estando mañana y no depende de que alguien lo lea en el momento.
  await expect(page.getByRole('alert').filter({ hasText: 'Devolvele' })).toContainText(
    '$ 2.000,00',
    { timeout: 15_000 },
  );

  // Y queda anotado donde se va a buscar: en fiado y en la ficha del cliente.
  await page.goto('/fiado');
  const aviso = page.getByRole('region', { name: 'Hay plata para devolver' });
  await expect(aviso).toContainText(CLIENTE_DEV);
  await expect(aviso).toContainText('$ 2.000,00');

  await page.goto('/clientes');
  await page.getByRole('link', { name: CLIENTE_DEV }).click();
  await page.waitForURL(/\/clientes\//);
  await expect(page.getByRole('region', { name: /Le debemos/ })).toContainText('$ 2.000,00');

  // Se le devuelve y el recordatorio se cierra. Se afirma sobre el resultado
  // visible y no sobre el cartel de éxito: al revalidar, la sección entera
  // desaparece y se lleva el cartel con ella.
  await page.getByRole('button', { name: 'Ya se le devolvió' }).click();
  await page.getByLabel('Nota (opcional)').fill('En efectivo, del cajón');
  await page.getByRole('button', { name: 'Confirmar' }).click();
  await expect(page.getByRole('region', { name: /Le debemos/ })).toHaveCount(0, {
    timeout: 15_000,
  });

  await page.goto('/fiado');
  await expect(page.getByRole('region', { name: 'Hay plata para devolver' })).toHaveCount(0);

  // Y en ventas tampoco queda el aviso: ya no hay nada que devolver.
  await page.goto('/ventas');
  await expect(page.getByRole('alert').filter({ hasText: 'Devolvele' })).toHaveCount(0);
});

/*
 * El caso de todos los días: se armó el carrito, se va a fiar, y el cliente no
 * está cargado. Antes había que abrir Clientes en otra pestaña, cargarlo y
 * volver — y el carrito quedaba a merced de lo que pasara en el medio.
 *
 * Lo que este test cuida no es que el alta funcione, sino que **el carrito siga
 * ahí**: crear un cliente revalida /vender, y si eso desmontara la pantalla, el
 * pedido armado se perdería con un cliente esperando del otro lado.
 */
test('se carga un cliente desde la pantalla de venta sin perder el carrito', async ({ page }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/vender');

  // Dos renglones distintos, para que se note si se pierde alguno.
  const buscador = page.getByPlaceholder('Buscar por nombre');
  for (const termino of ['vidrio templado', 'funda común']) {
    await buscador.fill(termino);
    await page
      .getByRole('button', { name: new RegExp(termino.split(' ')[0]!, 'i') })
      .first()
      .waitFor();
    await buscador.press('Enter');
  }

  const carrito = page.getByRole('complementary', { name: 'Carrito' });
  await expect(carrito).toContainText('2 unidades');
  const totalAntes = await carrito.locator('dl').innerText();

  // Se carga el cliente sin salir de acá.
  const nombre = `Cliente del mostrador ${SUFIJO}`;
  await carrito.getByRole('button', { name: '+ Nuevo' }).click();

  const alta = page.getByRole('form', { name: 'Cargar un cliente' });
  await expect(alta).toBeVisible();
  await alta.getByLabel('Nombre').fill(nombre);
  await alta.getByLabel(/Teléfono/).fill(`3573 40${SUFIJO}`);
  await alta.getByRole('button', { name: 'Cargar y elegir' }).click();

  // Queda elegido solo, sin tener que buscarlo en la lista.
  await expect(page.getByLabel(/^Cliente/)).toHaveValue(/.+/, { timeout: 15_000 });
  await expect(carrito).toContainText(nombre);

  // Y lo que importa: el carrito quedó intacto.
  await expect(carrito).toContainText('2 unidades');
  expect(await carrito.locator('dl').innerText()).toBe(totalAntes);

  // Y se puede fiar, que es para lo que se cargó.
  await page.getByRole('button', { name: /^Cobrar/ }).click();
  const cobro = page.getByRole('dialog', { name: 'Cobrar' });
  await expect(cobro.getByRole('button', { name: '+ Cuenta corriente' })).toBeVisible();
});

/*
 * El campo del monto queda vacío cada vez que alguien borra para reescribirlo.
 * Eso reventaba la pantalla de cobro en medio de una venta.
 */
test('un pago sin monto lo explica en vez de romper la pantalla', async ({ page }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/vender');

  const buscador = page.getByPlaceholder('Buscar por nombre');
  await buscador.fill('vidrio templado');
  await page
    .getByRole('button', { name: /Vidrio templado/ })
    .first()
    .waitFor();
  await buscador.press('Enter');

  await page.getByRole('button', { name: /^Cobrar/ }).click();
  const cobro = page.getByRole('dialog', { name: 'Cobrar' });
  await cobro.getByRole('button', { name: '+ Efectivo' }).click();

  // Se borra el monto, como cuando se va a reescribir.
  await cobro.getByLabel('Monto en Efectivo').fill('');

  await expect(
    cobro.getByText('Hay un pago sin monto. Escribilo o quitá ese renglón.'),
  ).toBeVisible();
  await expect(cobro).toBeVisible();
  await expect(cobro.getByRole('button', { name: /Confirmar venta/ })).toBeDisabled();

  // Y al escribirlo, sigue todo en pie.
  await cobro.getByLabel('Monto en Efectivo').fill('5000');
  await expect(cobro.getByRole('button', { name: /Confirmar venta/ })).toBeEnabled();
});

/* -------------------------------------------------------------------------- */
/* Plan de cuotas                                                             */
/* -------------------------------------------------------------------------- */

/**
 * Fiar con fechas: el caso del celular en cuotas.
 *
 * Es lo que hace la diferencia entre «debe $400.000» y «debe $400.000, la
 * próxima cuota vence el 18». Sin esto, nadie sabe a quién hay que llamar.
 */
test('se fía en cuotas y la pantalla dice cuándo vence cada una', async ({ page }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/vender');

  const buscador = page.getByPlaceholder('Buscar por nombre');
  await buscador.fill('vidrio templado');
  await page
    .getByRole('button', { name: /vidrio/i })
    .first()
    .waitFor();
  await buscador.press('Enter');

  await elegirCliente(page, CLIENTE);
  await page.getByRole('button', { name: /^Cobrar/ }).click();

  const cobro = page.getByRole('dialog', { name: 'Cobrar' });
  await cobro.getByRole('button', { name: '+ Cuenta corriente' }).click();

  // El plan aparece recién cuando hay algo fiado, y arranca sin fechas.
  await expect(cobro.getByText('¿Cómo lo va a pagar?')).toBeVisible();
  await expect(cobro.getByText(/Queda como saldo en su cuenta/)).toBeVisible();

  await cobro.getByRole('button', { name: 'Cada mes' }).click();
  await cobro.getByRole('button', { name: '3', exact: true }).click();

  // Y dice en qué se convirtió: tres cuotas y las dos fechas de los extremos.
  await expect(cobro.getByText(/3 cuotas de/)).toBeVisible();
  await expect(cobro.getByText(/La primera vence el/)).toBeVisible();

  await cobro.getByRole('button', { name: /Confirmar venta/ }).click();
  await expect(cobro).toBeHidden({ timeout: 15_000 });

  // En Fiado queda en verde, con la fecha de la próxima.
  await page.goto('/fiado');
  const tarjeta = page.getByRole('listitem').filter({ hasText: CLIENTE });
  await expect(tarjeta).toContainText('Al día');
  await expect(tarjeta).toContainText('Cuota 1 de 3');
  await expect(tarjeta).toContainText('Paga por mes');
});

test('el semáforo separa al atrasado del que está al día', async ({ page }) => {
  await entrarComoDuenio(page);
  await page.goto('/fiado');

  // Los tres del seed, uno por color.
  const atrasado = page.getByRole('listitem').filter({ hasText: 'Mayco Villafañe' });
  await expect(atrasado).toContainText(/Atrasado|cuotas vencidas/);
  await expect(atrasado).toContainText('Vencido y sin pagar');

  const porVencer = page.getByRole('listitem').filter({ hasText: 'Gaby González' });
  // La pastilla dice «Vence en 2 días» y el cuerpo «vence el 24/09/2026».
  await expect(porVencer).toContainText(/[Vv]ence (hoy|en \d+ días)/);

  const alDia = page.getByRole('listitem').filter({ hasText: 'Rocío Ferreyra' });
  await expect(alDia).toContainText('Al día');

  // El de la libreta no tiene plan y no se le inventa uno.
  const sinPlan = page.getByRole('listitem').filter({ hasText: 'Cristian Ludueña' });
  await expect(sinPlan).not.toContainText('cuota');

  // Y el cartel rojo de arriba dice cuántos son y cuánto deben entre todos.
  await expect(page.getByText(/\d+ clientes? con la cuota vencida/)).toBeVisible();
});

test('el mensaje de WhatsApp no es el mismo para el atrasado que para el que está al día', async ({
  page,
}) => {
  await entrarComoDuenio(page);
  await page.goto('/fiado');

  const atrasado = page.getByRole('listitem').filter({ hasText: 'Mayco Villafañe' });
  await expect(atrasado.getByRole('link', { name: /Reclamarle la cuota vencida/ })).toBeVisible();

  const alDia = page.getByRole('listitem').filter({ hasText: 'Rocío Ferreyra' });
  await expect(alDia.getByRole('link', { name: /Recordarle la próxima cuota/ })).toBeVisible();

  const sinPlan = page.getByRole('listitem').filter({ hasText: 'Cristian Ludueña' });
  await expect(sinPlan.getByRole('link', { name: /Recordarle por WhatsApp/ })).toBeVisible();

  // Y el texto que va dentro del enlace también cambia: uno habla de atraso y
  // el otro de una cuota que vence.
  const enlaceAtrasado = await atrasado
    .getByRole('link', { name: /Reclamarle la cuota vencida/ })
    .getAttribute('href');
  const enlaceAlDia = await alDia
    .getByRole('link', { name: /Recordarle la próxima cuota/ })
    .getAttribute('href');

  expect(decodeURIComponent(enlaceAtrasado ?? '')).toMatch(/se te pasó la cuota/i);
  expect(decodeURIComponent(enlaceAlDia ?? '')).toMatch(/vence/i);
});

test('cobrarle al atrasado lo saca del rojo', async ({ page }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/fiado');

  const tarjeta = page.getByRole('listitem').filter({ hasText: 'Mayco Villafañe' });
  await expect(tarjeta).toContainText(/Atrasado|cuotas vencidas/);

  // Paga las dos cuotas vencidas: $60.000 cada una.
  await tarjeta.getByRole('button', { name: 'Recibir un pago' }).click();
  await tarjeta.getByLabel('¿Cuánto paga?').fill('120000');
  await tarjeta.getByRole('button', { name: 'Registrar el pago' }).click();

  await expect(page.getByRole('listitem').filter({ hasText: 'Mayco Villafañe' })).not.toContainText(
    'Vencido y sin pagar',
    { timeout: 15_000 },
  );
});

/**
 * Dos pagos seguidos, sin recargar la pantalla.
 *
 * El caso que rompía: la clave de idempotencia nacía al montar la tarjeta y no
 * cambiaba, así que el segundo pago llegaba con la clave del primero, el
 * servidor lo tomaba por un reintento y no cobraba nada — mientras la pantalla
 * decía «Cobrado». Con cuotas es el caso de todos los días: el que paga de a
 * poco paga dos veces en la misma semana.
 */
test('dos pagos seguidos del mismo cliente entran los dos', async ({ page }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/fiado');

  const tarjeta = page.getByRole('listitem').filter({ hasText: 'Rocío Ferreyra' });

  async function pagar(monto: string) {
    await tarjeta.getByRole('button', { name: 'Recibir un pago' }).click();
    await tarjeta.getByLabel('¿Cuánto paga?').fill(monto);
    await tarjeta.getByRole('button', { name: 'Registrar el pago' }).click();
    await expect(tarjeta.getByText(/Cobrado|ya estaba registrado/)).toBeVisible({
      timeout: 15_000,
    });
  }

  // Debe $240.000. Dos pagos de $10.000 tienen que dejarla en $220.000.
  await pagar('10000');
  await expect(tarjeta).toContainText('$ 230.000,00');

  await pagar('10000');
  await expect(tarjeta).toContainText('$ 220.000,00');

  // Y el segundo quedó anotado como pago propio, no como reintento del primero.
  await expect(tarjeta.getByText('ya estaba registrado')).toBeHidden();
});

/**
 * El buscador de la lista.
 *
 * La lista está ordenada por urgencia —a quién llamar hoy— y para eso está
 * bien. Para lo otro que pasa todos los días no servía: entra alguien a pagar
 * y hay que encontrarlo entre cuarenta tarjetas ordenadas por otro criterio.
 */
test('se busca un deudor por nombre sin recargar la pantalla', async ({ page }) => {
  await entrarComoDuenio(page);
  await page.goto('/fiado');

  const buscar = page.getByLabel('Buscar un deudor por nombre');
  await expect(buscar).toBeVisible();

  const todas = await page.getByRole('listitem').count();
  expect(todas).toBeGreaterThan(1);

  await buscar.fill('rocio');

  // Sin tildes encuentra igual: nadie las escribe en la tablet del mostrador.
  await expect(page.getByRole('listitem').filter({ hasText: 'Rocío Ferreyra' })).toBeVisible();
  await expect(page.getByRole('listitem')).toHaveCount(1);
  await expect(page.getByText(/1 de \d+ clientes/)).toBeVisible();

  // Y lo que no existe lo dice, en vez de dejar la pantalla vacía.
  await buscar.fill('nadie se llama así');
  await expect(page.getByText('Nadie con deuda coincide con eso.')).toBeVisible();

  // Al borrar vuelven todas.
  await buscar.fill('');
  await expect(page.getByRole('listitem')).toHaveCount(todas);
});

/**
 * El recibo del pago.
 *
 * El que venía a pagar una cuota se iba sin nada en la mano: el pago quedaba
 * en el sistema y del lado del cliente no había constancia de nada. El papel
 * contesta las dos preguntas que trae: cuánto entregué y cuánto me queda.
 */
test('cobrar una cuota imprime un recibo con el saldo que queda', async ({ page, context }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/fiado');

  const tarjeta = page.getByRole('listitem').filter({ hasText: 'Rocío Ferreyra' });
  await tarjeta.getByRole('button', { name: 'Recibir un pago' }).click();
  await tarjeta.getByLabel('¿Cuánto paga?').fill('20000');

  // Viene tildado: es el caso de todos los días.
  await expect(tarjeta.getByLabel(/Imprimir el recibo/)).toBeChecked();

  const [recibo] = await Promise.all([
    context.waitForEvent('page'),
    tarjeta.getByRole('button', { name: 'Registrar el pago' }).click(),
  ]);

  await recibo.waitForURL(/\/recibo\//, { timeout: 15_000 });
  const papel = (await recibo.locator('.hoja').innerText()).replace(/ /g, ' ');

  expect(papel).toContain('RECIBO DE PAGO');
  expect(papel).toContain('RC-');
  expect(papel).toContain('Rocío Ferreyra');
  expect(papel).toContain('$ 20.000,00');
  expect(papel).toContain('SALDO QUE QUEDA');
  expect(papel).toContain('Firma y sello del local');

  /*
   * El saldo del papel es el que queda en la tarjeta. Comparar los dos es lo
   * que prueba que el número impreso es el de verdad y no uno de adorno: si
   * el recibo leyera otra cosa, el cliente se iría con un papel que no
   * coincide con lo que el local tiene anotado.
   */
  const saldo = papel.match(/SALDO QUE QUEDA[\s\S]*?(\$ [\d.]+,\d{2})/)?.[1];
  expect(saldo).toBeTruthy();
  await expect(tarjeta).toContainText(saldo!, { timeout: 15_000 });

  // Y el enlace queda en pantalla para reimprimirlo sin buscar el pago.
  await expect(tarjeta.getByRole('link', { name: 'Imprimir el recibo' })).toBeVisible();
});

/**
 * Reimprimir el recibo de un pago viejo.
 *
 * El caso que lo pidió: la impresora falló en el momento de cobrar y el
 * cliente se fue sin papel. Al rato hay que mandárselo igual. Hasta ahora el
 * enlace vivía solo en la tarjeta del cobro recién hecho: se perdía al
 * recargar la pantalla, y con él la única forma de llegar a ese recibo.
 */
test('el recibo de un pago se puede volver a imprimir desde la ficha', async ({
  page,
  context,
}) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/fiado');

  const tarjeta = page.getByRole('listitem').filter({ hasText: 'Rocío Ferreyra' });
  await tarjeta.getByRole('button', { name: 'Recibir un pago' }).click();
  await tarjeta.getByLabel('¿Cuánto paga?').fill('7000');
  await tarjeta.getByLabel('Nota (opcional)').fill('Cuota de noviembre');
  // Como si la impresora hubiese fallado: el pago entra sin papel.
  await tarjeta.getByLabel(/Imprimir el recibo/).uncheck();
  await tarjeta.getByRole('button', { name: 'Registrar el pago' }).click();
  await expect(tarjeta.getByText(/Cobrado/)).toBeVisible({ timeout: 15_000 });

  // Más tarde, desde la ficha del cliente: el pago está, con su enlace.
  await tarjeta.getByRole('link', { name: 'Rocío Ferreyra' }).click();
  await expect(page.getByRole('heading', { name: 'Movimientos de la cuenta' })).toBeVisible();

  const movimiento = page.getByRole('listitem').filter({ hasText: 'Cuota de noviembre' });
  await expect(movimiento).toContainText('$ 7.000,00');
  await expect(movimiento).toContainText('Efectivo');

  const [recibo] = await Promise.all([
    context.waitForEvent('page'),
    movimiento.getByRole('link', { name: 'Imprimir recibo' }).click(),
  ]);
  await recibo.waitForURL(/\/recibo\//, { timeout: 15_000 });

  // `\s` cubre el espacio duro que el importe lleva entre el signo y el
  // número: compararlo contra un espacio común falla sin que se vea por qué.
  const papel = (await recibo.locator('.hoja').innerText()).replace(/\s/g, ' ');
  expect(papel).toContain('RECIBO DE PAGO');
  expect(papel).toContain('Rocío Ferreyra');
  expect(papel).toContain('$ 7.000,00');
  expect(papel).toContain('Cuota de noviembre');
  expect(papel).toContain('SALDO QUE QUEDA');
});

test('se puede cobrar sin imprimir nada', async ({ page }) => {
  // Destildar no puede impedir el cobro: la plata entra igual y el enlace
  // queda, por si el cliente lo pide después de guardar.
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/fiado');

  const tarjeta = page.getByRole('listitem').filter({ hasText: 'Rocío Ferreyra' });
  await tarjeta.getByRole('button', { name: 'Recibir un pago' }).click();
  await tarjeta.getByLabel('¿Cuánto paga?').fill('5000');
  await tarjeta.getByLabel(/Imprimir el recibo/).uncheck();
  await tarjeta.getByRole('button', { name: 'Registrar el pago' }).click();

  await expect(tarjeta.getByText(/Cobrado/)).toBeVisible({ timeout: 15_000 });
  await expect(tarjeta.getByRole('link', { name: 'Imprimir el recibo' })).toBeVisible();
});

/**
 * Pagó antes de tiempo: se le saca el recargo por financiar.
 *
 * Pasó tal cual en el local: un cliente se llevó un teléfono en cuotas con su
 * recargo, y a los dos días volvió y pagó todo junto. El recargo ya no
 * corresponde, pero la deuda lo seguía incluyendo: después de entregar el
 * precio de contado le quedaba debiendo exactamente el recargo.
 */
test('pagó antes de tiempo: se le saca el recargo y la cuenta cierra en cero', async ({ page }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);

  const cliente = `El del teléfono ${SUFIJO}`;
  await page.goto('/clientes');
  await page.getByRole('button', { name: '+ Cliente nuevo' }).click();
  await page.getByLabel('Nombre y apellido').fill(cliente);
  await page.getByRole('button', { name: 'Guardar' }).click();
  await expect(page.getByRole('link', { name: cliente })).toBeVisible({ timeout: 15_000 });

  // Se lo lleva fiado, con $500 de recargo por financiar.
  await page.goto('/vender');
  const buscador = page.getByPlaceholder('Buscar por nombre');
  await buscador.fill('vidrio templado');
  await page
    .getByRole('button', { name: /Vidrio templado/ })
    .first()
    .waitFor();
  await buscador.press('Enter');
  await elegirCliente(page, cliente);

  await page.getByRole('button', { name: /^Cobrar/ }).click();
  const cobro = page.getByRole('dialog', { name: 'Cobrar' });
  await cobro.getByRole('button', { name: '+ Cuenta corriente' }).click();
  // El campo está en %, y un 10% de $5.000 son los $500 de recargo.
  await cobro.getByLabel('Recargo por financiar').fill('10');
  await expect(cobro).toContainText('Debe $ 5.500,00 en vez de $ 5.000,00');
  await cobro.getByRole('button', { name: /Confirmar venta/ }).click();
  await expect(page.getByText('Buscá un producto')).toBeVisible({ timeout: 15_000 });

  // A los dos días vuelve a pagar todo junto.
  await page.goto('/clientes');
  await page.getByRole('link', { name: cliente }).click();
  await page.waitForURL(/\/clientes\//);
  // El bloque de la deuda, no el primer «$ 5.500,00» que haya en la pantalla:
  // el importe de la venta también es un número suelto que podría coincidir.
  await expect(page.getByText('Deuda').locator('..')).toContainText('$ 5.500,00');

  const renglon = page
    .getByRole('listitem')
    .filter({ has: page.getByRole('link', { name: /^Venta T1-/ }) });
  await expect(renglon).toContainText('incluye $ 500,00 de recargo por financiar');
  await renglon.getByRole('button', { name: 'Pagó antes: sacárselo' }).click();
  await expect(page.getByText(/no entra plata a la caja/)).toBeVisible();
  await page.getByRole('button', { name: 'Sacarle el recargo' }).click();

  // La deuda bajó al precio de contado y el renglón lo deja dicho.
  await expect(page.getByText('$ 5.000,00').first()).toBeVisible({ timeout: 15_000 });
  await expect(renglon).toContainText('se le sacaron $ 500,00 de recargo');

  // Y la quita es lo que es: no se muestra como una devolución de mercadería.
  const quita = page.getByRole('listitem').filter({ hasText: 'Quita del recargo' });
  await expect(quita).toHaveCount(1);
  await expect(quita).toContainText('−$ 500,00');
  await expect(quita).toContainText('Ver de qué venta');
  await expect(quita).not.toContainText('Ver qué devolvió');

  // Paga el contado y la cuenta cierra en cero, sin el resto de antes.
  await page.goto('/fiado');
  const tarjeta = page.getByRole('listitem').filter({ hasText: cliente });
  await tarjeta.getByRole('button', { name: 'Recibir un pago' }).click();
  await tarjeta.getByLabel('¿Cuánto paga?').fill('5000');
  await tarjeta.getByLabel(/Imprimir el recibo/).uncheck();
  await tarjeta.getByRole('button', { name: 'Registrar el pago' }).click();

  // No se espera el «Cobrado» de la tarjeta: al quedar en cero el cliente sale
  // de la lista de deudores y la tarjeta se desmonta. Que se vaya ES el aviso.
  await expect(tarjeta).toHaveCount(0, { timeout: 15_000 });

  await page.goto('/clientes');
  await page.getByRole('link', { name: cliente }).click();
  await page.waitForURL(/\/clientes\//);
  const deuda = page.getByText('Deuda').locator('..');
  await expect(deuda).toContainText('$ 0,00');
  // Y lo que entró a la caja son los $5.000 del contado, ni uno más.
  await expect(page.getByRole('listitem').filter({ hasText: 'Cobro' })).toContainText(
    '−$ 5.000,00',
  );
});

/**
 * El recargo por fiar «cuando pueda».
 *
 * El fiado sin fechas es el más común del local y es el que más se recarga,
 * porque no tiene fecha de vuelta. Antes el campo solo aparecía al elegir una
 * frecuencia: era el único caso sin forma de cobrarlo.
 */
test('fiar «cuando pueda» con recargo sube la deuda y no el precio', async ({ page, context }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);

  // Sin la palabra «recargo» en el nombre: el papel se revisa buscándola.
  const cliente = `Marta del fiado abierto ${Date.now().toString().slice(-5)}`;
  await page.goto('/clientes');
  await page.getByRole('button', { name: '+ Cliente nuevo' }).click();
  await page.getByLabel('Nombre y apellido').fill(cliente);
  await page.getByRole('button', { name: 'Guardar' }).click();
  await expect(page.getByRole('link', { name: cliente })).toBeVisible({ timeout: 15_000 });

  await page.goto('/vender');
  const buscador = page.getByPlaceholder('Buscar por nombre');
  await buscador.fill('vidrio templado');
  await page
    .getByRole('button', { name: /Vidrio templado/ })
    .first()
    .waitFor();
  await buscador.press('Enter');
  await elegirCliente(page, cliente);

  await page.getByRole('button', { name: /^Cobrar/ }).click();
  const cobro = page.getByRole('dialog', { name: 'Cobrar' });
  await cobro.getByRole('button', { name: '+ Cuenta corriente' }).click();

  // «Cuando pueda» viene elegido, y ahora el recargo también está acá.
  await cobro.getByLabel('Recargo por financiar').fill('10');
  await expect(cobro).toContainText('Debe $ 5.500,00 en vez de $ 5.000,00');
  await expect(cobro).toContainText('El comprobante del cliente no muestra esto');

  const [papeles] = await Promise.all([
    context.waitForEvent('page'),
    cobro.getByRole('button', { name: /Confirmar venta/ }).click(),
  ]);
  await expect(page.getByText('Buscá un producto')).toBeVisible({ timeout: 15_000 });

  await papeles.waitForLoadState('domcontentloaded');
  const hojas = papeles.locator('.hoja');
  await expect(hojas).toHaveCount(2);

  // El comprobante del cliente lleva el precio del producto y nada más.
  const suyo = (await hojas.nth(0).innerText()).replace(/ /g, ' ');
  expect(suyo).toContain('$ 5.000,00');
  expect(suyo).not.toContain('Recargo');

  // El acuerdo sí desglosa de dónde sale lo que firma.
  const acuerdo = (await hojas.nth(1).innerText()).replace(/ /g, ' ');
  expect(acuerdo).toContain('ACUERDO DE PAGO');
  expect(acuerdo).toContain('Recargo por financiar');
  expect(acuerdo).toContain('$ 500,00');
  expect(acuerdo).toContain('Queda debiendo');
  expect(acuerdo).toContain('$ 5.500,00');

  // Y la deuda que queda es la del acuerdo.
  await page.goto('/fiado');
  await expect(page.getByRole('listitem').filter({ hasText: cliente })).toContainText('$ 5.500,00');
});

/**
 * El recargo al cobrar una cuota: por cheque o por la demora.
 *
 * No baja la deuda. El cliente entrega monto + recargo y la cuenta baja solo
 * por el monto: si descontara deuda no sería un recargo, sería un descuento.
 */
test('cobrar una cuota con recargo: entrega más y la deuda baja lo mismo', async ({
  page,
  context,
}) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/fiado');

  const tarjeta = page.getByRole('listitem').filter({ hasText: 'Rocío Ferreyra' });
  const antes = aPesos(await tarjeta.innerText());

  await tarjeta.getByRole('button', { name: 'Recibir un pago' }).click();
  await tarjeta.getByLabel('¿Cuánto paga?').fill('20000');
  await tarjeta.getByLabel('Recargo (opcional)').fill('10');

  // El motivo aparece recién cuando hay recargo: sin recargo no hay qué explicar.
  await tarjeta.getByLabel('Por qué').selectOption('demora');
  await expect(tarjeta).toContainText('Entrega $ 22.000,00 y la deuda baja $ 20.000,00');

  const [recibo] = await Promise.all([
    context.waitForEvent('page'),
    tarjeta.getByRole('button', { name: 'Registrar el pago' }).click(),
  ]);

  await recibo.waitForURL(/\/recibo\//, { timeout: 15_000 });
  const papel = (await recibo.locator('.mitad').first().innerText()).replace(/ /g, ' ');

  expect(papel).toContain('$ 20.000,00');
  expect(papel).toContain('Recargo por la demora');
  expect(papel).toContain('$ 2.000,00');
  expect(papel).toContain('No descuenta deuda');
  expect(papel).toContain('Total entregado');
  expect(papel).toContain('$ 22.000,00');

  // La deuda bajó $20.000, no $22.000.
  await page.goto('/fiado');
  const despues = aPesos(
    await page.getByRole('listitem').filter({ hasText: 'Rocío Ferreyra' }).innerText(),
  );
  expect(antes - despues).toBe(20_000_00);
});

test('un recargo sin motivo no se puede guardar', async ({ page }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/fiado');

  const tarjeta = page.getByRole('listitem').filter({ hasText: 'Rocío Ferreyra' });
  await tarjeta.getByRole('button', { name: 'Recibir un pago' }).click();
  await tarjeta.getByLabel('¿Cuánto paga?').fill('1000');

  // Sin recargo el selector de motivo ni siquiera está.
  await expect(tarjeta.getByLabel('Por qué')).toHaveCount(0);

  await tarjeta.getByLabel('Recargo (opcional)').fill('5');
  await expect(tarjeta.getByLabel('Por qué')).toBeVisible();
});

/** El primer importe en pesos de un bloque, en centavos. */
function aPesos(texto: string): number {
  const m = texto.replace(/ /g, ' ').match(/\$ ([\d.]+),(\d{2})/);
  if (!m) throw new Error(`No encontré un importe en: ${texto}`);
  return Number(m[1]!.replace(/\./g, '')) * 100 + Number(m[2]);
}

/**
 * El recibo nombra la cuota, no solo el saldo.
 *
 * El que paga de a poco pregunta otras dos cosas en el mostrador —«¿por qué
 * número voy?» y «¿cuándo vence la que sigue?»— y el papel no contestaba
 * ninguna: decía cuánto entregó y cuánto debe, y ahí terminaba.
 */
test('el recibo de una cuota dice cuál pagó y cuántas le quedan', async ({ page, context }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/fiado');

  /*
   * Se cobra **la cuota que la tarjeta muestra**, no un número fijo.
   *
   * Un importe escrito a mano acá se desactualiza en cuanto otro test de este
   * archivo le cobra algo a la misma clienta, y el test falla por la plata y no
   * por el papel, que es lo que vino a mirar.
   */
  const tarjeta = page.getByRole('listitem').filter({ hasText: 'Rocío Ferreyra' });
  const cuota = (await tarjeta.innerText()).match(/Cuota \d+ de \d+ · \$\s*([\d.]+),/);
  if (!cuota) throw new Error(`La tarjeta no muestra una cuota: ${await tarjeta.innerText()}`);

  await tarjeta.getByRole('button', { name: 'Recibir un pago' }).click();
  await tarjeta.getByLabel('¿Cuánto paga?').fill(cuota[1]!.replace(/\./g, ''));

  const [recibo] = await Promise.all([
    context.waitForEvent('page'),
    tarjeta.getByRole('button', { name: 'Registrar el pago' }).click(),
  ]);
  await recibo.waitForURL(/\/recibo\//, { timeout: 15_000 });
  const papel = (await recibo.locator('.hoja').innerText()).replace(/ /g, ' ');

  expect(papel).toContain('CUOTAS');
  expect(papel).toMatch(/pagó la \d+ de \d+/);
  expect(papel).toContain('PAGADA');
  expect(papel).toMatch(/Le queda(n)? \d* ?cuotas?|No le queda ninguna cuota/);

  /*
   * Media hoja y una sola copia.
   *
   * El duplicado para el local no lo usaba nadie —el pago ya está en el
   * sistema, con quién lo cobró y a qué hora— y gastaba media hoja en cada
   * cuota cobrada, todos los días.
   */
  await expect(recibo.locator('.mitad')).toHaveCount(1);
  expect(papel).not.toContain('DUPLICADO');
});

/**
 * Después de un error, el mostrador puede volver a cobrar.
 *
 * El caso que lo pidió, tal como lo contó el local: «les da error cuando
 * quieren cobrar e imprimir, impacta el pago pero no imprime la cuota». La
 * clave de idempotencia se renovaba solo cuando el cobro salía bien, así que
 * después de cualquier error el siguiente envío llegaba con la clave vieja, el
 * servidor lo tomaba por un reintento y contestaba «ese pago ya estaba
 * registrado». El cajero quedaba trabado con el cliente enfrente.
 */
test('un error no deja trabado el cobro siguiente', async ({ page, context }) => {
  await entrarComoDuenio(page);
  await asegurarCajaAbierta(page);
  await page.goto('/fiado');

  const tarjeta = page.getByRole('listitem').filter({ hasText: 'Gaby González' });
  await tarjeta.getByRole('button', { name: 'Recibir un pago' }).click();

  // Un error de los de todos los días: se le fue un cero.
  await tarjeta.getByLabel('¿Cuánto paga?').fill('9000000');
  await tarjeta.getByRole('button', { name: 'Registrar el pago' }).click();
  await expect(tarjeta.getByRole('alert')).toBeVisible({ timeout: 15_000 });

  // Lo corrige y cobra: el pago entra y el recibo sale.
  await tarjeta.getByLabel('¿Cuánto paga?').fill('10000');
  const [recibo] = await Promise.all([
    context.waitForEvent('page'),
    tarjeta.getByRole('button', { name: 'Registrar el pago' }).click(),
  ]);

  await recibo.waitForURL(/\/recibo\//, { timeout: 15_000 });
  expect(await recibo.locator('.hoja').innerText()).toMatch(/10\.000,00/);
  await expect(tarjeta.getByText('ya estaba registrado')).toBeHidden();
  await expect(tarjeta).toContainText('$ 80.000,00', { timeout: 15_000 });
});
