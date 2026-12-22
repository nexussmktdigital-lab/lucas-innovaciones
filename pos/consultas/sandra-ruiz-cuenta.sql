-- Que paso con la cuenta corriente de Sandra Ruiz.
--
-- La ficha dice «Deuda $ 0,00» pero el plan de cuotas dice que pago 1 de 5 y
-- que de la cuota 2 faltan $ 98.000. Las dos cosas no pueden ser ciertas: o el
-- saldo guardado quedo mal, o el plan quedo mal.
--
-- Esto no escribe nada. Son seis consultas que se leen en orden y terminan en
-- una que compara el saldo guardado contra el que sale de sumar los
-- movimientos. Donde esos dos numeros no coinciden esta el problema.
--
-- Pegar entera en el SQL Editor de Neon.

-- ---------------------------------------------------------------------------
-- 1. La cuenta: quien es, que saldo tiene guardado.
-- ---------------------------------------------------------------------------
SELECT
  c.id                              AS cliente_id,
  c.nombre,
  ca.id                             AS cuenta_id,
  ca.saldo_centavos     / 100.0     AS saldo_guardado_pesos,
  ca.saldo_usd_centavos / 100.0     AS saldo_guardado_usd,
  ca.estado,
  ca.origen,
  ca.updated_at                     AS ultima_vez_que_cambio
FROM customers c
JOIN credit_accounts ca ON ca.customer_id = c.id
WHERE c.nombre ILIKE '%sandra%ruiz%';

-- ---------------------------------------------------------------------------
-- 2. Las ventas del cliente. `anulada` = cancelled.
--
--    `fiado_centavos` es lo que quedo a cuenta corriente en esa venta; el
--    resto se cobro en el momento. A la cuenta se le anota lo fiado MAS el
--    recargo por financiar, MENOS lo que despues se le quito de recargo.
-- ---------------------------------------------------------------------------
SELECT
  s.numero,
  s.fecha,
  s.estado,
  s.tipo,
  s.total_centavos                    / 100.0 AS total,
  COALESCE(f.fiado_centavos, 0)       / 100.0 AS fiado,
  s.recargo_financiacion_centavos     / 100.0 AS recargo_financiacion,
  s.recargo_quitado_centavos          / 100.0 AS recargo_quitado,
  (COALESCE(f.fiado_centavos, 0)
   + s.recargo_financiacion_centavos
   - s.recargo_quitado_centavos)      / 100.0 AS deberia_haber_sumado_a_la_deuda,
  s.motivo_anulacion
FROM sales s
LEFT JOIN LATERAL (
  SELECT SUM(sp.monto_centavos) AS fiado_centavos
  FROM sale_payments sp
  WHERE sp.sale_id = s.id AND sp.medio = 'cuenta_corriente'
) f ON TRUE
WHERE s.cliente_id IN (SELECT id FROM customers WHERE nombre ILIKE '%sandra%ruiz%')
ORDER BY s.fecha;

-- ---------------------------------------------------------------------------
-- 3. Los cobros. `saldo_resultante_centavos` es la foto congelada de cuanto
--    quedaba debiendo justo despues de ese cobro: es lo que imprime el recibo.
-- ---------------------------------------------------------------------------
SELECT
  p.fecha,
  p.medio,
  p.moneda_deuda,
  p.monto_centavos             / 100.0 AS cobrado,
  p.saldo_resultante_centavos  / 100.0 AS saldo_que_quedo_segun_el_recibo,
  u.nombre                             AS lo_cobro,
  p.nota,
  p.migrado
FROM credit_payments p
LEFT JOIN users u ON u.id = p.cobrado_por_id
WHERE p.credit_account_id IN (
  SELECT ca.id FROM credit_accounts ca
  JOIN customers c ON c.id = ca.customer_id
  WHERE c.nombre ILIKE '%sandra%ruiz%'
)
ORDER BY p.fecha;

-- ---------------------------------------------------------------------------
-- 4. Los cargos a mano: libreta de papel, mercaderia devuelta, quita de
--    recargo. Los negativos BAJAN la deuda.
-- ---------------------------------------------------------------------------
SELECT
  ch.fecha,
  ch.tipo,
  ch.moneda,
  ch.descripcion,
  ch.monto_centavos            / 100.0 AS monto,
  ch.saldo_resultante_centavos / 100.0 AS saldo_que_quedo,
  u.nombre                             AS lo_cargo,
  ch.detalle
FROM credit_charges ch
LEFT JOIN users u ON u.id = ch.cargado_por_id
WHERE ch.credit_account_id IN (
  SELECT ca.id FROM credit_accounts ca
  JOIN customers c ON c.id = ca.customer_id
  WHERE c.nombre ILIKE '%sandra%ruiz%'
)
ORDER BY ch.fecha;

-- ---------------------------------------------------------------------------
-- 5. El plan de cuotas y cada cuota, con lo que se le imputo.
-- ---------------------------------------------------------------------------
SELECT
  pl.descripcion                        AS plan,
  s.numero                              AS venta_del_plan,
  s.estado                              AS estado_de_esa_venta,
  pl.anulado_en,
  pl.monto_financiado_centavos / 100.0  AS financiado,
  pl.recargo_centavos          / 100.0  AS recargo,
  pl.total_a_pagar_centavos    / 100.0  AS total_del_plan,
  i.numero                              AS cuota,
  i.monto_centavos             / 100.0  AS cuota_monto,
  i.pagado_centavos            / 100.0  AS cuota_pagado,
  i.estado                              AS cuota_estado,
  i.vencimiento
FROM credit_plans pl
JOIN installments i ON i.plan_id = pl.id
LEFT JOIN sales s   ON s.id = pl.sale_id
WHERE pl.credit_account_id IN (
  SELECT ca.id FROM credit_accounts ca
  JOIN customers c ON c.id = ca.customer_id
  WHERE c.nombre ILIKE '%sandra%ruiz%'
)
ORDER BY pl.created_at, i.numero;

-- ---------------------------------------------------------------------------
-- 6. Cada vez que el sistema toco el saldo, con el antes y el despues.
--
--    Esta es la que contesta «que paso»: si el saldo bajo de golpe, acá esta
--    la operacion que lo bajo, cuando, quien y por que.
-- ---------------------------------------------------------------------------
SELECT
  a.created_at,
  a.accion,
  u.nombre                                        AS usuario,
  (a.valor_anterior->>'saldoCentavos')::numeric / 100.0 AS saldo_antes,
  (a.valor_nuevo   ->>'saldoCentavos')::numeric / 100.0 AS saldo_despues,
  COALESCE(a.valor_nuevo->>'moneda', a.valor_anterior->>'moneda') AS moneda,
  a.valor_nuevo->>'motivo'                        AS motivo
FROM audit_log a
LEFT JOIN users u ON u.id = a.usuario_id
WHERE a.entidad = 'credit_accounts'
  AND a.entidad_id IN (
    SELECT ca.id::text FROM credit_accounts ca
    JOIN customers c ON c.id = ca.customer_id
    WHERE c.nombre ILIKE '%sandra%ruiz%'
  )
ORDER BY a.created_at;

-- ---------------------------------------------------------------------------
-- 7. El control: saldo guardado contra saldo que sale de los movimientos.
--
--    Si estos dos numeros no son iguales, el saldo guardado quedo mal y hay
--    que corregirlo. La diferencia dice de cuanto.
-- ---------------------------------------------------------------------------
WITH cuenta AS (
  SELECT ca.id, ca.customer_id, ca.saldo_centavos
  FROM credit_accounts ca
  JOIN customers c ON c.id = ca.customer_id
  WHERE c.nombre ILIKE '%sandra%ruiz%'
),
ventas AS (
  SELECT COALESCE(SUM(
    COALESCE(f.fiado_centavos, 0)
    + s.recargo_financiacion_centavos
    - s.recargo_quitado_centavos
  ), 0) AS total
  FROM sales s
  JOIN cuenta ON cuenta.customer_id = s.cliente_id
  LEFT JOIN LATERAL (
    SELECT SUM(sp.monto_centavos) AS fiado_centavos
    FROM sale_payments sp
    WHERE sp.sale_id = s.id AND sp.medio = 'cuenta_corriente'
  ) f ON TRUE
  WHERE s.estado <> 'cancelled'
    AND s.tc_aplicado_centavos IS NULL   -- solo las de pesos (D62)
),
cobros AS (
  SELECT COALESCE(SUM(p.monto_centavos), 0) AS total
  FROM credit_payments p
  JOIN cuenta ON cuenta.id = p.credit_account_id
  WHERE p.moneda_deuda = 'ARS'
),
cargos AS (
  SELECT COALESCE(SUM(ch.monto_centavos), 0) AS total
  FROM credit_charges ch
  JOIN cuenta ON cuenta.id = ch.credit_account_id
  WHERE ch.moneda = 'ARS'
)
SELECT
  cuenta.saldo_centavos / 100.0                                   AS saldo_guardado,
  (ventas.total + cargos.total - cobros.total) / 100.0            AS saldo_segun_los_movimientos,
  (cuenta.saldo_centavos - (ventas.total + cargos.total - cobros.total)) / 100.0 AS diferencia,
  ventas.total / 100.0                                            AS ventas_fiadas_vigentes,
  cargos.total / 100.0                                            AS cargos_a_mano,
  cobros.total / 100.0                                            AS cobrado
FROM cuenta, ventas, cobros, cargos;
