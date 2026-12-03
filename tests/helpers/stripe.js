const crypto = require('crypto');

/**
 * Generate a valid Stripe webhook signature header matching Stripe's specification:
 * t=timestamp,v1=signature
 */
function generateStripeSignature(payloadString, secret = process.env.STRIPE_WEBHOOK_SECRET || 'whsec_test_secret', timestamp = Math.floor(Date.now() / 1000)) {
  const signedPayload = `${timestamp}.${payloadString}`;
  const signature = crypto
    .createHmac('sha256', secret)
    .update(signedPayload, 'utf8')
    .digest('hex');

  return {
    header: `t=${timestamp},v1=${signature}`,
    timestamp,
    signature
  };
}

/**
 * Construct standard Stripe event payloads
 */
function createMockStripeEvent({
  id = `evt_test_${Date.now()}_${Math.random().toString(36).substring(7)}`,
  type = 'checkout.session.completed',
  data = {}
} = {}) {
  return {
    id,
    object: 'event',
    api_version: '2024-06-20',
    created: Math.floor(Date.now() / 1000),
    data: {
      object: data
    },
    livemode: false,
    pending_webhooks: 1,
    request: {
      id: `req_${Date.now()}`,
      idempotency_key: null
    },
    type
  };
}

module.exports = {
  generateStripeSignature,
  createMockStripeEvent
};
