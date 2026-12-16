-- Toda la cuenta de Sandra Ruiz en UNA sola tabla.
--
-- El editor de Neon muestra el resultado de una consulta por vez, asi que esto
-- es una sola: ventas, cobros, cargos, cada vez que el sistema toco el saldo,
-- las cuotas del plan y, al final, el control que compara el saldo guardado
-- contra el que sale de los movimientos.
--
-- No escribe nada.

WITH cuenta AS (
  SELECT ca.id, ca.customer_id, ca.saldo_centavos, ca.saldo_usd_centavos
  FROM credit_accounts ca
  JOIN customers c ON c.id = ca.customer_id
  WHERE c.nombre ILIKE '%sandra%ruiz%'
),
ventas AS (
  SELECT
    s.id, s.numero, s.fecha, s.estado::text AS estado, s.total_centavos,
    s.recargo_financiacion_centavos AS recargo,
    s.recargo_quitado_centavos      AS quitado,
    s.tc_aplicado_centavos,
    s.motivo_anulacion,
    COALESCE((
      SELECT SUM(sp.monto_centavos) FROM sale_payments sp
      WHERE sp.sale_id = s.id AND sp.medio = 'cuenta_corriente'
    ), 0) AS fiado
  FROM sales s
  JOIN cuenta ON cuenta.customer_id = s.cliente_id
),
lineas AS (

  -- 1 · Las ventas. `a_la_deuda` es lo que esa venta deberia haber sumado.
  SELECT 1 AS grupo, v.fecha AS cuando, 0 AS sub,
    'VENTA ' || v.numero || CASE WHEN v.estado = 'cancelled' THEN '  ← ANULADA' ELSE '' END AS que,
    'total ' || to_char(v.total_centavos/100.0, 'FM999G999G990D00')
      || ' · fiado ' || to_char(v.fiado/100.0, 'FM999G999G990D00')
      || ' · recargo ' || to_char(v.recargo/100.0, 'FM999G999G990D00')
      || ' · recargo quitado ' || to_char(v.quitado/100.0, 'FM999G999G990D00')
      || CASE WHEN v.tc_aplicado_centavos IS NOT NULL THEN ' · EN DOLARES' ELSE '' END
      || COALESCE(' · ' || v.motivo_anulacion, '') AS detalle,
    (v.fiado + v.recargo - v.quitado)/100.0 AS a_la_deuda,
    NULL::numeric AS saldo_despues
  FROM ventas v

  -- 2 · Los cobros, con la foto del saldo que quedo (la del recibo).
  UNION ALL
  SELECT 2, p.fecha, 0,
    'COBRO ' || p.medio::text,
    'moneda de la deuda ' || p.moneda_deuda::text
      || COALESCE(' · cobrado por ' || u.nombre, '')
      || COALESCE(' · ' || p.nota, '')
      || CASE WHEN p.migrado THEN ' · MIGRADO' ELSE '' END,
    -(p.monto_centavos)/100.0,
    p.saldo_resultante_centavos/100.0
  FROM credit_payments p
  JOIN cuenta ON cuenta.id = p.credit_account_id
  LEFT JOIN users u ON u.id = p.cobrado_por_id

  -- 3 · Los cargos a mano: libreta, mercaderia devuelta, quita de recargo.
  UNION ALL
  SELECT 3, ch.fecha, 0,
    'CARGO ' || COALESCE(ch.tipo::text, '?'),
    ch.descripcion || ' · ' || ch.moneda::text || COALESCE(' · ' || u.nombre, ''),
    ch.monto_centavos/100.0,
    ch.saldo_resultante_centavos/100.0
  FROM credit_charges ch
  JOIN cuenta ON cuenta.id = ch.credit_account_id
  LEFT JOIN users u ON u.id = ch.cargado_por_id

  -- 4 · Cada vez que el sistema toco el saldo. Esta es la que dice QUE PASO.
  UNION ALL
  SELECT 4, a.created_at, 0,
    'SALDO ' || a.accion,
    COALESCE('por ' || u.nombre, 'sin usuario')
      || ' · de ' || COALESCE(to_char((a.valor_anterior->>'saldoCentavos')::numeric/100.0, 'FM999G999G990D00'), '?')
      || ' a '    || COALESCE(to_char((a.valor_nuevo   ->>'saldoCentavos')::numeric/100.0, 'FM999G999G990D00'), '?')
      || COALESCE(' · ' || (a.valor_nuevo->>'moneda'), '')
      || COALESCE(' · ' || (a.valor_nuevo->>'motivo'), ''),
    ((a.valor_nuevo->>'saldoCentavos')::numeric - (a.valor_anterior->>'saldoCentavos')::numeric)/100.0,
    (a.valor_nuevo->>'saldoCentavos')::numeric/100.0
  FROM audit_log a
  JOIN cuenta ON a.entidad_id = cuenta.id::text
  LEFT JOIN users u ON u.id = a.usuario_id
  WHERE a.entidad = 'credit_accounts'

  -- 5 · El plan y sus cuotas.
  UNION ALL
  SELECT 5, pl.created_at, i.numero,
    'CUOTA ' || i.numero || '/' || pl.cantidad_cuotas,
    pl.descripcion
      || ' · vence ' || i.vencimiento::text
      || ' · ' || i.estado::text
      || ' · pagado ' || to_char(i.pagado_centavos/100.0, 'FM999G999G990D00')
      || CASE WHEN pl.anulado_en IS NOT NULL THEN ' · PLAN ANULADO' ELSE '' END
      || COALESCE(' · venta ' || s.numero || ' (' || s.estado::text || ')', ' · SIN VENTA'),
    i.monto_centavos/100.0,
    NULL
  FROM credit_plans pl
  JOIN installments i ON i.plan_id = pl.id
  JOIN cuenta ON cuenta.id = pl.credit_account_id
  LEFT JOIN sales s ON s.id = pl.sale_id

  -- 6 · El control.
  UNION ALL
  SELECT 9, now(), 0,
    'CONTROL',
    'guardado ' || to_char(cuenta.saldo_centavos/100.0, 'FM999G999G990D00')
      || ' · segun los movimientos ' || to_char((
           COALESCE((SELECT SUM(v.fiado + v.recargo - v.quitado) FROM ventas v
                      WHERE v.estado <> 'cancelled' AND v.tc_aplicado_centavos IS NULL), 0)
         + COALESCE((SELECT SUM(ch.monto_centavos) FROM credit_charges ch
                      WHERE ch.credit_account_id = cuenta.id AND ch.moneda = 'ARS'), 0)
         - COALESCE((SELECT SUM(p.monto_centavos) FROM credit_payments p
                      WHERE p.credit_account_id = cuenta.id AND p.moneda_deuda = 'ARS'), 0)
         )/100.0, 'FM999G999G990D00')
      || ' · en dolares guardado ' || to_char(cuenta.saldo_usd_centavos/100.0, 'FM999G999G990D00'),
    (cuenta.saldo_centavos - (
         COALESCE((SELECT SUM(v.fiado + v.recargo - v.quitado) FROM ventas v
                    WHERE v.estado <> 'cancelled' AND v.tc_aplicado_centavos IS NULL), 0)
       + COALESCE((SELECT SUM(ch.monto_centavos) FROM credit_charges ch
                    WHERE ch.credit_account_id = cuenta.id AND ch.moneda = 'ARS'), 0)
       - COALESCE((SELECT SUM(p.monto_centavos) FROM credit_payments p
                    WHERE p.credit_account_id = cuenta.id AND p.moneda_deuda = 'ARS'), 0)
    ))/100.0,
    cuenta.saldo_centavos/100.0
  FROM cuenta
)
SELECT
  row_number() OVER (ORDER BY grupo, cuando, sub) AS n,
  to_char(cuando AT TIME ZONE 'America/Argentina/Cordoba', 'DD/MM/YYYY HH24:MI') AS cuando,
  que,
  detalle,
  round(a_la_deuda, 2)    AS monto,
  round(saldo_despues, 2) AS saldo_despues
FROM lineas
ORDER BY grupo, cuando, sub;
