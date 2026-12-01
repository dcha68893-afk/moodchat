'use strict';
/**
 * NECPRA Intelligence: secure, READ-ONLY server tools.
 *  - The engine never sees the database. It calls a tool by name with validated arguments; the tool runs fixed, parameterised SQL.
 *  - Every query is scoped to the caller: shops are looked up with `owner_id = :userId`, wallet rows with `user_id = :userId`.
 *    A shopId supplied by the client is only ever used together with that owner filter, so another user's shop returns "not found".
 *  - Tools never write. Writes (a sale, an expense, a payment) stay on the existing confirmed screens / routes.
 *  - Every answer says what it KNOWS (counted from records) versus what is PREDICTED (forecast, with a confidence label).
 */
const F = require('./forecast');

const TZ = "'Africa/Nairobi'";
const kes = (n) => 'KES ' + Number(n || 0).toLocaleString('en-KE', { maximumFractionDigits: 0 });
const PERIODS = { today: [0, 0], yesterday: [1, 1], week: [6, 0], last_week: [13, 7], month: [29, 0], last_month: [59, 30] };

function createTools(opts = {}) {
  const sq = opts.getSequelize || (() => require('../../models').sequelize);
  const q = (sql, r) => sq().query(sql, { replacements: r, type: 'SELECT' });
  const todayNairobi = async () => (await q(`SELECT to_char((NOW() AT TIME ZONE ${TZ})::date,'YYYY-MM-DD') AS d`))[0].d;

  async function shopFor(userId, shopId) {
    const rows = shopId
      ? await q(`SELECT id, name FROM duka_shops WHERE id = :shopId AND owner_id = :userId AND status = 'active'`, { shopId: String(shopId), userId: Number(userId) })
      : await q(`SELECT id, name FROM duka_shops WHERE owner_id = :userId AND status = 'active' ORDER BY created_at ASC LIMIT 1`, { userId: Number(userId) });
    return rows[0] || null;
  }
  const noShop = { ok: false, error: 'no_shop', say: { en: 'I could not find a DUKA shop on your account.', sw: 'Sijapata duka kwenye akaunti yako.' } };

  const daily = (table, valueSql, shopId, days) => q(
    `SELECT to_char((${table === 'sales' ? 'sold_at' : 'expense_date::timestamp'} AT TIME ZONE ${table === 'sales' ? TZ : "'UTC'"})::date,'YYYY-MM-DD') AS date, SUM(${valueSql})::float AS value
       FROM ${table === 'sales' ? "duka_sales WHERE status = 'completed'" : "duka_expenses WHERE status = 'active'"} AND shop_id = :shopId
        AND ${table === 'sales' ? 'sold_at' : 'expense_date'} >= (NOW() AT TIME ZONE ${TZ})::date - :days::int GROUP BY 1`, { shopId, days });
  const range = async (period) => { const [a, b] = PERIODS[period] || PERIODS.today; return { from: `(NOW() AT TIME ZONE ${TZ})::date - ${a}`, to: `(NOW() AT TIME ZONE ${TZ})::date - ${b}` }; };

  async function summary(shopId, period) {
    const { from, to } = await range(period);
    const [s] = await q(`SELECT COALESCE(SUM(total),0)::float AS revenue, COALESCE(SUM(cogs),0)::float AS cogs, COUNT(*)::int AS n FROM duka_sales
        WHERE shop_id = :shopId AND status = 'completed' AND (sold_at AT TIME ZONE ${TZ})::date BETWEEN ${from} AND ${to}`, { shopId });
    const [e] = await q(`SELECT COALESCE(SUM(amount),0)::float AS expenses FROM duka_expenses WHERE shop_id = :shopId AND status = 'active' AND expense_date BETWEEN ${from} AND ${to}`, { shopId });
    return { revenue: s.revenue, cogs: s.cogs, sales: s.n, expenses: e.expenses, grossProfit: s.revenue - s.cogs, netProfit: s.revenue - s.cogs - e.expenses };
  }

  const tools = {
    async 'duka.sales_summary'({ userId, shopId, period = 'today' }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const s = await summary(shop.id, period);
      return { ok: true, kind: 'known', data: Object.assign({ period }, s), say: { en: `${period}: ${s.sales} sales, ${kes(s.revenue)} taken.`, sw: `${period}: mauzo ${s.sales}, jumla ${kes(s.revenue)}.` } };
    },

    async 'duka.profit'({ userId, shopId, period = 'month' }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const s = await summary(shop.id, period);
      return { ok: true, kind: 'known', data: Object.assign({ period }, s),
        say: { en: `Net profit ${period}: ${kes(s.netProfit)} (sales ${kes(s.revenue)}, cost of goods ${kes(s.cogs)}, expenses ${kes(s.expenses)}).`, sw: `Faida halisi ${period}: ${kes(s.netProfit)} (mauzo ${kes(s.revenue)}, gharama ya bidhaa ${kes(s.cogs)}, matumizi ${kes(s.expenses)}).` } };
    },

    async 'duka.unpaid_customers'({ userId, shopId, who }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const rows = await q(`SELECT c.name, SUM(s.balance_due)::float AS owed FROM duka_sales s LEFT JOIN duka_customers c ON c.id = s.customer_id
          WHERE s.shop_id = :shopId AND s.status = 'completed' AND s.balance_due > 0 AND (:who::text IS NULL OR lower(COALESCE(c.name, s.customer_name)) LIKE lower(:like))
          GROUP BY c.name ORDER BY owed DESC LIMIT 10`, { shopId: shop.id, who: who || null, like: '%' + String(who || '') + '%' });
      const total = rows.reduce((a, r) => a + r.owed, 0);
      return { ok: true, kind: 'known', data: { customers: rows, total }, say: rows.length ? { en: `${rows.length} customer(s) owe you ${kes(total)}. Largest: ${rows[0].name || 'walk-in'} ${kes(rows[0].owed)}.`, sw: `Wateja ${rows.length} wanadaiwa ${kes(total)}. Mkubwa: ${rows[0].name || 'mteja'} ${kes(rows[0].owed)}.` } : { en: 'No customer owes you anything.', sw: 'Hakuna mteja anayekudai.' } };
    },

    async 'duka.slow_movers'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const rows = await q(`SELECT p.id, p.name, p.stock_qty::float AS stock, p.buying_price::float AS unit_cost,
            COALESCE((SELECT SUM(i.qty) FROM duka_sale_items i JOIN duka_sales s ON s.id = i.sale_id WHERE i.product_id = p.id AND s.status = 'completed' AND s.sold_at > NOW() - INTERVAL '30 days'),0)::float AS sold,
            (SELECT EXTRACT(DAY FROM NOW() - MAX(s.sold_at))::int FROM duka_sale_items i JOIN duka_sales s ON s.id = i.sale_id WHERE i.product_id = p.id AND s.status = 'completed') AS last_days
          FROM duka_products p WHERE p.shop_id = :shopId AND p.is_active AND p.stock_qty > 0`, { shopId: shop.id });
      const list = F.slowMovers(rows.map((r) => ({ id: r.id, name: r.name, stock: r.stock, soldQtyWindow: r.sold, lastSoldDaysAgo: r.last_days, unitCost: r.unit_cost }))).slice(0, 8);
      const tied = list.reduce((a, x) => a + x.tiedUpCapital, 0);
      return { ok: true, kind: 'known', data: { items: list, tiedUpCapital: tied }, say: list.length ? { en: `${list.length} slow product(s) hold about ${kes(tied)} of stock. Slowest: ${list[0].name}.`, sw: `Bidhaa ${list.length} zinakaa, zimefunga takriban ${kes(tied)}. Polepole zaidi: ${list[0].name}.` } : { en: 'No slow-moving products found.', sw: 'Hakuna bidhaa zinazokaa.' } };
    },

    async 'duka.best_sellers'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const rows = await q(`SELECT i.product_name AS name, SUM(i.qty)::float AS qty, SUM(i.line_total - i.qty * i.unit_cost)::float AS margin FROM duka_sale_items i JOIN duka_sales s ON s.id = i.sale_id
          WHERE s.shop_id = :shopId AND s.status = 'completed' AND s.sold_at > NOW() - INTERVAL '30 days' GROUP BY i.product_name ORDER BY margin DESC LIMIT 5`, { shopId: shop.id });
      return { ok: true, kind: 'known', data: { items: rows }, say: rows.length ? { en: `Top earners (30 days): ${rows.map((r) => `${r.name} ${kes(r.margin)}`).join(', ')}.`, sw: `Zinazoleta faida (siku 30): ${rows.map((r) => `${r.name} ${kes(r.margin)}`).join(', ')}.` } : { en: 'No sales in the last 30 days.', sw: 'Hakuna mauzo siku 30 zilizopita.' } };
    },

    async 'duka.restock'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const rows = await q(`SELECT p.id, p.name, p.stock_qty::float AS stock, p.min_stock::float AS min_stock,
            COALESCE((SELECT SUM(i.qty) FROM duka_sale_items i JOIN duka_sales s ON s.id = i.sale_id WHERE i.product_id = p.id AND s.status = 'completed' AND s.sold_at > NOW() - INTERVAL '28 days'),0)::float AS sold28,
            (SELECT COUNT(DISTINCT (s.sold_at AT TIME ZONE ${TZ})::date) FROM duka_sale_items i JOIN duka_sales s ON s.id = i.sale_id WHERE i.product_id = p.id AND s.status = 'completed' AND s.sold_at > NOW() - INTERVAL '28 days')::int AS days
          FROM duka_products p WHERE p.shop_id = :shopId AND p.is_active`, { shopId: shop.id });
      const out = [];
      for (const r of rows) {
        const avg = r.sold28 / 28;
        const ro = F.reorderQuantity({ stock: r.stock, avgDaily: avg, sigmaDaily: avg * 0.5 });
        const conf = r.days >= 12 ? 'moderate' : r.days >= 5 ? 'preliminary' : 'insufficient';
        if (ro.qty > 0 && conf !== 'insufficient') out.push({ id: r.id, name: r.name, stock: r.stock, suggestedQty: ro.qty, daysOfStock: ro.daysOfStock, confidence: conf });
        else if (r.stock <= r.min_stock && r.min_stock > 0) out.push({ id: r.id, name: r.name, stock: r.stock, suggestedQty: null, daysOfStock: null, confidence: 'insufficient', note: 'Below your minimum level; not enough sales history to suggest a quantity.' });
      }
      out.sort((a, b) => (a.daysOfStock == null ? 1e9 : a.daysOfStock) - (b.daysOfStock == null ? 1e9 : b.daysOfStock));
      const top = out.slice(0, 8);
      return { ok: true, kind: 'predicted', data: { items: top, method: 'avg daily sales over 28 days, 2-day lead time + 7-day cover + safety buffer', estimate: true },
        say: top.length ? { en: `Consider restocking: ${top.slice(0, 4).map((x) => x.name + (x.suggestedQty ? ' (~' + x.suggestedQty + ')' : '')).join(', ')}. These are estimates from your recent sales.`, sw: `Fikiria kuagiza: ${top.slice(0, 4).map((x) => x.name + (x.suggestedQty ? ' (~' + x.suggestedQty + ')' : '')).join(', ')}. Haya ni makadirio kutokana na mauzo yako ya hivi karibuni.` } : { en: 'Nothing needs restocking right now, based on recent sales.', sw: 'Hakuna kinachohitaji kuagizwa sasa, kulingana na mauzo ya hivi karibuni.' } };
    },

    async 'duka.forecast'({ userId, shopId, period }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const today = await todayNairobi();
      const rows = await daily('sales', 'total', shop.id, 90);
      const from = rows.length ? rows.map((r) => r.date).sort()[0] : today;
      const r = F.forecastSeries(F.dailySeries(rows, from, today), period === 'month' ? 30 : 7);
      if (!r.forecast) return { ok: true, kind: 'predicted', data: r, say: { en: 'There is not enough sales history yet to forecast honestly. Keep recording sales and ask again in a couple of weeks.', sw: 'Bado hakuna historia ya kutosha ya mauzo kukadiria. Endelea kurekodi mauzo, uliza tena baada ya wiki mbili.' } };
      const label = r.confidence === 'preliminary' ? 'early estimate' : r.confidence;
      return { ok: true, kind: 'predicted', data: r, say: { en: `Expected sales next ${period === 'month' ? '30' : '7'} days: about ${kes(r.forecast.total)} (likely between ${kes(r.forecast.low)} and ${kes(r.forecast.high)}; ${label}).`, sw: `Mauzo yanayotarajiwa siku ${period === 'month' ? '30' : '7'} zijazo: takriban ${kes(r.forecast.total)} (huenda kati ya ${kes(r.forecast.low)} na ${kes(r.forecast.high)}; ${label}).` } };
    },

    async 'duka.why'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const cur = await summary(shop.id, 'week'), prev = await summary(shop.id, 'last_week');
      const cmp = F.compareWindows([cur.revenue], [prev.revenue]);
      const drivers = [];
      if (cur.sales !== prev.sales) drivers.push({ en: `number of sales ${prev.sales} -> ${cur.sales}`, sw: `idadi ya mauzo ${prev.sales} -> ${cur.sales}` });
      const avgC = cur.sales ? cur.revenue / cur.sales : 0, avgP = prev.sales ? prev.revenue / prev.sales : 0;
      if (avgP && Math.abs(avgC - avgP) / avgP > 0.1) drivers.push({ en: `average sale ${kes(avgP)} -> ${kes(avgC)}`, sw: `wastani wa mauzo ${kes(avgP)} -> ${kes(avgC)}` });
      if (Math.abs(cur.expenses - prev.expenses) > 0.1 * Math.max(prev.expenses, 1)) drivers.push({ en: `expenses ${kes(prev.expenses)} -> ${kes(cur.expenses)}`, sw: `matumizi ${kes(prev.expenses)} -> ${kes(cur.expenses)}` });
      const prods = await q(`WITH w AS (SELECT i.product_name AS n, SUM(i.line_total) FILTER (WHERE (s.sold_at AT TIME ZONE ${TZ})::date > (NOW() AT TIME ZONE ${TZ})::date - 7)::float AS cur,
              SUM(i.line_total) FILTER (WHERE (s.sold_at AT TIME ZONE ${TZ})::date <= (NOW() AT TIME ZONE ${TZ})::date - 7)::float AS prev
            FROM duka_sale_items i JOIN duka_sales s ON s.id = i.sale_id WHERE s.shop_id = :shopId AND s.status = 'completed' AND s.sold_at > NOW() - INTERVAL '14 days' GROUP BY i.product_name)
          SELECT n, COALESCE(cur,0) - COALESCE(prev,0) AS diff FROM w ORDER BY abs(COALESCE(cur,0) - COALESCE(prev,0)) DESC LIMIT 2`, { shopId: shop.id });
      prods.forEach((p) => drivers.push({ en: `${p.n} ${p.diff >= 0 ? 'rose' : 'fell'} by ${kes(Math.abs(p.diff))}`, sw: `${p.n} ${p.diff >= 0 ? 'imepanda' : 'imeshuka'} kwa ${kes(Math.abs(p.diff))}` }));
      const dir = { up: ['up', 'juu'], down: ['down', 'chini'], flat: ['unchanged', 'sawa'] }[cmp.direction];
      return { ok: true, kind: 'known', data: { thisWeek: cur, lastWeek: prev, comparison: cmp, drivers }, caveat: 'These are what changed in your records; they are not proven causes.',
        say: { en: `Sales this week ${kes(cmp.current)} vs ${kes(cmp.previous)} last week (${dir[0]}${cmp.pct != null ? ' ' + cmp.pct + '%' : ''}). What changed: ${drivers.map((d) => d.en).join('; ') || 'nothing notable'}. These are changes in your records, not proven causes.`,
          sw: `Mauzo wiki hii ${kes(cmp.current)} dhidi ya ${kes(cmp.previous)} wiki iliyopita (${dir[1]}${cmp.pct != null ? ' ' + cmp.pct + '%' : ''}). Kilichobadilika: ${drivers.map((d) => d.sw).join('; ') || 'hakuna cha kutajwa'}. Hizi ni mabadiliko kwenye rekodi zako, si sababu zilizothibitishwa.` } };
    },

    async 'duka.expense_review'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const rows = await q(`SELECT category, SUM(amount) FILTER (WHERE expense_date > (NOW() AT TIME ZONE ${TZ})::date - 30)::float AS cur, SUM(amount) FILTER (WHERE expense_date <= (NOW() AT TIME ZONE ${TZ})::date - 30 AND expense_date > (NOW() AT TIME ZONE ${TZ})::date - 60)::float AS prev
          FROM duka_expenses WHERE shop_id = :shopId AND status = 'active' AND expense_date > (NOW() AT TIME ZONE ${TZ})::date - 60 GROUP BY category`, { shopId: shop.id });
      const flagged = rows.filter((r) => (r.cur || 0) > 0 && (r.prev || 0) > 0 && r.cur > r.prev * 1.5 && r.cur - r.prev >= 500).map((r) => ({ category: r.category, last30: r.cur, before: r.prev }));
      const top = rows.slice().sort((a, b) => (b.cur || 0) - (a.cur || 0))[0];
      return { ok: true, kind: 'known', data: { flagged, biggest: top ? { category: top.category, last30: top.cur } : null }, caveat: 'Only you know whether a cost is necessary; this flags what grew.',
        say: flagged.length ? { en: `Expenses that grew a lot: ${flagged.map((f) => `${f.category} ${kes(f.before)} -> ${kes(f.last30)}`).join('; ')}. Worth checking whether they are needed.`, sw: `Matumizi yaliyoongezeka sana: ${flagged.map((f) => `${f.category} ${kes(f.before)} -> ${kes(f.last30)}`).join('; ')}. Angalia kama ni ya lazima.` } : { en: top ? `No expense grew sharply. Your biggest category is ${top.category} (${kes(top.cur)} in 30 days).` : 'No expenses recorded yet.', sw: top ? `Hakuna matumizi yaliyopanda sana. Kubwa zaidi ni ${top.category} (${kes(top.cur)} siku 30).` : 'Hakuna matumizi yaliyorekodiwa.' } };
    },

    async 'duka.anomalies'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const today = await todayNairobi();
      const rows = await daily('sales', 'total', shop.id, 60);
      if (!rows.length) return { ok: true, kind: 'known', data: { anomalies: [] }, say: { en: 'No sales recorded yet, so nothing to compare.', sw: 'Hakuna mauzo yaliyorekodiwa bado.' } };
      const from = rows.map((r) => r.date).sort()[0];
      const found = F.detectAnomalies(F.dailySeries(rows, from, today)).slice(-5);
      return { ok: true, kind: 'predicted', data: { anomalies: found }, caveat: 'Unusual does not mean wrong; check the day.',
        say: found.length ? { en: `Unusual days: ${found.map((a) => `${a.date} ${kes(a.value)} (normally ~${kes(a.expected)})`).join('; ')}.`, sw: `Siku zisizo za kawaida: ${found.map((a) => `${a.date} ${kes(a.value)} (kawaida ~${kes(a.expected)})`).join('; ')}.` } : { en: 'Nothing unusual in your recent sales.', sw: 'Hakuna kisicho cha kawaida kwenye mauzo yako ya hivi karibuni.' } };
    },

    async 'duka.business_summary'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const [sales] = await q(`SELECT COUNT(*)::int AS transactions,
          COALESCE(SUM(total),0)::float AS revenue, COALESCE(SUM(cogs),0)::float AS cogs
        FROM duka_sales WHERE shop_id = :shopId AND status = 'completed'
          AND sold_at >= NOW() - INTERVAL '30 days'`, { shopId: shop.id });
      const [inventory] = await q(`SELECT COUNT(*) FILTER (WHERE is_active)::int AS products,
          COUNT(*) FILTER (WHERE is_active AND (stock_qty <= 0 OR (min_stock > 0 AND stock_qty <= min_stock)))::int AS low_stock,
          COALESCE(SUM(stock_qty * buying_price) FILTER (WHERE is_active),0)::float AS stock_cost
        FROM duka_products WHERE shop_id = :shopId`, { shopId: shop.id });
      const [expenses] = await q(`SELECT COALESCE(SUM(amount),0)::float AS total
        FROM duka_expenses WHERE shop_id = :shopId AND status = 'active'
          AND expense_date >= (NOW() AT TIME ZONE ${TZ})::date - 30`, { shopId: shop.id });
      const [debts] = await q(`SELECT COUNT(DISTINCT customer_id)::int AS customers,
          COALESCE(SUM(balance_due),0)::float AS owed
        FROM duka_sales WHERE shop_id = :shopId AND status = 'completed' AND balance_due > 0`, { shopId: shop.id });
      const gross = sales.revenue - sales.cogs, net = gross - expenses.total;
      const data = { period: 'last_30_days', sales, inventory, expenses: expenses.total, debts, grossProfit: gross, netProfitAfterRecordedExpenses: net };
      return { ok: true, kind: 'known', data, caveat: 'Net profit here subtracts recorded operating expenses from gross profit; unrecorded costs and stock losses are not included.',
        say: { en: `Last 30 days: ${sales.transactions} sales, revenue ${kes(sales.revenue)}, gross profit ${kes(gross)}, recorded expenses ${kes(expenses.total)}, and net profit after those expenses ${kes(net)}. You have ${inventory.products} active products, stock at buying cost ${kes(inventory.stock_cost)}, ${inventory.low_stock} low-stock products, and customer balances of ${kes(debts.owed)}.`,
          sw: `Siku 30 zilizopita: mauzo ${sales.transactions}, mapato ${kes(sales.revenue)}, faida ghafi ${kes(gross)}, matumizi yaliyorekodiwa ${kes(expenses.total)}, na faida baada ya matumizi hayo ${kes(net)}. Una bidhaa ${inventory.products}, stoku kwa gharama ya kununua ${kes(inventory.stock_cost)}, bidhaa ${inventory.low_stock} zenye stoku ndogo, na madeni ya wateja ${kes(debts.owed)}.` } };
    },

    async 'duka.next_actions'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const low = await q(`SELECT name, stock_qty::float AS stock, unit FROM duka_products
        WHERE shop_id = :shopId AND is_active AND (stock_qty <= 0 OR (min_stock > 0 AND stock_qty <= min_stock))
        ORDER BY stock_qty ASC LIMIT 5`, { shopId: shop.id });
      const [debts] = await q(`SELECT COUNT(DISTINCT customer_id)::int AS customers,
        COALESCE(SUM(balance_due),0)::float AS owed FROM duka_sales
        WHERE shop_id = :shopId AND status = 'completed' AND balance_due > 0`, { shopId: shop.id });
      const risk = await q(`SELECT DISTINCT p.name FROM duka_stock_batches b
        JOIN duka_products p ON p.id = b.product_id AND p.shop_id = b.shop_id
        WHERE b.shop_id = :shopId AND p.is_active AND p.stock_qty > 0 AND b.expected_spoil_at IS NOT NULL
          AND b.expected_spoil_at > NOW() AND b.expected_spoil_at <= NOW() + INTERVAL '3 days'
        ORDER BY p.name LIMIT 5`, { shopId: shop.id });
      const actions = [];
      if (low.length) actions.push({ kind: 'restock', items: low });
      if (Number(debts.owed) > 0) actions.push({ kind: 'collect_customer_balances', amount: debts.owed, customers: debts.customers });
      if (risk.length) actions.push({ kind: 'check_perishable_batches', products: risk.map(x => x.name) });
      const say = [];
      if (low.length) say.push('Check low stock: ' + low.map(x => x.name + ' (' + x.stock + ' ' + x.unit + ')').join(', '));
      if (Number(debts.owed) > 0) say.push('Review customer balances of ' + kes(debts.owed));
      if (risk.length) say.push('Check batches expected to reach their recorded spoil date within three days: ' + risk.map(x => x.name).join(', '));
      return { ok: true, kind: 'known', data: { actions, basis: 'recorded shop data' },
        caveat: 'These are prompts based on recorded stock, balances and batch dates, not guaranteed causes or automatic actions.',
        say: { en: say.length ? 'Based on your records: ' + say.join('; ') + '.' : 'I found no urgent low-stock, outstanding-customer-balance or near-spoil-date flags in your current records.',
          sw: say.length ? 'Kulingana na rekodi zako: ' + say.join('; ') + '.' : 'Sijaona tahadhari ya haraka kuhusu stoku ndogo, madeni ya wateja au tarehe ya kuharibika inayokaribia.' } };
    },

    async 'duka.products_count'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const [r] = await q(`SELECT COUNT(*) FILTER (WHERE is_active)::int AS products,
          COALESCE(SUM(stock_qty * buying_price) FILTER (WHERE is_active),0)::float AS stock_cost_value,
          COALESCE(SUM(stock_qty * selling_price) FILTER (WHERE is_active),0)::float AS stock_retail_value
        FROM duka_products WHERE shop_id = :shopId`, { shopId: shop.id });
      return { ok: true, kind: 'known', data: r,
        say: { en: `You have ${r.products} active products. Stock is worth ${kes(r.stock_cost_value)} at buying cost, or ${kes(r.stock_retail_value)} at current selling prices.`,
          sw: `Una bidhaa ${r.products} zinazotumika. Stoku ina thamani ya ${kes(r.stock_cost_value)} kwa bei ya kununua, au ${kes(r.stock_retail_value)} kwa bei ya kuuza.` } };
    },

    async 'duka.customers_count'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const [r] = await q(`SELECT COUNT(*)::int AS customers FROM duka_customers
        WHERE shop_id = :shopId AND is_active`, { shopId: shop.id });
      return { ok: true, kind: 'known', data: r,
        say: { en: `You have ${r.customers} active customers saved in Duka.`,
          sw: `Una wateja ${r.customers} waliohifadhiwa kwenye Duka.` } };
    },

    async 'duka.products_missing_price'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const rows = await q(`SELECT name, unit, buying_price::float AS buying, stock_qty::float AS stock
        FROM duka_products WHERE shop_id = :shopId AND is_active AND selling_price <= 0
        ORDER BY name LIMIT 20`, { shopId: shop.id });
      return { ok: true, kind: 'known', data: { items: rows, count: rows.length },
        say: rows.length ? { en: ` ${rows.length} active product(s) have no selling price: ${rows.slice(0,8).map(x=>x.name).join(', ')}. Add prices before selling them.`,
          sw: `Bidhaa ${rows.length} hazina bei ya kuuza: ${rows.slice(0,8).map(x=>x.name).join(', ')}. Weka bei kabla ya kuziuza.` }
          : { en: 'All active products have a selling price recorded.', sw: 'Bidhaa zote zinazotumika zina bei ya kuuza.' } };
    },

    async 'duka.low_stock'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const rows = await q(`SELECT name, stock_qty::float AS stock, min_stock::float AS minimum, unit
        FROM duka_products WHERE shop_id = :shopId AND is_active AND (stock_qty <= 0 OR (min_stock > 0 AND stock_qty <= min_stock))
        ORDER BY stock_qty ASC, name ASC LIMIT 12`, { shopId: shop.id });
      return { ok: true, kind: 'known', data: { items: rows, count: rows.length },
        say: rows.length ? { en: ` ${rows.length} product(s) are low or out of stock: ${rows.slice(0,6).map(x => `${x.name} (${x.stock} ${x.unit})`).join(', ')}.`,
          sw: `Bidhaa ${rows.length} zina stoku kidogo au zimeisha: ${rows.slice(0,6).map(x => `${x.name} (${x.stock} ${x.unit})`).join(', ')}.` }
          : { en: 'No products are currently below their stock minimum.', sw: 'Hakuna bidhaa iliyo chini ya kiwango cha chini cha stoku.' } };
    },

    async 'duka.stock_lookup'({ userId, shopId, product }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const rows = await q(`SELECT name, unit, stock_qty::float AS stock, min_stock::float AS minimum,
          buying_price::float AS buying, selling_price::float AS selling
        FROM duka_products WHERE shop_id = :shopId AND is_active AND lower(name) LIKE lower(:like)
        ORDER BY CASE WHEN lower(name) = lower(:product) THEN 0 ELSE 1 END, name LIMIT 6`,
        { shopId: shop.id, product, like: '%' + String(product || '').slice(0,80) + '%' });
      if (!rows.length) return { ok: true, kind: 'known', data: { items: [] }, say: { en: `I could not find a product matching ${product}.`, sw: `Sijapata bidhaa inayofanana na ${product}.` } };
      if (rows.length > 1 && !rows.some(x => x.name.toLowerCase() === String(product).toLowerCase())) return { ok: true, kind: 'known', data: { items: rows }, say: { en: `I found several matches: ${rows.slice(0,5).map(x => x.name).join(', ')}. Please say the exact product name.`, sw: `Nimepata bidhaa kadhaa: ${rows.slice(0,5).map(x => x.name).join(', ')}. Tafadhali taja jina kamili.` } };
      const p = rows[0];
      return { ok: true, kind: 'known', data: p, say: { en: `${p.name}: ${p.stock} ${p.unit} in stock. Buying price ${kes(p.buying)}, selling price ${kes(p.selling)}.`,
        sw: `${p.name}: zimebaki ${p.stock} ${p.unit}. Bei ya kununua ${kes(p.buying)}, bei ya kuuza ${kes(p.selling)}.` } };
    },

    async 'duka.price_lookup'({ userId, shopId, product }) {
      const r = await tools['duka.stock_lookup']({ userId, shopId, product });
      if (!r.ok || !r.data || !r.data.name) return r;
      const p = r.data;
      return { ok: true, kind: 'known', data: p, say: { en: `${p.name}: selling price ${kes(p.selling)} per ${p.unit}; buying price ${kes(p.buying)}.`,
        sw: `${p.name}: bei ya kuuza ni ${kes(p.selling)} kwa ${p.unit}; bei ya kununua ni ${kes(p.buying)}.` } };
    },

    async 'duka.stock_value'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const [r] = await q(`SELECT COUNT(*) FILTER (WHERE is_active)::int AS products,
          COALESCE(SUM(stock_qty * buying_price) FILTER (WHERE is_active),0)::float AS cost_value,
          COALESCE(SUM(stock_qty * selling_price) FILTER (WHERE is_active),0)::float AS retail_value
        FROM duka_products WHERE shop_id = :shopId`, { shopId: shop.id });
      return { ok: true, kind: 'known', data: r, say: { en: `Your stock has a cost value of ${kes(r.cost_value)} and a potential selling value of ${kes(r.retail_value)} across ${r.products} active products. The selling value is not profit.`,
        sw: `Stoku yako ilinunuliwa kwa thamani ya ${kes(r.cost_value)} na inaweza kuuzwa kwa ${kes(r.retail_value)} katika bidhaa ${r.products}. Thamani ya kuuza si faida.` } };
    },

    async 'duka.expenses_summary'({ userId, shopId, period = 'month' }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const { from, to } = await range(period);
      const rows = await q(`SELECT category, SUM(amount)::float AS amount, COUNT(*)::int AS entries
        FROM duka_expenses WHERE shop_id = :shopId AND status = 'active' AND expense_date BETWEEN ${from} AND ${to}
        GROUP BY category ORDER BY amount DESC LIMIT 8`, { shopId: shop.id });
      const total = rows.reduce((n, x) => n + x.amount, 0);
      return { ok: true, kind: 'known', data: { period, total, categories: rows },
        say: { en: `Recorded expenses ${period}: ${kes(total)} across ${rows.reduce((n,x)=>n+x.entries,0)} entries. ${rows.slice(0,3).map(x=>x.category+' '+kes(x.amount)).join(', ')}.`,
          sw: `Matumizi yaliyorekodiwa ${period}: ${kes(total)} katika rekodi ${rows.reduce((n,x)=>n+x.entries,0)}. ${rows.slice(0,3).map(x=>x.category+' '+kes(x.amount)).join(', ')}.` } };
    },

    async 'duka.stock_movements'({ userId, shopId, period = 'week' }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const { from, to } = await range(period);
      const rows = await q(`SELECT type, COUNT(*)::int AS entries, COALESCE(SUM(qty_change),0)::float AS quantity_change
        FROM duka_stock_movements WHERE shop_id = :shopId
          AND (created_at AT TIME ZONE ${TZ})::date BETWEEN ${from} AND ${to}
        GROUP BY type ORDER BY entries DESC`, { shopId: shop.id });
      return { ok: true, kind: 'known', data: { period, movements: rows },
        say: rows.length ? { en: `Stock movements ${period}: ${rows.map(x=>x.type+' '+x.entries+' entries, net '+x.quantity_change).join('; ')}.`,
          sw: `Mabadiliko ya stoku ${period}: ${rows.map(x=>x.type+' rekodi '+x.entries+', jumla '+x.quantity_change).join('; ')}.` }
          : { en: `No stock movements were recorded ${period}.`, sw: `Hakuna mabadiliko ya stoku yaliyorekodiwa ${period}.` } };
    },

    async 'duka.waste_summary'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const rows = await q(`SELECT reason, COUNT(*)::int AS entries, COALESCE(SUM(qty),0)::float AS quantity,
          COALESCE(SUM(loss_value),0)::float AS loss_value
        FROM duka_stock_losses WHERE shop_id = :shopId
          AND detected_on >= (NOW() AT TIME ZONE ${TZ})::date - 30
        GROUP BY reason ORDER BY loss_value DESC`, { shopId: shop.id });
      const total = rows.reduce((n,x)=>n+x.loss_value,0), count = rows.reduce((n,x)=>n+x.entries,0);
      return { ok: true, kind: 'known', data: { entries: count, lossValue: total, reasons: rows },
        say: { en: count ? `Recorded stock losses in the last 30 days: ${kes(total)} across ${count} entries. These are recorded losses, not estimates.` : 'No stock losses have been recorded in the last 30 days.',
          sw: count ? `Hasara za stoku zilizorekodiwa siku 30 zilizopita: ${kes(total)} katika rekodi ${count}. Hizi ni hasara zilizorekodiwa, si makadirio.` : 'Hakuna hasara ya stoku iliyorekodiwa siku 30 zilizopita.' } };
    },

    async 'duka.suppliers_summary'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const rows = await q(`SELECT s.name, COALESCE(SUM(e.amount) FILTER (WHERE e.type='bill'),0)::float -
          COALESCE(SUM(e.amount) FILTER (WHERE e.type='payment'),0)::float AS owed
        FROM duka_suppliers s LEFT JOIN duka_supplier_entries e ON e.supplier_id = s.id AND e.shop_id = s.shop_id
        WHERE s.shop_id = :shopId AND s.is_active GROUP BY s.id, s.name ORDER BY owed DESC LIMIT 10`, { shopId: shop.id });
      const owed = rows.reduce((n,x)=>n+Math.max(0,x.owed),0);
      return { ok: true, kind: 'known', data: { suppliers: rows, totalOwed: owed },
        say: { en: rows.length ? `You have ${rows.length} suppliers. Outstanding supplier bills total ${kes(owed)}. ${rows.slice(0,3).map(x=>x.name+' '+kes(x.owed)).join(', ')}.` : 'You have no suppliers saved yet.',
          sw: rows.length ? `Una wasambazaji ${rows.length}. Madeni ya wasambazaji ni ${kes(owed)}. ${rows.slice(0,3).map(x=>x.name+' '+kes(x.owed)).join(', ')}.` : 'Bado huna wasambazaji waliohifadhiwa.' } };
    },

    async 'duka.busiest_hours'({ userId, shopId }) {
      const shop = await shopFor(userId, shopId); if (!shop) return noShop;
      const rows = await q(`SELECT EXTRACT(HOUR FROM (sold_at AT TIME ZONE ${TZ}))::int AS hour,
          COUNT(*)::int AS sales, COALESCE(SUM(total),0)::float AS revenue
        FROM duka_sales WHERE shop_id = :shopId AND status = 'completed'
          AND sold_at >= NOW() - INTERVAL '30 days'
        GROUP BY 1 ORDER BY sales DESC, revenue DESC LIMIT 3`, { shopId: shop.id });
      return { ok: true, kind: 'known', data: { hours: rows },
        say: rows.length ? { en: `Your busiest recent selling hours by number of sales are ${rows.map(x=>String(x.hour).padStart(2,'0')+':00 ('+x.sales+' sales)').join(', ')}.`,
          sw: `Saa zenye mauzo mengi zaidi hivi karibuni ni ${rows.map(x=>String(x.hour).padStart(2,'0')+':00 (mauzo '+x.sales+')').join(', ')}.` }
          : { en: 'There are no completed sales to analyse yet.', sw: 'Bado hakuna mauzo yaliyokamilika ya kuchambua.' } };
    },

    async 'finance.find_transaction'({ userId, amount }) {
      const rows = await q(`SELECT id, type, amount::float AS amount, description, "createdAt" AS at FROM wallet_transactions WHERE user_id = :userId AND (:amount::numeric IS NULL OR amount = :amount::numeric) ORDER BY "createdAt" DESC LIMIT 5`, { userId: Number(userId), amount: amount || null });
      return { ok: true, kind: 'known', data: { items: rows }, say: rows.length ? { en: `Most recent: ${rows.map((r) => `${r.type === 'debit' ? 'sent' : 'received'} ${kes(r.amount)}${r.description ? ' (' + r.description + ')' : ''}`).slice(0, 3).join('; ')}.`, sw: `Za hivi karibuni: ${rows.map((r) => `${r.type === 'debit' ? 'ulituma' : 'ulipokea'} ${kes(r.amount)}`).slice(0, 3).join('; ')}.` } : { en: 'I found no matching transaction.', sw: 'Sijapata muamala unaolingana.' } };
    }
  };
  return { tools, run: (name, args) => (tools[name] ? tools[name](args) : Promise.resolve({ ok: false, error: 'unknown_tool' })), names: Object.keys(tools) };
}

module.exports = { createTools, kes };
