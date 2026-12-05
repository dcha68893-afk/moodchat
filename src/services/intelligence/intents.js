'use strict';
/**
 * NECPRA Intelligence: intent recognition + entity (slot) extraction. Offline, deterministic, no model download.
 *
 *  - Vocabulary lives in LEX (English / Kiswahili / Sheng). To teach a new word or language: add it to a group. No code changes.
 *  - Each RULE needs ALL its groups present and NONE of its "not" groups. The best rule wins. If two *different* intents score
 *    within AMBIGUITY_MARGIN the engine asks the user instead of guessing. A missing required slot also produces a question.
 *  - Intents that map to an existing on-screen action reuse the registry in ../voiceActions.js (validation + canonical phrase),
 *    so every confirmation rule of the frontend keeps working. Intents with a `tool` run a read-only, user-scoped server tool.
 *  - Nothing here executes anything. Output = { intent, confidence, slots, ... } for engine.js to route.
 */
const nlp = require('./nlp');

const LEX = {
  BAL: ['balance', 'salio', 'pochi yangu', 'wallet balance', 'how much money', 'how much do i have', 'how much have i got', 'pesa ngapi', 'nina pesa ngapi', 'pesa zangu ngapi', 'money do i have', 'pesa zilizobaki', 'nina hela ngapi', 'kiasi kilichobaki', 'money in my wallet', 'pesa nilizonazo', 'hela zangu'],
  TXN: ['transaction', 'transactions', 'miamala', 'muamala', 'statement', 'payment history', 'recent payments', 'malipo ya hivi karibuni', 'historia ya malipo', 'malipo yangu', 'my payments'],
  RECV: ['received', 'receive', 'got paid', 'nimepokea', 'nilipokea', 'nimepewa', 'wamenitumia', 'incoming', 'imeingia'],
  SPENT: ['spent', 'spend', 'spending', 'nimetumia', 'nilitumia', 'matumizi', 'nimelipa', 'nimetoa'],
  HOWMUCH: ['how much', 'kiasi gani', 'kiasi', 'ngapi', 'jumla', 'total'],
  SENDV: ['send', 'pay', 'transfer', 'tuma', 'lipa', 'mtumie', 'nitumie', 'mpe', 'give'],
  CHAMA: ['chama', 'chamas', 'michango', 'mchango', 'contribution', 'contributions', 'merry go round', 'table banking', 'money circle', 'circle'],
  NOTPAID: ['not contributed', 'has not contributed', 'have not contributed', 'hasnt contributed', 'havent contributed', 'not paid', 'unpaid', 'outstanding', 'owe', 'owes', 'owing', 'hawajalipa', 'hajalipa', 'hawajachanga', 'hajachanga', 'bado hawajalipa', 'defaulters', 'wanadaiwa', 'deni', 'madeni', 'hawajaleta', 'overdue', 'behind on'],
  DUEW: ['due', 'zinatakiwa', 'zinadaiwa', 'expected', 'required', 'this month'],
  PRODUCTW: ['product', 'products', 'bidhaa', 'item', 'items', 'vitu', 'goods', 'inventory', 'mzigo', 'mali'],
  COUNTQ: ['how many', 'number of', 'count', 'idadi', 'ngapi', 'wangapi', 'zangapi', 'mangapi'],
  LOW: ['running low', 'running out', 'run out', 'low on', 'low stock', 'out of stock', 'finished', 'sold out', 'finishing', 'almost finished', 'zinaisha', 'zinakwisha', 'zimeisha', 'zinakaribia kuisha', 'zinazoisha', 'zinazokaribia kuisha', 'zilizoisha', 'zinakaribia kwisha', 'zinazokwisha', 'inaisha', 'chache', 'few left', 'shortage', 'stock ndogo'],
  STOCKW: ['stock', 'stoku', 'left', 'remaining', 'zimebaki', 'imebaki', 'zilizobaki', 'iliyobaki', 'zimesalia', 'imesalia', 'zilizopo', 'iliyopo', 'in stock'],
  CUST: ['customers', 'customer', 'wateja', 'mteja', 'clients', 'client', 'buyers', 'wanunuzi'],
  SALESW: ['tumeuza ngapi', 'sales', 'sold', 'sell', 'selling', 'takings', 'mauzo', 'revenue', 'mapato', 'turnover', 'business', 'biashara', 'income'],
  PROFIT: ['profit', 'profits', 'faida', 'gain', 'gains', 'net profit', 'earned', 'nimepata', 'tumepata', 'we made', 'did we make', 'make this month', 'made this month'],
  WHYQ: ['why', 'kwa nini', 'nini kimesababisha', 'sababu', 'explain', 'eleza', 'how come', 'what caused', 'reason'],
  UPDOWN: ['drop', 'dropped', 'down', 'decrease', 'decreased', 'fell', 'lower', 'less', 'imeshuka', 'imepungua', 'increase', 'increased', 'up', 'rose', 'higher', 'more', 'imeongezeka', 'imepanda', 'change', 'changed'],
  BUYQ: ['should i buy', 'should i purchase', 'should i restock', 'what to buy', 'what to purchase', 'what to restock', 'purchase', 'restock', 'reorder', 'order more', 'agiza', 'niagize', 'nunue nini', 'ninunue', 'nikununue', 'nunua nini', 'nahitaji kuagiza', 'need to buy', 'need to order', 'to buy', 'to order'],
  SLOW: ['slow moving', 'slow mover', 'slow movers', 'not selling', 'dont sell', 'hazinunuliwi', 'hazitoki', 'zinakaa', 'zinazokaa', 'zinazokaa sana', 'dead stock', 'zimekaa', 'hazitoki sana', 'slowest', 'worst selling', 'least selling'],
  BEST: ['best selling', 'top selling', 'bestsellers', 'best seller', 'best sellers', 'sells best', 'sell best', 'most sold', 'zinazouzwa sana', 'zinazouzwa vizuri', 'zinazouzwa zaidi', 'zinazotoka', 'popular', 'most profitable', 'best products'],
  DEBT: ['owes me', 'owe me', 'who owes', 'madeni', 'deni', 'wanadaiwa', 'wanaonidai', 'credit customers', 'on credit', 'unpaid customers', 'wateja wanaodaiwa', 'receivables', 'hawajanilipa', 'wamenidai', 'hawajalipa', 'wanaodaiwa', 'wanaonidai', 'not paid me', 'havent paid me', 'wakopaji', 'wamekopa'],
  EXPV: ['expense', 'expenses', 'gharama', 'matumizi ya duka', 'spent on', 'nimelipia', 'nililipia', 'rekodi gharama', 'record expense', 'add expense', 'i paid for', 'paid for'],
  PRICE: ['price', 'cost of', 'bei', 'ni bei gani', 'how much is', 'what does it cost', 'selling price', 'bei ya kuuza', 'bei ya'],
  SUMMARY: ['business summary', 'summary of my business', 'business performance', 'business overview', 'muhtasari wa biashara', 'hali ya biashara', 'biashara yangu inaendeleaje'],
  NEXT: ['what should i do next', 'what needs my attention', 'needs my attention today', 'next step', 'nifanye nini', 'nini nifanye', 'mambo ya kufanya leo', 'attention today', 'todays priorities'],
  NOPRICE: ['no selling price', 'without a selling price', 'missing selling price', 'products with no price', 'hazina bei ya kuuza', 'hazina bei'],
  VALUE: ['business worth in stock', 'worth in terms of stock', 'value of my stock', 'stock value', 'inventory value', 'worth of stock', 'thamani ya stock', 'thamani ya stoku', 'thamani ya bidhaa'],
  MOVEMENT: ['stock movement', 'stock movements', 'movement history', 'stock history', 'received stock', 'stock received', 'stock sold', 'stock lost', 'movement', 'historia ya stock', 'mabadiliko ya stock', 'stoku imeingia', 'stoku imetoka'],
  WASTE: ['spoilage', 'spoiled', 'spoilt', 'expired', 'expiry', 'waste report', 'waste losses', 'damaged stock', 'stock losses', 'hasara ya bidhaa', 'bidhaa zilizoharibika', 'zilizoharibika', 'upotevu', 'kuharibika'],
  SUPPLIER: ['supplier', 'suppliers', 'vendor', 'vendors', 'msambazaji', 'wasambazaji', 'supplier debt', 'supplier balance'],
  BUSY: ['busiest hours', 'busiest selling hours', 'busy hours', 'peak hours', 'best selling hours', 'muda wa mauzo', 'saa za mauzo', 'masaa ya biashara'],
  ADDV: ['add', 'create', 'register', 'ongeza', 'sajili', 'weka'],
  SALEV: ['i sold', 'we sold', 'nimeuza', 'niliuza', 'tumeuza', 'nimeuzia', 'tumeuzia', 'customer bought', 'amenunua', 'wamenunua'],
  UNNEC: ['unnecessary', 'wasteful', 'waste', 'cut', 'reduce', 'save on', 'cost cutting', 'zisizo za lazima', 'punguza', 'kupunguza', 'too much on', 'overspending', 'where am i spending', 'wapi natumia'],
  FORECAST: ['forecast', 'predict', 'prediction', 'expect', 'next week', 'next month', 'tomorrow', 'will sell', 'future', 'estimate', 'projection', 'wiki ijayo', 'mwezi ujao', 'kesho', 'itauza', 'nitauza'],
  ANOMALY: ['unusual', 'strange', 'odd', 'suspicious', 'abnormal', 'weird', 'not normal', 'anomaly', 'ajabu', 'si kawaida', 'kitu cha ajabu'],
  FIND: ['find', 'search', 'look for', 'looking for', 'tafuta', 'nitafutie', 'show me', 'where is', 'angalia', 'previous', 'earlier', 'last', 'past', 'old', 'ya zamani', 'iliyopita', 'ya mwisho'],
  TXNW: ['transaction', 'payment', 'transfer', 'malipo', 'muamala', 'mamlaka', 'miamala', 'receipt', 'risiti', 'mpesa'],
  REMIND: ['remind me', 'reminder', 'remind', 'nikumbushe', 'kumbusha', 'nikumbushie', 'niwekee kumbukumbu', 'set a reminder', 'weka kikumbusho', 'kikumbusho'],
  MSGW: ['message', 'messages', 'ujumbe', 'texts', 'sms', 'meseji', 'inbox'],
  UNREAD: ['unread', 'new', 'mpya', 'pending', 'waiting', 'hazijasomwa', 'latest', 'za mwisho'],
  MSGSEND: ['send a message', 'send message', 'message', 'tumia ujumbe', 'mtumie ujumbe', 'mwandikie', 'andika ujumbe', 'dm', 'chat with', 'write to'],
  MARKETW: ['marketplace', 'market place', 'sokoni', 'soko la mtandaoni', 'online market', 'necpra market', 'necpra marketplace'],
  TRENDW: ['trending', 'popular', 'most popular', 'hot items', 'hot right now', 'selling fast', 'maarufu', 'zinazouzwa sana', 'zinazopendwa'],
  RECOMW: ['recommend', 'recommendation', 'recommendations', 'suggest', 'suggestions', 'should i buy', 'what to buy', 'nipendekezee', 'pendekeza', 'nini ninunue'],
  MYSHOP: ['my listings', 'my products', 'my shop', 'my store', 'my seller', 'as a seller', 'seller insights', 'seller performance', 'bidhaa zangu', 'duka langu', 'mauzo yangu'],
  FRIENDW: ['friend', 'friends', 'rafiki', 'marafiki', 'mshikaji', 'washikaji', 'buddy', 'mate', 'jamaa'],
  GROUPW: ['group', 'groups', 'kikundi', 'vikundi'],
  GAMECOINS: ['coins', 'coin', 'sarafu'],
  BACKW: ['go back', 'back', 'rudi nyuma', 'rudi', 'nyuma'],
  OPENV: ['open', 'show', 'go to', 'take me to', 'fungua', 'nionyeshe', 'onyesha', 'nipeleke', 'nenda', 'ingia'],
  PAGE_MESSAGES: ['messenger', 'messages', 'chats', 'ujumbe', 'mazungumzo'],
  PAGE_MONEY: ['wallet', 'money', 'pochi', 'pesa', 'chama'],
  PAGE_FRIENDS: ['friends', 'marafiki'],
  PAGE_TOOLS: ['duka', 'shop', 'duka smart', 'tools', 'duka langu'],
  PAGE_GROUP: ['groups', 'vikundi'],
  PAGE_STATUS: ['status', 'hali'],
  PAGE_SETTINGS: ['settings', 'mipangilio'],
  PAGE_GAMES: ['games', 'michezo'],
  MEMBERW: ['member', 'members', 'wanachama', 'mwanachama'],
  SUGGESTW: ['suggestion', 'suggestions', 'suggested', 'mapendekezo', 'people you may know'],
  PEOPLEF: ['woman', 'women', 'man', 'men', 'male', 'female', 'ladies', 'girl', 'girls', 'boy', 'boys', 'child', 'children', 'kids', 'wanawake', 'wanaume', 'watoto', 'madem', 'machali'],
  STOP: ['please', 'pls', 'kindly', 'tafadhali', 'naomba', 'nataka', 'hey', 'ok', 'okay', 'the', 'a', 'an', 'my', 'me', 'i', 'we', 'our', 'is', 'are', 'was', 'were', 'do', 'does', 'did', 'have', 'has', 'got', 'to', 'for', 'from', 'of', 'in', 'on', 'at', 'and', 'it', 'this', 'that', 'there', 'with', 'be', 'by', 'about', 'some', 'yangu', 'zangu', 'wangu', 'langu', 'ya', 'wa', 'za', 'la', 'kwa', 'na', 'kutoka', 'huyu', 'huu', 'hii', 'hizi', 'ni', 'je', 'can', 'you', 'could', 'would', 'will', 'what', 'which', 'who', 'whom', 'nani', 'gani', 'nini', 'kuna', 'tu', 'basi', 'sasa']
};

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const RE = {};
for (const [k, words] of Object.entries(LEX)) {
  const w = words.map((x) => x.toLowerCase()).sort((a, b) => b.length - a.length).map(esc);
  RE[k] = { test: new RegExp(' (?:' + w.join('|') + ')(?= )'), strip: new RegExp(' (?:' + w.join('|') + ')(?= )', 'g') };
}
RE.AMT = { test: /\s\d+(?:\.\d+)?\s/, strip: /\s\d+(?:\.\d+)?\s/g };
const has = (g, t) => RE[g].test.test(t);

// Rules. `ui` = id in voiceActions registry; `tool` = read-only server tool (see tools.js). `weight` is the base confidence.
const R = (intent, weight, all, not, extra) => Object.assign({ intent, weight, all, not: not || [] }, extra || {});
const RULES = [
  // ── money ──
  R('money.balance', 0.9, ['BAL'], ['SENDV'], { ui: 'money.balance' }),
  R('money.balance', 0.7, ['HOWMUCH', 'PAGE_MONEY'], ['SPENT', 'RECV', 'CHAMA', 'SENDV', 'SALESW', 'PROFIT'], { ui: 'money.balance' }),
  R('money.transactions', 0.85, ['TXN'], ['FIND', 'CHAMA'], { ui: 'money.transactions' }),
  R('money.received', 0.85, ['RECV', 'HOWMUCH'], ['SALESW'], { ui: 'money.received' }),
  R('money.spent', 0.85, ['SPENT', 'HOWMUCH'], ['EXPV', 'SENDV'], { ui: 'money.spent', slotsFrom: ['period'], periodEnum: ['today', 'month'] }),
  R('money.chama_outstanding', 0.9, ['CHAMA', 'NOTPAID'], [], { ui: 'money.chama_outstanding' }),
  R('money.chama_outstanding', 0.8, ['NOTPAID', 'CHAMA'], [], { ui: 'money.chama_outstanding' }),
  R('money.chama_month', 0.8, ['CHAMA', 'DUEW'], ['NOTPAID'], { ui: 'money.chama_month' }),
  R('money.prepare_transfer', 0.85, ['SENDV'], ['MSGW', 'MSGSEND', 'EXPV', 'SALEV', 'REMIND', 'SUMMARY'], { ui: 'money.prepare_transfer', requires: ['amount', 'to'], sensitive: true }),
  // ── DUKA: reads ──
  R('duka.products_count', 0.9, ['COUNTQ', 'PRODUCTW'], ['LOW', 'SLOW', 'STOCKW'], { ui: 'duka.products_count', tool: 'duka.products_count' }),
  R('duka.business_summary', 0.9, ['SUMMARY'], ['MARKETW'], { tool: 'duka.business_summary' }),
  R('duka.next_actions', 0.9, ['NEXT'], [], { tool: 'duka.next_actions' }),
  R('duka.products_count', 0.8, ['COUNTQ', 'PRODUCTW', 'STOCKW'], ['LOW', 'SLOW', 'BUYQ'], { ui: 'duka.products_count' }),
  R('duka.low_stock', 0.9, ['LOW'], ['BUYQ'], { ui: 'duka.low_stock', tool: 'duka.low_stock' }),
  R('duka.restock', 0.9, ['BUYQ'], [], { tool: 'duka.restock' }),
  R('duka.restock', 0.85, ['PRODUCTW', 'BUYQ'], [], { tool: 'duka.restock' }),
  R('duka.slow_movers', 0.9, ['SLOW'], [], { tool: 'duka.slow_movers' }),
  R('duka.best_sellers', 0.85, ['BEST'], ['MARKETW'], { tool: 'duka.best_sellers' }),
  R('duka.customers_count', 0.9, ['COUNTQ', 'CUST'], ['DEBT'], { ui: 'duka.customers_count', tool: 'duka.customers_count' }),
  R('duka.debts', 0.9, ['DEBT'], ['CHAMA'], { ui: 'duka.debts', tool: 'duka.unpaid_customers', slotsFrom: ['who'] }),
  R('duka.debts', 0.82, ['CUST', 'NOTPAID'], ['CHAMA'], { ui: 'duka.debts', tool: 'duka.unpaid_customers' }),
  R('duka.stock', 0.8, ['STOCKW'], ['LOW', 'COUNTQ', 'BUYQ'], { ui: 'duka.stock', tool: 'duka.stock_lookup', requires: ['product'] }),
  R('duka.price', 0.88, ['PRICE'], ['BUYQ', 'SALEV', 'NOPRICE'], { tool: 'duka.price_lookup', requires: ['product'] }),
  R('duka.stock_value', 0.9, ['VALUE'], [], { tool: 'duka.stock_value' }),
  R('duka.products_missing_price', 0.9, ['NOPRICE'], [], { tool: 'duka.products_missing_price' }),
  R('duka.expenses_summary', 0.88, ['EXPV', 'HOWMUCH'], [], { tool: 'duka.expenses_summary', slotsFrom: ['period'], periodEnum: ['today', 'week', 'month'] }),
  R('duka.stock_movements', 0.88, ['MOVEMENT'], [], { tool: 'duka.stock_movements', slotsFrom: ['period'], periodEnum: ['today', 'week', 'month'] }),
  R('duka.waste_summary', 0.88, ['WASTE'], [], { tool: 'duka.waste_summary' }),
  R('duka.suppliers_summary', 0.88, ['SUPPLIER'], [], { tool: 'duka.suppliers_summary' }),
  R('duka.busiest_hours', 0.88, ['BUSY'], [], { tool: 'duka.busiest_hours' }),
  R('duka.profit', 0.9, ['PROFIT'], ['WHYQ', 'ANOMALY'], { tool: 'duka.profit' }),
  R('duka.why', 0.9, ['WHYQ', 'SALESW'], [], { tool: 'duka.why' }),
  R('duka.why', 0.9, ['WHYQ', 'PROFIT'], [], { tool: 'duka.why' }),
  R('duka.why', 0.85, ['SALESW', 'UPDOWN', 'WHYQ'], [], { tool: 'duka.why' }),
  R('duka.report', 0.87, ['SALESW', 'HOWMUCH', 'SALEV'], ['PROFIT', 'WHYQ', 'FORECAST'], { ui: 'duka.report', tool: 'duka.sales_summary', slotsFrom: ['period'], periodEnum: ['today', 'yesterday', 'week', 'last_week', 'month', 'last_month'] }),
  R('duka.report', 0.85, ['SALESW'], ['PROFIT', 'WHYQ', 'FORECAST', 'SALEV', 'BEST', 'SLOW', 'ANOMALY', 'BUSY', 'SUMMARY'], { ui: 'duka.report', tool: 'duka.sales_summary', slotsFrom: ['period'], periodEnum: ['today', 'yesterday', 'week', 'last_week', 'month', 'last_month'] }),
  R('duka.forecast', 0.88, ['FORECAST'], ['MSGW', 'REMIND'], { tool: 'duka.forecast' }),
  R('duka.unnecessary_expenses', 0.9, ['UNNEC'], ['WASTE'], { tool: 'duka.expense_review' }),
  R('duka.anomalies', 0.88, ['ANOMALY'], [], { tool: 'duka.anomalies' }),
  // ── DUKA: writes (always confirmed by the existing screen) ──
  R('duka.sale', 0.9, ['SALEV'], ['HOWMUCH', 'COUNTQ'], { ui: 'duka.sale', requires: ['items_text'], sensitive: true }),
  R('duka.expense', 0.85, ['EXPV'], ['HOWMUCH', 'UNNEC'], { ui: 'duka.expense', requires: ['amount'], sensitive: true }),
  R('duka.expense', 0.84, ['SPENT', 'AMT'], ['HOWMUCH', 'SENDV', 'UNNEC', 'RECV'], { ui: 'duka.expense', requires: ['amount'], sensitive: true }),
  // ── marketplace (read-only, caller-scoped; every rule needs the marketplace word so DUKA questions are never captured) ──
  R('market.trending', 0.88, ['MARKETW', 'TRENDW'], ['RECOMW'], { tool: 'market.trending' }),
  R('market.recommend', 0.88, ['MARKETW', 'RECOMW'], [], { tool: 'market.recommend' }),
  R('market.seller', 0.88, ['MARKETW', 'MYSHOP'], ['RECOMW', 'TRENDW'], { tool: 'market.seller' }),
  // ── transactions search ──
  R('finance.find_transaction', 0.85, ['FIND', 'TXNW'], ['SENDV', 'REMIND'], { tool: 'finance.find_transaction' }),
  // ── reminders (prepared only) ──
  R('reminder.create', 0.95, ['REMIND'], [], { requires: ['when'], sensitive: true }),
  // ── messenger / social ──
  R('messages.unread_check', 0.85, ['MSGW', 'UNREAD'], ['MSGSEND'], { ui: 'messages.unread_check' }),
  R('messages.open_chat', 0.78, ['MSGSEND'], ['REMIND', 'UNREAD', 'SALESW'], { ui: 'messages.open_chat', requires: ['name'], note: 'opens the chat; it never sends a message for you' }),
  R('friends.count_friends', 0.85, ['COUNTQ', 'FRIENDW'], ['SUGGESTW', 'PEOPLEF', 'MEMBERW'], { ui: 'friends.count_friends' }),
  R('groups.count', 0.85, ['COUNTQ', 'GROUPW'], ['MEMBERW', 'SUGGESTW'], { ui: 'groups.count' }),
  R('games.coins', 0.85, ['COUNTQ', 'GAMECOINS'], [], { ui: 'games.coins' }),
  // ── navigation ──
  R('nav.back', 0.9, ['BACKW'], ['OPENV'], { ui: 'nav.back' })
];
const PAGE_GROUPS = [['PAGE_TOOLS', 'tools'], ['PAGE_MESSAGES', 'messages'], ['PAGE_FRIENDS', 'friends'], ['PAGE_GROUP', 'group'], ['PAGE_STATUS', 'status'], ['PAGE_SETTINGS', 'settings'], ['PAGE_GAMES', 'games'], ['PAGE_MONEY', 'money']];

const AMBIGUITY_MARGIN = 0.06;
const MIN_CONFIDENCE = Number(process.env.NECPRA_INTENT_MIN_CONFIDENCE || 0.6);

/** Leftover words once vocabulary + filler are removed: used for names / products. Keeps the speaker's original capitalisation. */
function leftoverWords(original, prepared, dropGroups) {
  let t = prepared;
  for (const g of dropGroups) t = t.replace(RE[g].strip, ' ');
  t = t.replace(RE.STOP.strip, ' ').replace(/\b\d+\b/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return [];
  const orig = {}; String(original || '').split(/\s+/).forEach((w) => { const k = nlp.normalize(w).trim(); if (k) orig[k] = w.replace(/[^\p{L}\p{N}'’.\-]/gu, ''); });
  return t.split(' ').map((w) => orig[w] || w);
}
const titleCase = (w) => w.charAt(0).toUpperCase() + w.slice(1);

function extractSlots(rule, original, prepared) {
  const slots = {}, notes = [];
  const period = nlp.extractPeriod(prepared);
  if (period) slots.period = period;
  const amount = nlp.extractAmount(prepared); if (amount != null) slots.amount = amount;
  const phone = nlp.extractPhone(prepared); if (phone) slots.phone = phone;
  if (rule.intent === 'reminder.create') {
    const w = nlp.parseWhen(original); if (w) { slots.when = w.date; slots.whenAt = w.dueAt; } else { const due = nlp.extractDueDate(prepared); if (due) slots.when = due; }
    const task = require('./reminders').taskText(original); if (task) slots.task = task;
  }
  const need = rule.requires || [];
  const allGroups = Object.keys(LEX);
  if (need.includes('to')) { slots.to = phone || (leftoverWords(original, prepared, allGroups.filter((g) => g !== 'STOP'))[0] || null); if (slots.to && slots.phone && slots.to === slots.phone) slots.to = phone; }
  if (need.includes('name')) {
    const w = leftoverWords(original, prepared, allGroups.filter((g) => g !== 'STOP')).slice(0, 3);
    if (w.length) slots.name = w.map(titleCase).join(' ');
  } else if (rule.slotsFrom && rule.slotsFrom.includes('who')) {
    // optional name: trust only capitalised words after the first word ("how much does Wanjiru owe me"); otherwise show everyone
    const caps = String(original || '').split(/\s+/).slice(1).filter((w) => /^\p{Lu}[\p{L}'’-]{1,}$/u.test(w.replace(/[?.,!]+$/, ''))).map((w) => w.replace(/[?.,!]+$/, ''));
    if (caps.length) slots.who = caps.slice(0, 3).join(' ');
  }
  if (need.includes('product')) {
    const w = leftoverWords(original, prepared, allGroups.filter((g) => g !== 'STOP')).slice(0, 6);
    if (w.length) {
      slots.product = w.join(' ')
        .replace(/^(?:(?:half|quarter|nusu)\s+)?(?:a\s+)?(?:kilos?|kilograms?|kgs?|kg|grams?|g|litres?|liters?|litre|liter|l|lita|bunch(?:es)?|fungu|mafungu|packets?|packs?|pakiti|pieces?|pcs|vipande|bottles?|chupa|sacks?|bags?|gunia|magunia|crates?|trays?)\s+(?:of\s+)?/i, '')
        .replace(/\s+(?:per|each)\s+(?:kilograms?|kgs?|kg|grams?|g|litres?|liters?|litre|liter|l|piece|packet|bunch)$/i, '')
        .trim();
    }
  }
  if (need.includes('items_text')) { const t = String(original || '').replace(/\b(?:i|we)\s+sold\b|nimeuza|niliuza|tumeuza|nimeuzia|tumeuzia/i, '').replace(/\s+/g, ' ').trim(); if (t) slots.items_text = t.slice(0, 160); }
  if (rule.intent === 'duka.expense') { const m = /(?:on|for|kwa|ya)\s+([\p{L}][\p{L} ]{1,30})$/iu.exec(String(original || '').trim()); if (m) slots.description = m[1].trim(); }
  if (rule.intent === 'nav.open') { /* handled separately */ }
  if (rule.periodEnum && slots.period && !rule.periodEnum.includes(slots.period)) { slots.unsupportedPeriod = slots.period; delete slots.period; }
  return { slots, notes };
}

/** Navigation ("open wallet", "fungua duka") is its own tiny grammar: verb + one page word. */
function matchNavigation(original, prepared) {
  if (!has('OPENV', prepared)) return null;
  const hits = PAGE_GROUPS.filter(([g]) => has(g, prepared));
  if (!hits.length) return null;
  // "open wallet" must beat "show my sales": any DUKA/report/read word means this is a data question, not navigation.
  if (['SALESW', 'PROFIT', 'COUNTQ', 'LOW', 'DEBT', 'BAL', 'TXN', 'CHAMA', 'NOTPAID'].some((g) => has(g, prepared)) && !/ (?:fungua|open|go to|nipeleke|take me to|nenda|ingia) /.test(prepared)) return null;
  return { intent: 'nav.open', ui: 'nav.open', weight: 0.82, slots: { page: hits[0][1] } };
}

/**
 * @param {string} text   what the user said or typed
 * @param {object} [opts] { lang?: string }
 * @returns {{matched:boolean, intent?:string, confidence?:number, slots?:object, ui?:string, tool?:string, sensitive?:boolean, missing?:string[], candidates?:Array, ambiguous?:boolean, prepared:string}}
 */
function recognise(text, opts = {}) {
  const first = recogniseExact(text, opts);
  if (first.matched) return first;
  const fixed = nlp.loosen(String(text == null ? '' : text));
  if (fixed === String(text)) return first;
  const second = recogniseExact(fixed, opts);
  // corrected words may answer a question, but never prepare a payment, sale or expense
  return second.matched && !second.sensitive ? Object.assign(second, { corrected: true }) : first;
}

/* Whole-sentence commands for on-screen actions. Anchored on purpose: a sentence either clearly is the command or it is left to the rules below. */
const cap = (n) => String(n || '').trim().split(' ').slice(0, 3).map(titleCase).join(' ');
const P = (re, intent, slots) => ({ re, intent, slots });
const COMMANDS = [
  P(/^(?:do i have|have i got|are there|is there|kuna|nina) (?:any )?(?:new )?(?:friend requests?|maombi ya urafiki)$/, 'friends.check_requests'),
  P(/^(?:how many (?:friend )?(?:suggestions?)(?: do i have| are there)?|mapendekezo mangapi)$/, 'friends.count_suggestions'),
  P(/^how many (?:friend )?requests (?:have i sent|did i send)$/, 'friends.count_sent'),
  P(/^(?:how many (?:friend )?requests do i have|nina maombi mangapi)$/, 'friends.count_requests'),
  P(/^(?:read(?: me)?|nisomee|soma) (?:my )?(?:friends|marafiki)(?: wangu)?$/, 'friends.read_friends'),
  P(/^(?:read(?: me)?|nisomee|soma) (?:my )?(?:friend requests|maombi(?: ya urafiki)?)$/, 'friends.read_requests'),
  P(/^(?:show|open|find) (?:me )?people (?:you|i) may know$/, 'friends.open_tab', () => ({ tab: 'discover' })),
  P(/^(?:cancel|withdraw) (?:my )?(?:friend )?request to (.+)$/, 'friends.cancel', (m) => ({ name: cap(m[1]) })),
  P(/^(?:accept|kubali) (?!all\b|yote\b)([a-z]+(?: [a-z]+)?)$/, 'friends.accept', (m) => ({ name: cap(m[1]) })),
  P(/^(?:decline|reject|kataa) (?!all\b|yote\b)([a-z]+(?: [a-z]+)?)$/, 'friends.decline', (m) => ({ name: cap(m[1]) })),
  P(/^unfriend (.+)$/, 'friends.remove', (m) => ({ name: cap(m[1]) })),
  P(/^(?:add|ongeza) (.+?) (?:as (?:a |my )?friend|kama rafiki)$/, 'friends.add', (m) => ({ name: cap(m[1]) })),
  P(/^(?:search|look) for (?:a )?friend (?:called |named )?(.+)$/, 'friends.search', (m) => ({ query: cap(m[1]) })),
  P(/^(?:show|list) (?:my )?pending orders$/, 'money.orders'),
  P(/^(?!pesa\b|salio\b)([a-z]+) (?:imebaki|zimebaki) ngapi$/, 'duka.stock', (m) => ({ product: m[1] })),
  P(/^(?:fungua|open|show) (?:my )?(?:akiba|savings(?: goals)?)(?: yangu)?$/, 'money.open_tab', () => ({ tab: 'goals' })),
  P(/^(?:i want to )?(?:buy|nunua) (?:airtime|bundles)$/, 'money.open_tab', () => ({ tab: 'airtime' })),
  P(/^how much (?:money )?have i received$/, 'money.received'),
  P(/^nimetumia pesa ngapi leo$/, 'money.spent', () => ({ period: 'today' })),
  P(/^(?:nani ananidai(?: pesa)?(?: za duka)?|nani ana deni langu)$/, 'duka.debts'),
  P(/^add (?:a )?new product (.+?) selling price (\d+)$/, 'duka.add_product', (m) => ({ name: m[1], sell: Number(m[2]) })),
  P(/^(?:read|nisomee|soma) (?:my )?(?:new messages|ujumbe mpya)$/, 'messages.read_new'),
  P(/^read (?:my )?messages from (.+)$/, 'messages.read_from', (m) => ({ name: cap(m[1]) })),
  P(/^(?:open (?:the )?chat with|fungua mazungumzo na) (.+)$/, 'messages.open_chat', (m) => ({ name: cap(m[1]) })),
  P(/^search (?:the )?chat (?:for|with) (.+)$/, 'messages.search_chat', (m) => ({ name: cap(m[1]) })),
  P(/^(?:how many groups (?:am i in|do i have)|niko (?:kwenye|na) vikundi vingapi)$/, 'groups.count'),
  P(/^(?:how many members (?:are )?(?:in )?(?:this |the )?group|kikundi kina wanachama wangapi)$/, 'groups.member_count'),
  P(/^(?:nani wamo (?:kwenye )?kikundi|show (?:the )?group members)$/, 'groups.members'),
  P(/^create (?:a )?(?:new )?group (?:called |named )?(.+)$/, 'groups.create', (m) => ({ name: cap(m[1]) })),
  P(/^(?:open group|fungua kikundi) (.+)$/, 'groups.open', (m) => ({ name: cap(m[1]) })),
  P(/^read (?:the )?(?:latest )?group messages$/, 'groups.read'),
  P(/^(?:who posted a status|nani ameweka status)$/, 'status.who'),
  P(/^(?:kuna status mpya|are there (?:any )?new status(?:es)?)$/, 'status.count'),
  P(/^(?:i want to )?(?:post|create) a status$/, 'status.post_open'),
  P(/^next status$/, 'status.next'), P(/^close (?:the )?status$/, 'status.close'), P(/^open vibes$/, 'status.vibes'),
  P(/^show (?!my\b)([a-z]+) status$/, 'status.view', (m) => ({ name: cap(m[1]) })),
  P(/^(?:turn on dark mode|washa hali ya giza)$/, 'settings.theme', () => ({ theme: 'dark' })),
  P(/^(?:open|fungua) (?:mipangilio ya )?(privacy|faragha)(?: settings)?$/, 'settings.open_section', () => ({ section: 'privacy' })),
  P(/^(?:turn off|zima) (read receipts|notifications|arifa)$/, 'settings.toggle', (m) => ({ state: 'off', name: m[1] })),
  P(/^(?:play|cheza) (chess|trivia|crossword)$/, 'games.play', (m) => ({ game: m[1] })),
  P(/^what is my (?:highest|best) score$/, 'games.best'), P(/^which games can i play$/, 'games.list')
];
function matchCommand(prepared) {
  const t = prepared.trim().replace(/^(?:please|tafadhali) /, '');
  for (const c of COMMANDS) {
    const m = c.re.exec(t); if (!m) continue;
    const slots = c.slots ? c.slots(m) : {};
    if (!require('../voiceActions').buildPhrase(c.intent, slots)) continue;
    return { matched: true, intent: c.intent, confidence: 0.95, slots, ui: c.intent, tool: { 'duka.debts': 'duka.unpaid_customers', 'duka.stock': 'duka.stock_lookup' }[c.intent] || null,
      sensitive: /^duka\.(?:add_product)$/.test(c.intent), note: null, missing: [], ambiguous: false, candidates: [{ intent: c.intent, confidence: 0.95 }], prepared };
  }
  return null;
}

function recogniseExact(text, opts = {}) {
  const original = String(text == null ? '' : text).slice(0, 300);
  const prepared = nlp.prepare(original);
  const command = matchCommand(nlp.normalize(original));
  if (command) return Object.assign(command, { prepared, lang: opts.lang || null });
  if (/ (?:thinking about|in life|story about) /.test(prepared)) return { matched: false, prepared };
  const scored = [];
  const nav = matchNavigation(original, prepared);
  if (nav) scored.push({ intent: nav.intent, weight: nav.weight, rule: nav });
  for (const rule of RULES) {
    if (rule.all.every((g) => has(g, prepared)) && !rule.not.some((g) => has(g, prepared))) {
      // more matched groups = more specific = small bonus
      scored.push({ intent: rule.intent, weight: rule.weight + 0.01 * rule.all.length, rule });
    }
  }
  if (!scored.length) return { matched: false, prepared };
  scored.sort((a, b) => b.weight - a.weight);
  const top = scored[0];
  const rival = scored.find((s) => s.intent !== top.intent);
  const { slots } = extractSlots(top.rule, original, prepared);
  if (top.rule.slots) Object.assign(slots, top.rule.slots);
  const missing = (top.rule.requires || []).filter((k) => slots[k] == null || slots[k] === '');
  const candidates = [];
  const seen = new Set();
  for (const s of scored) { if (!seen.has(s.intent) && candidates.length < 3) { seen.add(s.intent); candidates.push({ intent: s.intent, confidence: Math.min(0.99, Math.round(s.weight * 100) / 100) }); } }
  return {
    matched: top.weight >= MIN_CONFIDENCE,
    intent: top.intent,
    confidence: Math.min(0.99, Math.round(top.weight * 100) / 100),
    slots,
    ui: top.rule.ui || null,
    tool: top.rule.tool || null,
    sensitive: !!top.rule.sensitive,
    note: top.rule.note || null,
    missing,
    // an explicit "remind me ..." is a clear instruction about WHAT kind of request this is (the rest of the sentence is just the task text)
    ambiguous: !!(rival && top.intent !== 'reminder.create' && top.weight - rival.weight < AMBIGUITY_MARGIN),
    candidates,
    prepared,
    lang: opts.lang || null
  };
}

module.exports = { recognise, LEX, RULES, has, AMBIGUITY_MARGIN, MIN_CONFIDENCE, leftoverWords };
