# Kyanda airtime provider onboarding

## Current integration status

The backend now has an isolated Kyanda request adapter at
`src/services/kyandaAirtimeService.js`. It is intentionally not selected by
the production airtime route yet. Existing Africa's Talking behaviour remains
unchanged until Kyanda onboarding and end-to-end verification are complete.

## Provider capabilities documented by Kyanda

- Pinless airtime: Safaricom, Airtel, Telkom, Equitel and Faiba.
- Data bundle endpoint: the published API currently documents Faiba bundles
  only, using telco `FAIBA_B` and a provider-issued `productCode`.
- Requests use the `apiKey` header and HMAC-SHA256 signatures.
- Airtime amounts are whole KES; documented range is greater than KES 2 and
  less than KES 7,000.
- Provider response codes `0000` and `1100` mean processed/accepted. Final
  delivery state must be confirmed through the configured callback.

## Render environment variables

Set these only after Kyanda issues merchant credentials:

- `KYANDA_MERCHANT_ID`: merchant identifier from the Kyanda merchant portal.
- `KYANDA_API_KEY`: API/security key; store as a secret.
- `KYANDA_BASE_URL`: sandbox is `http://sandbox.kyanda.io:3030`; use the
  live endpoint displayed in the merchant portal for production.
- `KYANDA_INITIATOR_PHONE`: Kenyan business initiator number in 07XXXXXXXX
  format.

Do not put credentials in source control, frontend code, logs or support tickets.

## Required onboarding and go-live checks

1. Obtain written reseller/merchant approval, wholesale pricing, transaction
   limits, settlement terms and refund/reversal procedure from Kyanda.
2. Obtain sandbox credentials and the production endpoint from the merchant
   portal.
3. Register the HTTPS provider callback URL in the merchant portal. Confirm
   the exact callback payload, signature/authentication mechanism, event
   identifiers and retry policy with Kyanda support before processing callbacks.
4. Confirm whether a status-query endpoint exists and its exact request schema.
5. Test each supported network with sandbox transactions, including duplicate
   requests, delayed callbacks, failed delivery and insufficient float.
6. Test live with a small approved amount and reconcile the provider statement
   against NECPRA payment and order ledgers.
7. Only then wire the adapter into the airtime fulfillment strategy and enable
   it through a server-side provider setting.

## Important limitations

- This adapter is a provider transport layer, not a complete reseller launch.
- Do not advertise Safaricom/Airtel/Telkom data bundles based on the current
  Kyanda public API documentation; it documents Faiba data bundles only.
- Do not treat HTTP acceptance or response code 1100 as completed delivery.
- Never retry a request automatically after a timeout unless the provider
  confirms idempotency or the transaction has first been reconciled. Otherwise
  a customer can receive duplicate airtime.
- Guest checkout requires a separate payment/identity design; the existing
  airtime transaction model requires a NECPRA user ID, so guest purchases are
  not enabled by this adapter.
