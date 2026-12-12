-- Envío propio con seguimiento en vivo.
--
-- El dueño puede repartir un pedido él mismo en vez de mandarlo por Correo
-- Argentino. Recibe un código propio (CSE-XXXXXXXX) que se guarda en
-- orders.tracking, así que el aviso, el correo y "Mis compras" funcionan igual
-- que con el código del correo. Mientras reparte, el panel manda la ubicación
-- y la tienda la muestra en /seguimiento a quien tenga número Y código.
--
-- No redefine set_order_status: admin_dispatch_private la llama.

-- ---------- Tipo de envío ----------
alter table public.orders add column if not exists carrier text not null default 'correo';
alter table public.orders drop constraint if exists orders_carrier_check;
alter table public.orders add constraint orders_carrier_check check (carrier in ('correo', 'propio'));

-- El tipo sale del código: CSE- es envío propio, cualquier otro es del correo
create or replace function private.set_order_carrier()
returns trigger language plpgsql set search_path = public as $$
begin
  if new.tracking is distinct from old.tracking then
    new.carrier := case when new.tracking like 'CSE-%' then 'propio' else 'correo' end;
  end if;
  return new;
end $$;
drop trigger if exists orders_carrier on public.orders;
create trigger orders_carrier before update of tracking on public.orders
  for each row execute function private.set_order_carrier();

-- ---------- Posición del reparto (solo la última, una fila por pedido) ----------
create table if not exists public.delivery_live (
  order_id uuid primary key references public.orders(id) on delete cascade,
  lat double precision check (lat between -90 and 90),
  lng double precision check (lng between -180 and 180),
  accuracy double precision,
  started_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  ended_at timestamptz
);
alter table public.delivery_live enable row level security;
revoke all on public.delivery_live from public, anon, authenticated;
grant select on public.delivery_live to authenticated;
drop policy if exists delivery_live_admin_read on public.delivery_live;
create policy delivery_live_admin_read on public.delivery_live for select to authenticated using (public.is_admin());

-- Entregado o cancelado: se borra la ubicación
create or replace function private.clear_delivery_live()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if new.status in ('entregado', 'cancelado') then
    delete from public.delivery_live where order_id = new.id;
  end if;
  return new;
end $$;
drop trigger if exists orders_clear_delivery on public.orders;
create trigger orders_clear_delivery after update of status on public.orders
  for each row execute function private.clear_delivery_live();

-- ---------- Código propio ----------
-- 8 caracteres sin los que se confunden (0/O, 1/I/L)
create or replace function private.gen_private_tracking()
returns text language plpgsql volatile set search_path = public as $$
declare
  v_chars constant text := '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
  v_bytes bytea;
  v_code text;
  i integer;
begin
  loop
    -- Bytes 0-5 y 10-11 de un uuid v4: los que no tienen bits fijos
    v_bytes := uuid_send(gen_random_uuid());
    v_code := 'CSE-';
    foreach i in array array[0, 1, 2, 3, 4, 5, 10, 11] loop
      v_code := v_code || substr(v_chars, 1 + get_byte(v_bytes, i) % length(v_chars), 1);
    end loop;
    exit when not exists (select 1 from public.orders where tracking = v_code);
  end loop;
  return v_code;
end $$;
revoke all on function private.gen_private_tracking() from public, anon, authenticated;

-- ---------- Panel ----------
-- Despacha como envío propio y devuelve el código
create or replace function public.admin_dispatch_private(p_order uuid)
returns text language plpgsql security definer set search_path = public as $$
declare
  v_o public.orders%rowtype;
  v_code text;
begin
  if not public.is_admin() then raise exception 'Solo administradores'; end if;
  select * into v_o from public.orders where orders.id = p_order for update;
  if not found then raise exception 'Orden inexistente'; end if;
  if v_o.status not in ('pagado', 'preparando', 'enviado') then
    raise exception 'El pedido tiene que estar pagado para despacharlo';
  end if;
  v_code := case when v_o.tracking like 'CSE-%' then v_o.tracking else private.gen_private_tracking() end;
  perform public.set_order_status(p_order, 'enviado', '', v_code);
  return v_code;
end $$;
revoke all on function public.admin_dispatch_private(uuid) from public, anon;
grant execute on function public.admin_dispatch_private(uuid) to authenticated;

-- Empieza un viaje con estos pedidos (cierra los repartos que no estén en la lista)
create or replace function public.delivery_start(p_orders uuid[])
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Solo administradores'; end if;
  if coalesce(cardinality(p_orders), 0) = 0 then raise exception 'Elegí al menos un pedido'; end if;
  if exists (
    select 1 from unnest(p_orders) as x(id)
    left join public.orders o on o.id = x.id and o.status = 'enviado' and o.carrier = 'propio'
    where o.id is null
  ) then raise exception 'Solo pedidos de envío propio despachados'; end if;

  update public.delivery_live set ended_at = now(), lat = null, lng = null, accuracy = null
    where ended_at is null and not (order_id = any (p_orders));
  insert into public.delivery_live (order_id)
    select distinct x.id from unnest(p_orders) as x(id)
    on conflict (order_id) do update set started_at = now(), updated_at = now(), ended_at = null, lat = null, lng = null, accuracy = null;
end $$;
revoke all on function public.delivery_start(uuid[]) from public, anon;
grant execute on function public.delivery_start(uuid[]) to authenticated;

-- Nueva posición. Devuelve cuántos pedidos siguen en reparto
create or replace function public.delivery_ping(p_orders uuid[], p_lat double precision, p_lng double precision, p_accuracy double precision default null)
returns integer language plpgsql security definer set search_path = public as $$
declare
  v_n integer;
begin
  if not public.is_admin() then raise exception 'Solo administradores'; end if;
  -- "not (... between ...)" también rechaza NaN
  if p_lat is null or p_lng is null or not (p_lat between -90 and 90) or not (p_lng between -180 and 180) then
    raise exception 'Ubicación inválida';
  end if;
  update public.delivery_live d set lat = p_lat, lng = p_lng, accuracy = p_accuracy, updated_at = now()
    from public.orders o
    where d.order_id = any (p_orders) and d.ended_at is null
      and o.id = d.order_id and o.status = 'enviado' and o.carrier = 'propio';
  get diagnostics v_n = row_count;
  return v_n;
end $$;
revoke all on function public.delivery_ping(uuid[], double precision, double precision, double precision) from public, anon;
grant execute on function public.delivery_ping(uuid[], double precision, double precision, double precision) to authenticated;

-- Termina el reparto de un pedido (sin pedido: todos) y borra la posición
create or replace function public.delivery_stop(p_order uuid default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.is_admin() then raise exception 'Solo administradores'; end if;
  update public.delivery_live set ended_at = now(), lat = null, lng = null, accuracy = null
    where ended_at is null and (p_order is null or order_id = p_order);
end $$;
revoke all on function public.delivery_stop(uuid) from public, anon;
grant execute on function public.delivery_stop(uuid) to authenticated;

-- ---------- Tienda (público) ----------
-- Solo con número Y código. Sin datos del cliente. La posición solo sale con el
-- reparto activo y actualizada en los últimos 30 minutos. null = no existe.
create or replace function public.get_private_tracking(p_number integer, p_code text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_o public.orders%rowtype;
  v_d public.delivery_live%rowtype;
  v_live boolean;
begin
  select * into v_o from public.orders
    where number = p_number and carrier = 'propio' and tracking = upper(trim(coalesce(p_code, '')))
      and status in ('enviado', 'entregado', 'cancelado');
  if not found then return null; end if;
  select * into v_d from public.delivery_live where order_id = v_o.id;
  v_live := coalesce(v_o.status = 'enviado' and v_d.ended_at is null and v_d.lat is not null
    and v_d.updated_at > now() - interval '30 minutes', false);
  return jsonb_build_object(
    'number', v_o.number,
    'status', v_o.status,
    'dispatched_at', (select min(created_at) from public.order_events where order_id = v_o.id and status = 'enviado'),
    'delivered_at', (select min(created_at) from public.order_events where order_id = v_o.id and status = 'entregado'),
    'live', v_live,
    'lat', case when v_live then v_d.lat end,
    'lng', case when v_live then v_d.lng end,
    'accuracy', case when v_live then v_d.accuracy end,
    'age_seconds', case when v_live then greatest(0, extract(epoch from now() - v_d.updated_at))::integer end
  );
end $$;
revoke all on function public.get_private_tracking(integer, text) from public;
grant execute on function public.get_private_tracking(integer, text) to anon, authenticated;
