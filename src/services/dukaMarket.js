'use strict';
/**
 * Customer ordering. NECPRA never receives the money: the customer pays the owner's Pochi la Biashara
 * number, types the M-PESA code, and the OWNER confirms it against their own M-PESA message.
 */
const crypto = require('crypto');

function mount({ router, run, tx, wrap, audit, ownedShop, HttpError, v: { str, money, qty, uuid, phoneKE, ensureObject } }) {
  const bad = (m) => new HttpError(400, m, 'VALIDATION_ERROR');
  const orderOut = (o) => ({
    id: o.id, shopId: o.shop_id, shopName: o.shop_name, items: o.items, subtotal: Number(o.subtotal),
    discount: Number(o.discount), total: Number(o.total), payTo: o.paid_to, mpesaReceipt: o.mpesa_receipt,
    pickupCode: o.pickup_code, collectorName: o.collector_name, collectorPhone: o.collector_phone,
    status: o.status, createdAt: o.created_at, collectedAt: o.collected_at
  });
  const ok = (res, data) => res.json({ success: true, data });

  async function memberShop(req, t) {
    const shopId = uuid(req.params.shopId, 'shopId', { required: true });
    const [s] = await run(
      `SELECT s.* FROM duka_shops s JOIN duka_members m ON m.shop_id = s.id AND m.user_id = :u
        WHERE s.id = :shopId AND s.status = 'active'`, { shopId, u: req.user.id }, t);
    if (!s) throw new HttpError(404, 'Join this shop first', 'NOT_JOINED');
    return s;
  }

  router.get('/market/shops', wrap(async (req, res) => {
    const q = `%${String(req.query.search || '').slice(0, 80).replace(/[\\%_]/g, '\\$&')}%`;
    const rows = await run(
      `SELECT s.id, s.name, s.location, (s.owner_id = :u) AS mine,
              (SELECT COUNT(*)::int FROM duka_products p WHERE p.shop_id = s.id AND p.is_active) AS "productCount", EXISTS(SELECT 1 FROM duka_members m WHERE m.shop_id = s.id AND m.user_id = :u) AS joined
         FROM duka_shops s WHERE s.status = 'active'
          AND (s.name ILIKE :q OR s.location ILIKE :q) ORDER BY joined DESC, lower(s.name) LIMIT 50`, { u: req.user.id, q });
    ok(res, { shops: rows });
  }));

  router.post('/market/shops/:shopId/join', wrap(async (req, res) => {
    const shopId = uuid(req.params.shopId, 'shopId', { required: true });
    await run(
      `INSERT INTO duka_members (shop_id,user_id) SELECT id, :u FROM duka_shops
        WHERE id = :shopId AND status = 'active' ON CONFLICT DO NOTHING RETURNING shop_id`,
      { shopId, u: req.user.id });
    await memberShop(req);
    ok(res, { joined: true });
  }));

  // Only what a customer may see: never the buying price.
  router.get('/market/shops/:shopId', wrap(async (req, res) => {
    const s = await memberShop(req);
    const rows = await run(
      `SELECT id, name, unit, selling_price, discount_percent, stock_qty FROM duka_products WHERE shop_id = :id AND is_active ORDER BY lower(name) LIMIT 500`, { id: s.id });
    ok(res, {
      shop: { id: s.id, name: s.name, location: s.location, payTo: s.pochi_phone, mine: s.owner_id === req.user.id },
      products: rows.map((p) => ({ id: p.id, name: p.name, unit: p.unit, price: Number(p.selling_price), discountPercent: Number(p.discount_percent), available: Number(p.stock_qty) }))
    });
  }));

  router.post('/market/shops/:shopId/orders', wrap(async (req, res) => {
    const b = ensureObject(req.body);
    if (!Array.isArray(b.items) || !b.items.length || b.items.length > 100) throw bad('Choose at least one product');
    const wanted = new Map();
    for (const i of b.items) {
      const id = uuid(i && i.productId, 'productId', { required: true });
      const n = qty(i.qty, 'Quantity', { required: true });
      if (!(n > 0)) throw bad('Quantity must be more than zero');
      wanted.set(id, (wanted.get(id) || 0) + n);
    }
    const collectorName = str(b.collectorName, 'Collector name', { max: 80 });
    const collectorPhone = phoneKE(b.collectorPhone, 'Collector phone');
    const order = await tx(async (t) => {
      const s = await memberShop(req, t);
      if (s.owner_id === req.user.id) throw new HttpError(409, 'You cannot order from your own shop', 'OWN_SHOP');
      if (!s.pochi_phone) throw new HttpError(409, 'This shop has not added its Pochi number yet, so you cannot order', 'NO_POCHI');
      const prods = await run(`SELECT * FROM duka_products WHERE shop_id = :s AND is_active AND id IN (:ids)`, { s: s.id, ids: [...wanted.keys()] }, t);
      if (prods.length !== wanted.size) throw bad('A product is no longer sold');
      let cents = 0, off = 0;
      const items = prods.map((p) => {
        const n = wanted.get(p.id);
        if (n > Number(p.stock_qty)) throw bad(`Only ${Number(p.stock_qty)} ${p.unit} of ${p.name} left`);
        const line = Math.round(n * Math.round(Number(p.selling_price) * 100));
        const lineOff = Math.round(line * Number(p.discount_percent) / 100); // set by the owner only
        cents += line;
        off += lineOff;
        return { productId: p.id, name: p.name, unit: p.unit, qty: n, price: Number(p.selling_price), discountPercent: Number(p.discount_percent), lineTotal: line / 100 };
      });
      if (cents - off <= 0) throw bad('The total must be more than zero');
      const [o] = await run(
        `INSERT INTO duka_orders (shop_id,user_id,items,subtotal,discount,total,paid_to,pickup_code,collector_name,collector_phone)
         VALUES (:s,:u,:items::jsonb,:sub,:off,:total,:to,:code,:cn,:cp) RETURNING *`,
        { s: s.id, u: req.user.id, items: JSON.stringify(items), sub: cents / 100, off: off / 100, total: (cents - off) / 100,
          to: s.pochi_phone, code: crypto.randomBytes(3).toString('hex').toUpperCase(), cn: collectorName, cp: collectorPhone }, t);
      return { ...o, shop_name: s.name };
    });
    ok(res, { order: orderOut(order) });
  }));

  router.get('/market/orders', wrap(async (req, res) => {
    const rows = await run(
      `SELECT o.*, s.name AS shop_name FROM duka_orders o JOIN duka_shops s ON s.id = o.shop_id
        WHERE o.user_id = :u ORDER BY o.created_at DESC LIMIT 100`, { u: req.user.id });
    ok(res, { orders: rows.map(orderOut) });
  }));

  router.post('/market/orders/:orderId/paid', wrap(async (req, res) => {
    const id = uuid(req.params.orderId, 'orderId', { required: true });
    const code = String(ensureObject(req.body).mpesaReceipt || '').trim().toUpperCase();
    if (!/^[A-Z0-9]{10}$/.test(code)) throw bad('Enter the 10-character M-PESA code from your message');
    const [used] = await run(
      `SELECT 1 AS x FROM duka_orders WHERE mpesa_receipt = :code AND status <> 'cancelled' AND id <> :id
       UNION ALL SELECT 1 FROM duka_sale_payments WHERE mpesa_receipt = :code LIMIT 1`, { code, id });
    if (used) throw new HttpError(409, 'That M-PESA code has already been used', 'MPESA_RECEIPT_USED');
    const [o] = await run(
      `UPDATE duka_orders SET mpesa_receipt = :code, status = 'payment_sent'
        WHERE id = :id AND user_id = :u AND status IN ('awaiting_payment','payment_sent') RETURNING *`, { code, id, u: req.user.id });
    if (!o) throw new HttpError(409, 'This order can no longer be changed', 'ORDER_LOCKED');
    ok(res, { order: orderOut(o) });
  }));

  router.post('/market/orders/:orderId/cancel', wrap(async (req, res) => {
    const id = uuid(req.params.orderId, 'orderId', { required: true });
    const [o] = await run(
      `UPDATE duka_orders SET status = 'cancelled' WHERE id = :id AND user_id = :u AND status = 'awaiting_payment' RETURNING *`,
      { id, u: req.user.id });
    if (!o) throw new HttpError(409, 'Only an unpaid order can be cancelled', 'ORDER_LOCKED');
    ok(res, { order: orderOut(o) });
  }));

  // A confirmed order becomes an ordinary Duka sale, so it shows in Sales, the dashboard and reports.
  async function recordSale(req, s, o, t) {
    const lines = [];
    let cogs = 0;
    for (const i of o.items) {
      const [p] = await run('SELECT * FROM duka_products WHERE id = :p AND shop_id = :s FOR UPDATE', { p: i.productId, s: s.id }, t);
      const left = p ? (Math.round(Number(p.stock_qty) * 1000) - Math.round(i.qty * 1000)) / 1000 : -1;
      if (left < 0) throw new HttpError(409, `Not enough stock for ${i.name}. Restock or refund the customer.`, 'INSUFFICIENT_STOCK');
      cogs += Math.round(i.qty * Math.round(Number(p.buying_price) * 100));
      lines.push({ i, p, left });
    }
    const [{ last_no: no }] = await run(
      `INSERT INTO duka_receipt_counters (shop_id, last_no) VALUES (:s, 1)
       ON CONFLICT (shop_id) DO UPDATE SET last_no = duka_receipt_counters.last_no + 1 RETURNING last_no`, { s: s.id }, t);
    await run(
      `INSERT INTO duka_sales (id,shop_id,receipt_no,subtotal,discount_amount,total,amount_paid,balance_due,cogs,payment_status,note,created_by)
       VALUES (:id,:s,:no,:sub,:off,:total,:total,0,:cogs,'paid',:note,:u) RETURNING id`,
      { id: o.id, s: s.id, no, sub: o.subtotal, off: o.discount, total: o.total, cogs: cogs / 100, note: `Online order ${o.pickup_code}`, u: req.user.id }, t);
    for (const { i, p, left } of lines) {
      await run(
        `INSERT INTO duka_sale_items (sale_id,shop_id,product_id,product_name,unit,qty,unit_price,unit_cost,line_total)
         VALUES (:id,:s,:p,:name,:unit,:q,:price,:cost,:line) RETURNING id`,
        { id: o.id, s: s.id, p: p.id, name: i.name, unit: i.unit, q: i.qty, price: i.price, cost: p.buying_price, line: i.lineTotal }, t);
      await run('UPDATE duka_products SET stock_qty = :left, updated_at = NOW() WHERE id = :p RETURNING id', { left, p: p.id }, t);
      await run(
        `INSERT INTO duka_stock_movements (shop_id,product_id,type,qty_change,balance_after,unit_cost,reference_type,reference_id,note,created_by)
         VALUES (:s,:p,'sale',:q,:left,:cost,'sale',:id,:note,:u) RETURNING id`,
        { s: s.id, p: p.id, q: -i.qty, left, cost: p.buying_price, id: o.id, note: `Sale #${no}`, u: req.user.id }, t);
    }
    await run(
      `INSERT INTO duka_sale_payments (sale_id,shop_id,method,amount,mpesa_receipt,channel,recipient_phone,verification,verified_by,verified_at)
       VALUES (:id,:s,'mpesa',:total,:code,'phone',:to,'manual_confirmed',:u,NOW()) RETURNING id`,
      { id: o.id, s: s.id, total: o.total, code: o.mpesa_receipt, to: o.paid_to, u: req.user.id }, t);
  }

  /* ── owner ── */
  router.get('/shops/:shopId/market-settings', wrap(async (req, res) => {
    const s = await ownedShop(req);
    const products = await run('SELECT id, name, selling_price, discount_percent FROM duka_products WHERE shop_id = :id AND is_active ORDER BY lower(name) LIMIT 500', { id: s.id });
    ok(res, { pochiPhone: s.pochi_phone, products: products.map((p) => ({ id: p.id, name: p.name, price: Number(p.selling_price), discountPercent: Number(p.discount_percent) })) });
  }));

  router.put('/shops/:shopId/market-settings', wrap(async (req, res) => {
    const phone = phoneKE(ensureObject(req.body).pochiPhone, 'Pochi number');
    await tx(async (t) => {
      const s = await ownedShop(req, { write: true, t, lock: true });
      await run('UPDATE duka_shops SET pochi_phone = :phone, updated_at = NOW() WHERE id = :id RETURNING id', { phone, id: s.id }, t);
      await audit(t, req, s.id, 'shop.market', 'shop', s.id, { pochiPhone: s.pochi_phone }, { pochiPhone: phone });
    });
    ok(res, { saved: true });
  }));

  router.put('/shops/:shopId/products/:productId/discount', wrap(async (req, res) => {
    const productId = uuid(req.params.productId, 'productId', { required: true });
    const percent = money(ensureObject(req.body).discountPercent, 'Discount') || 0;
    if (percent > 90) throw bad('Discount cannot be more than 90%');
    await tx(async (t) => {
      const s = await ownedShop(req, { write: true, t, lock: true });
      const [p] = await run('UPDATE duka_products SET discount_percent = :percent, updated_at = NOW() WHERE id = :p AND shop_id = :s RETURNING id', { percent, p: productId, s: s.id }, t);
      if (!p) throw new HttpError(404, 'Product not found', 'PRODUCT_NOT_FOUND');
      await audit(t, req, s.id, 'product.discount', 'product', productId, null, { discountPercent: percent });
    });
    ok(res, { saved: true });
  }));

  router.get('/shops/:shopId/orders', wrap(async (req, res) => {
    const s = await ownedShop(req);
    const rows = await run(`SELECT * FROM duka_orders WHERE shop_id = :id ORDER BY created_at DESC LIMIT 200`, { id: s.id });
    ok(res, { orders: rows.map(orderOut) });
  }));

  router.post('/shops/:shopId/orders/:orderId/:action', wrap(async (req, res) => {
    const id = uuid(req.params.orderId, 'orderId', { required: true });
    const action = req.params.action;
    const order = await tx(async (t) => {
      const s = await ownedShop(req, { write: true, t, lock: true });
      const [o] = await run('SELECT * FROM duka_orders WHERE id = :id AND shop_id = :s FOR UPDATE', { id, s: s.id }, t);
      if (!o) throw new HttpError(404, 'Order not found', 'ORDER_NOT_FOUND');
      const rule = { confirm: ['payment_sent', 'confirmed'], reject: ['payment_sent', 'awaiting_payment'], collected: ['confirmed', 'collected'] }[action];
      if (!rule || o.status !== rule[0]) throw new HttpError(409, 'That step is not allowed for this order', 'ORDER_LOCKED');
      if (action === 'confirm') await recordSale(req, s, o, t);
      const [after] = await run(
        `UPDATE duka_orders SET status = :st, mpesa_receipt = ${action === 'reject' ? 'NULL' : 'mpesa_receipt'},
           collected_at = ${action === 'collected' ? 'NOW()' : 'collected_at'} WHERE id = :id RETURNING *`, { st: rule[1], id }, t);
      await audit(t, req, s.id, `order.${action}`, 'order', id, { status: o.status, mpesaReceipt: o.mpesa_receipt }, { status: rule[1] });
      return after;
    });
    ok(res, { order: orderOut(order) });
  }));
}

module.exports = { mount };
