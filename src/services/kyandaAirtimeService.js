'use strict';

const crypto = require('crypto');

const NETWORKS = Object.freeze({
  safaricom: 'SAFARICOM',
  airtel: 'AIRTEL',
  telkom: 'TELKOM',
  equitel: 'EQUITEL',
  faiba: 'FAIBA',
  faiba_data: 'FAIBA_B',
});

function normalizeKenyanPhone(value) {
  let digits = String(value || '').replace(/\\D/g, '');
  if (/^0[17]\\d{8}$/.test(digits)) return digits;
  if (/^254[17]\\d{8}$/.test(digits)) return '0' + digits.slice(3);
  if (/^[17]\\d{8}$/.test(digits)) return '0' + digits;
  throw Object.assign(new Error('Enter a valid Kenyan mobile number'), { code: 'KYANDA_INVALID_PHONE' });
}

function sign(value, secret) {
  return crypto.createHmac('sha256', secret).update(String(value), 'utf8').digest('hex');
}

function settings() {
  const merchantId = String(process.env.KYANDA_MERCHANT_ID || '').trim();
  const apiKey = String(process.env.KYANDA_API_KEY || '').trim();
  const baseUrl = String(process.env.KYANDA_BASE_URL || '').trim().replace(/\\/+$/, '');
  if (!merchantId || !apiKey || !baseUrl || !process.env.KYANDA_INITIATOR_PHONE) {
    throw Object.assign(new Error('Kyanda API is not configured'), { statusCode: 503, code: 'KYANDA_NOT_CONFIGURED' });
  }
  const initiatorPhone = normalizeKenyanPhone(process.env.KYANDA_INITIATOR_PHONE);
  if (!/^https:\\/\\//i.test(baseUrl) && !/^http:\\/\\/sandbox\\.kyanda\\.io(?::\\d+)?$/i.test(baseUrl)) {
    throw Object.assign(new Error('Kyanda API base URL must use HTTPS (sandbox exception only)'), { statusCode: 503, code: 'KYANDA_BAD_BASE_URL' });
  }
  return { merchantId, apiKey, baseUrl, initiatorPhone };
}

async function request(path, payload, signedText) {
  const cfg = settings();
  const response = await fetch(cfg.baseUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json', apiKey: cfg.apiKey },
    body: JSON.stringify({ MerchantID: cfg.merchantId, ...payload, signature: sign(signedText(cfg), cfg.apiKey) }),
    signal: AbortSignal.timeout(15000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error(body.transactiontxt || body.message || 'Kyanda request failed'), {
      statusCode: 502, code: 'KYANDA_HTTP_ERROR', providerStatus: response.status,
    });
  }
  const code = String(body.status_code || '');
  if (code && !['0000', '1100'].includes(code)) {
    throw Object.assign(new Error(body.transactiontxt || 'Kyanda rejected the request'), {
      statusCode: code === '4000' ? 503 : 502, code: 'KYANDA_REJECTED', providerCode: code,
    });
  }
  return {
    accepted: ['0000', '1100'].includes(code),
    providerCode: code || null,
    providerStatus: body.status || null,
    providerReference: body.reference || body.transactionId || body.transaction_id || null,
    raw: body,
  };
}

async function sendAirtime({ phone, amount, network }) {
  const cfg = settings();
  const recipient = normalizeKenyanPhone(phone);
  const value = Number(amount);
  const telco = NETWORKS[String(network || '').toLowerCase()];
  if (!telco || telco === 'FAIBA_B') throw Object.assign(new Error('Unsupported Kyanda airtime network'), { statusCode: 400 });
  if (!Number.isInteger(value) || value <= 2 || value >= 7000) {
    throw Object.assign(new Error('Kyanda airtime amount must be a whole number between KES 3 and KES 6,999'), { statusCode: 400 });
  }
  const initiatorPhone = cfg.initiatorPhone;
  return request('/billing/v1/airtime/create', {
    phone: recipient, amount: String(value), telco, initiatorPhone,
  }, c => String(value) + recipient + telco + initiatorPhone + c.merchantId);
}

async function sendFaibaData({ phone, amount, productCode }) {
  const cfg = settings();
  const recipient = normalizeKenyanPhone(phone);
  const value = Number(amount);
  const code = String(productCode || '').trim();
  if (!Number.isInteger(value) || value <= 2 || value >= 7000 || !code) {
    throw Object.assign(new Error('A valid Kyanda Faiba data amount and product code are required'), { statusCode: 400 });
  }
  const telco = NETWORKS.faiba_data;
  const initiatorPhone = cfg.initiatorPhone;
  return request('/billing/v1/airtime/create', {
    phone: recipient, amount: String(value), telco, initiatorPhone, productCode: code,
  }, c => String(value) + recipient + telco + initiatorPhone + c.merchantId);
}

module.exports = { NETWORKS, normalizeKenyanPhone, sign, sendAirtime, sendFaibaData };
