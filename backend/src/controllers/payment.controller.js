const paymentService = require('../services/payment.service');
const socketManager = require('../sockets/socketManager');
const asyncHandler = require('../middleware/asyncHandler');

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
  const provider = req.params.provider || req.headers['x-payment-provider'] || 'mock';
  const signatureHeader =
    req.headers['x-webhook-signature'] ||
    req.headers['x-razorpay-signature'] ||
    req.headers['stripe-signature'];

  const result = await paymentService.processPaymentWebhook({
    provider,
    rawBody: req.rawBody,
    signatureHeader,
    payload: req.body,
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
  initiate,
  getByOrder,
  webhook,
  simulate,
};
