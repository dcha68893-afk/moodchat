'use strict';
/**
 * mpesaCallbackGuard — stops forged payment callbacks.
 *
 * Every M-Pesa callback URL (/api/stk/pay-callback, /api/money/pay-callback, /api/games/coins/payment-callback,
 * /api/airtime/pay-callback, /api/payments/pay-callback, /api/marketplace/payment/pay-callback,
 * /api/tools/payments/mpesa/callback ...) is public by necessity (Safaricom calls it without a token).
 * Before this guard each handler believed whatever JSON was POSTed, so anyone who knew a CheckoutRequestID
 * (it is returned to the payer's own app) could POST {ResultCode:0} and receive airtime, coins or wallet credit
 * without paying.
 *
 * Now every callback is checked against Safaricom itself (STK Push Query):
 *   - Daraja says success  + body says success -> pass through to the existing handler
 *   - Daraja says failed   + body says success -> forged, dropped
 *   - Daraja says failed   + body says failed  -> pass through, ResultCode replaced by Daraja's value
 *   - Daraja says success  + body says failed  -> dropped (the genuine success callback carries the receipt)
 *   - Daraja unreachable                       -> only accepted if req.ip (trust-proxy aware) is a Safaricom IP
 * Dropped requests still get the normal 200 "Accepted" answer so an attacker learns nothing.
 *
 * Emergency switch: MPESA_CALLBACK_VERIFY=off disables the guard (not recommended; logs a warning).
 */
let stk = null;
try { stk = require('../services/mpesaStkService'); } catch (_) { /* resolved lazily below */ }
let logger = console;
try { logger = require('../utils/logger'); } catch (_) { /* console fallback */ }

const CALLBACK_PATH = /\/(?:mpesa\/callback|pay-callback|payment-callback)\/?$/i;
const ACK = { ResultCode: 0, ResultDesc: 'Accepted' };
const isProd = () => ['production', 'prod', 'live'].includes(String(process.env.MPESA_ENV || 'sandbox').trim().toLowerCase());

function stkService() {
  if (!stk) { try { stk = require('../services/mpesaStkService'); } catch (e) { logger.error('[callback-guard] STK service unavailable: ' + e.message); } }
  return stk;
}

function mpesaCallbackGuard(req, res, next) {
  if (req.method !== 'POST') return next();
  // req.path is relative to the mount point, so test the full original URL path (works at app level and router level)
  const full = String(req.originalUrl || req.url || '').split('?')[0];
  if (!CALLBACK_PATH.test(full)) return next();
  if (req._mpesaGuarded) return next();   // already verified by an outer mount: never query Daraja twice
  req._mpesaGuarded = true;
  if (String(process.env.MPESA_CALLBACK_VERIFY || '').toLowerCase() === 'off') {
    logger.warn('[callback-guard] MPESA_CALLBACK_VERIFY=off — payment callback accepted WITHOUT verification');
    return next();
  }
  (async () => {
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const cb = (body.Body && body.Body.stkCallback) || body;
    const checkoutId = cb && cb.CheckoutRequestID ? String(cb.CheckoutRequestID) : '';
    if (!checkoutId) { logger.warn('[callback-guard] callback without CheckoutRequestID dropped (ip ' + req.ip + ')'); return res.status(200).json(ACK); }

    // Sandbox mock ids only exist when MPESA_ALLOW_MOCK is on outside production.
    if (!isProd() && /^MOCK-/.test(checkoutId) && process.env.MPESA_ALLOW_MOCK === 'true') return next();

    const S = stkService();
    const claimed = Number(cb.ResultCode ?? cb.result_code);
    const claimsSuccess = claimed === 0;
    const v = S && S.verifyCheckout ? await S.verifyCheckout(checkoutId) : { state: 'unknown' };

    if (v.state === 'success') {
      if (claimsSuccess) return next();
      logger.warn('[callback-guard] ' + checkoutId + ': Daraja=success but callback claims failure — dropped, awaiting genuine callback');
      return res.status(200).json(ACK);
    }
    if (v.state === 'failed') {
      if (claimsSuccess) {
        logger.error('[callback-guard] FORGED SUCCESS CALLBACK dropped for ' + checkoutId + ' (Daraja ResultCode ' + v.code + ') from ip ' + req.ip);
        return res.status(200).json(ACK);
      }
      // Use Daraja's own code/description, never the caller's.
      if (cb === body) { body.ResultCode = v.code; body.ResultDesc = v.desc || body.ResultDesc; }
      else { cb.ResultCode = v.code; cb.ResultDesc = v.desc || cb.ResultDesc; }
      return next();
    }

    // Daraja could not confirm: fall back to Safaricom's published source IPs, using only the proxy-safe req.ip.
    const ip = String(req.ip || '').replace(/^::ffff:/, '');
    const ips = (S && S.SAFARICOM_IPS) || [];
    if (ips.includes(ip)) return next();
    logger.error('[callback-guard] callback for ' + checkoutId + ' could not be verified and is not from Safaricom (ip ' + ip + ') — dropped');
    return res.status(200).json(ACK);
  })().catch(e => {
    logger.error('[callback-guard] ' + (e && e.stack || e));
    if (!res.headersSent) res.status(200).json(ACK);
  });
}

mpesaCallbackGuard.CALLBACK_PATH = CALLBACK_PATH;
module.exports = mpesaCallbackGuard;
