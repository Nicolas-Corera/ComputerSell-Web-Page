-- Envío propio con seguimiento en vivo (0046).
-- El código sale solo para el admin, la posición solo se ve con número y código
-- correctos y el reparto activo, y se borra al entregar.

select sandbox.as_user('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
select public.set_order_status(test.fx('order_a'), 'pagado');

-- Un cliente no puede despachar ni mandar ubicación
select sandbox.as_user('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select test.fails('select public.admin_dispatch_private(test.fx(''order_a''))', 'Solo administradores', 'un cliente no despacha');
select test.fails('select public.delivery_start(array[test.fx(''order_a'')])', 'Solo administradores', 'un cliente no inicia repartos');
select test.fails('select public.delivery_ping(array[test.fx(''order_a'')], -34.6, -58.4)', 'Solo administradores', 'un cliente no manda ubicación');

select sandbox.as_user('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
select public.admin_dispatch_private(test.fx('order_a'));
select sandbox.as_operator();
create temp table pt as select number, tracking as code from public.orders where id = test.fx('order_a');
grant select on pt to anon;
select test.ok((select code from pt) ~ '^CSE-[2-9A-HJKMNP-Z]{8}$', 'genera un código propio');
select test.ok((select carrier = 'propio' and status = 'enviado' from public.orders where id = test.fx('order_a')), 'queda despachado como envío propio');

-- Sin reparto activo: estado sí, posición no
select sandbox.as_anon();
select test.ok((public.get_private_tracking((select number from pt), (select code from pt))->>'live')::boolean is false, 'sin reparto no hay mapa');
select test.ok(public.get_private_tracking((select number from pt), 'CSE-22222222') is null, 'código incorrecto no devuelve nada');
select test.ok(public.get_private_tracking((select number from pt) + 1, (select code from pt)) is null, 'número incorrecto no devuelve nada');
select test.fails('select * from public.delivery_live', 'permission denied', 'anon no lee las posiciones');

-- Reparto activo
select sandbox.as_user('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
select public.delivery_start(array[test.fx('order_a')]);
select test.ok(public.delivery_ping(array[test.fx('order_a')], -34.6, -58.4, 10) = 1, 'el ping actualiza el pedido');
select test.fails('select public.delivery_ping(array[test.fx(''order_a'')], 999, 0)', 'inválida', 'posición fuera de rango');
select sandbox.as_anon();
select test.ok((public.get_private_tracking((select number from pt), lower((select code from pt)))->>'lat')::numeric = -34.6, 'con código se ve la posición');

-- El cliente dueño del pedido tampoco lee la tabla
select sandbox.as_user('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
select test.ok((select count(*) from public.delivery_live) = 0, 'un cliente no ve filas de delivery_live');

-- Entregado: se borra la posición
select sandbox.as_user('dddddddd-dddd-4ddd-8ddd-dddddddddddd');
select public.set_order_status(test.fx('order_a'), 'entregado');
select sandbox.as_operator();
select test.ok(not exists (select 1 from public.delivery_live), 'al entregar se borra la ubicación');
select sandbox.as_anon();
select test.ok(public.get_private_tracking((select number from pt), (select code from pt))->>'status' = 'entregado', 'muestra entregado');
select sandbox.as_operator();
