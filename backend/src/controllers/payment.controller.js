const config = require('../config/env');
const paymentService = require('../services/payment.service');
const socketManager = require('../sockets/socketManager');
const asyncHandler = require('../middleware/asyncHandler');
const { badRequest } = require('../utils/errors');

const getConfig = asyncHandler(async (_req, res) => {
  res.json({ success: true, data: paymentService.getPublicPaymentConfig() });
});

const verifyRazorpay = asyncHandler(async (req, res) => {
  const result = await paymentService.verifyRazorpayPayment(
    req.params.orderId,
    req.user,
    req.body
  );

  if (result.verified && !result.duplicate && result.orderId) {
    socketManager.emitToOrder(result.orderId, 'payment:updated', {
      orderId: result.orderId,
      paymentStatus: result.orderPaymentStatus,
      status: result.payment.status,
    });
  }

  res.json({ success: true, data: result });
});

const initiate = asyncHandler(async (req, res) => {
  const payment = await paymentService.initiatePayment(
    req.params.orderId,
    req.user,
    req.body?.provider
  );
  res.json({ success: true, data: payment });
});

const getByOrder = asyncHandler(async (req, res) => {
  const payment = await paymentService.getPaymentForOrder(req.params.orderId, req.user);
  res.json({ success: true, data: payment });
});

const webhook = asyncHandler(async (req, res) => {
  const routeProvider = req.params.provider;
  const headerProvider = req.headers['x-payment-provider'];

  if (routeProvider !== undefined && headerProvider !== undefined) {
    if (
      typeof headerProvider !== 'string' ||
      headerProvider.trim().toLowerCase() !== String(routeProvider).trim().toLowerCase()
    ) {
      throw badRequest(
        'Webhook route provider does not match X-Payment-Provider header',
        null,
        'PAYMENT_PROVIDER_MISMATCH'
      );
    }
  }

  const provider =
    routeProvider !== undefined
      ? routeProvider
      : headerProvider !== undefined
        ? headerProvider
        : config.payment.provider;

  const evaluatorSignature = req.headers['x-signature'];
  const webhookSignature = req.headers['x-webhook-signature'];
  const razorpaySignature = req.headers['x-razorpay-signature'];
  const stripeSignature = req.headers['stripe-signature'];

  let signatureHeader;
  let requireTimestamp = false;
  let strictKeys = false;
  let allowMultipleV1 = false;

  if (evaluatorSignature !== undefined) {
    signatureHeader = evaluatorSignature;
    requireTimestamp = true;
    strictKeys = true;
    allowMultipleV1 = false;
  } else if (webhookSignature !== undefined) {
    signatureHeader = webhookSignature;
  } else if (razorpaySignature !== undefined) {
    signatureHeader = razorpaySignature;
  } else if (stripeSignature !== undefined) {
    signatureHeader = stripeSignature;
    requireTimestamp = true;
    strictKeys = false;
    allowMultipleV1 = true;
  }

  const result = await paymentService.processPaymentWebhook({
    provider,
    rawBody: req.rawBody,
    signatureHeader,
    payload: req.body,
    razorpayEventId: req.headers['x-razorpay-event-id'],
    requireTimestamp,
    strictKeys,
    allowMultipleV1,
  });

  if (result.processed && result.orderId) {
    socketManager.emitToOrder(result.orderId, 'payment:updated', {
      orderId: result.orderId,
      paymentStatus: result.orderPaymentStatus,
      status: result.payment.status,
    });
  }

  res.status(200).json({ success: true, data: result });
});

const simulate = asyncHandler(async (req, res) => {
  const result = await paymentService.simulateMockWebhook(
    req.params.orderId,
    req.user,
    req.body?.outcome || 'captured'
  );

  if (result.processed && result.orderId) {
    socketManager.emitToOrder(result.orderId, 'payment:updated', {
      orderId: result.orderId,
      paymentStatus: result.orderPaymentStatus,
      status: result.payment.status,
    });
  }

  res.json({ success: true, data: result });
});

module.exports = {
  getConfig,
  initiate,
  verifyRazorpay,
  getByOrder,
  webhook,
  simulate,
};
