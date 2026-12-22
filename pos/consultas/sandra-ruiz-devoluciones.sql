-- Lo que falta para cerrar el caso de Sandra Ruiz.
--
-- La linea de tiempo anterior dejo un agujero: entre el 26/10 a las 20:16
-- (saldo $ 500.000, anotado en el audit) y el cobro del 04/11 (que dejo $
-- 2.000), el saldo bajo $ 398.000 sin que ninguna de las operaciones que
-- auditan la cuenta lo explique.
--
-- Hay una que baja la deuda y NO deja huella en el audit de la cuenta: la
-- devolucion de mercaderia (`venta.devolver`), que escribe en `returns` y
-- audita contra esa tabla, no contra `credit_accounts`. Esto mira ahi.
--
-- No escribe nada.

WITH cliente AS (
  SELECT id FROM customers WHERE nombre ILIKE '%sandra%ruiz%'
),
lineas AS (

  -- 1 · Las devoluciones. `descontado_de_deuda` es lo que le bajo de la cuenta.
  SELECT 1 AS grupo, r.fecha AS cuando, 0 AS sub,
    'DEVOLUCION ' || r.numero AS que,
    'de la venta ' || COALESCE(s.numero, '?')
      || ' · total ' || to_char(r.total_centavos/100.0, 'FM999G999G990D00')
      || ' · plata devuelta ' || to_char(r.devuelto_centavos/100.0, 'FM999G999G990D00')
      || ' · DESCONTADO DE LA DEUDA ' || to_char(r.descontado_de_deuda_centavos/100.0, 'FM999G999G990D00')
      || ' · a cambio ' || to_char(r.a_cambio_centavos/100.0, 'FM999G999G990D00')
      || COALESCE(' · ' || r.medio::text, '')
      || COALESCE(' · por ' || u.nombre, '')
      || COALESCE(' · ' || r.motivo, '') AS detalle,
    r.total_centavos/100.0 AS monto
  FROM returns r
  LEFT JOIN sales s ON s.id = r.sale_id
  LEFT JOIN users u ON u.id = r.usuario_id
  WHERE r.cliente_id IN (SELECT id FROM cliente)
     OR r.sale_id IN (SELECT id FROM sales WHERE cliente_id IN (SELECT id FROM cliente))

  -- 2 · Que se devolvio en cada una.
  UNION ALL
  SELECT 2, r.fecha, ri.cantidad,
    'RENGLON DEVUELTO',
    ri.descripcion
      || ' · ' || ri.cantidad || ' u · ' || to_char(ri.total_centavos/100.0, 'FM999G999G990D00')
      || CASE WHEN ri.vuelve_al_stock THEN ' · volvio al stock' ELSE ' · NO volvio al stock' END
      || ' · devolucion ' || r.numero,
    ri.total_centavos/100.0
  FROM return_items ri
  JOIN returns r ON r.id = ri.return_id
  WHERE r.cliente_id IN (SELECT id FROM cliente)
     OR r.sale_id IN (SELECT id FROM sales WHERE cliente_id IN (SELECT id FROM cliente))

  -- 3 · Plata que quedo pendiente de devolverle.
  UNION ALL
  SELECT 3, pr.creado_en, 0,
    'REEMBOLSO PENDIENTE',
    COALESCE('venta ' || s.numero, 'sin venta')
      || ' · ' || pr.moneda::text
      || COALESCE(' · ' || pr.motivo, '')
      || CASE WHEN pr.resuelto_en IS NULL THEN ' · SIN RESOLVER'
              ELSE ' · resuelto ' || pr.resuelto_en::text END,
    pr.monto_centavos/100.0
  FROM pending_refunds pr
  LEFT JOIN sales s ON s.id = pr.sale_id
  WHERE pr.customer_id IN (SELECT id FROM cliente)

  -- 4 · A que cuota fue cada peso que se cobro.
  UNION ALL
  SELECT 4, p.fecha, i.numero,
    'IMPUTADO A CUOTA ' || i.numero,
    'del cobro de ' || to_char(p.monto_centavos/100.0, 'FM999G999G990D00')
      || ' por ' || p.medio::text,
    al.monto_centavos/100.0
  FROM credit_payment_allocations al
  JOIN credit_payments p ON p.id = al.credit_payment_id
  JOIN installments i ON i.id = al.installment_id
  JOIN credit_accounts ca ON ca.id = p.credit_account_id
  WHERE ca.customer_id IN (SELECT id FROM cliente)

  -- 5 · El plan, como quedo guardado.
  UNION ALL
  SELECT 5, pl.created_at, 0,
    'PLAN',
    pl.descripcion
      || ' · financiado ' || to_char(pl.monto_financiado_centavos/100.0, 'FM999G999G990D00')
      || ' · anticipo ' || to_char(pl.anticipo_centavos/100.0, 'FM999G999G990D00')
      || ' · RECARGO ' || to_char(pl.recargo_centavos/100.0, 'FM999G999G990D00')
      || ' · total a pagar ' || to_char(pl.total_a_pagar_centavos/100.0, 'FM999G999G990D00')
      || ' · ' || pl.cantidad_cuotas || ' cuotas · ' || pl.origen::text
      || CASE WHEN pl.anulado_en IS NULL THEN '' ELSE ' · ANULADO' END,
    pl.total_a_pagar_centavos/100.0
  FROM credit_plans pl
  JOIN credit_accounts ca ON ca.id = pl.credit_account_id
  WHERE ca.customer_id IN (SELECT id FROM cliente)

  -- 6 · Todo lo que el sistema anoto sobre sus ventas y devoluciones.
  UNION ALL
  SELECT 6, a.created_at, 0,
    'ANOTACION ' || a.accion,
    COALESCE('por ' || u.nombre || ' · ', '') || left(a.valor_nuevo::text, 400),
    NULL::numeric
  FROM audit_log a
  LEFT JOIN users u ON u.id = a.usuario_id
  WHERE (a.entidad = 'returns'
          AND a.entidad_id IN (SELECT r.id::text FROM returns r
                               WHERE r.cliente_id IN (SELECT id FROM cliente)
                                  OR r.sale_id IN (SELECT id FROM sales
                                                   WHERE cliente_id IN (SELECT id FROM cliente))))
     OR (a.entidad IN ('sales', 'credit_payments', 'credit_plans')
          AND a.entidad_id IN (
            SELECT s.id::text FROM sales s WHERE s.cliente_id IN (SELECT id FROM cliente)
            UNION ALL
            SELECT p.id::text FROM credit_payments p
            JOIN credit_accounts ca ON ca.id = p.credit_account_id
            WHERE ca.customer_id IN (SELECT id FROM cliente)
            UNION ALL
            SELECT pl.id::text FROM credit_plans pl
            JOIN credit_accounts ca ON ca.id = pl.credit_account_id
            WHERE ca.customer_id IN (SELECT id FROM cliente)
          ))
)
SELECT
  row_number() OVER (ORDER BY grupo, cuando, sub) AS n,
  to_char(cuando AT TIME ZONE 'America/Argentina/Cordoba', 'DD/MM/YYYY HH24:MI') AS cuando,
  que,
  detalle,
  round(monto, 2) AS monto
FROM lineas
ORDER BY grupo, cuando, sub;
