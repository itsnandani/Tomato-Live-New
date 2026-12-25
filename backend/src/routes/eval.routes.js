const express = require('express');
const rateLimit = require('express-rate-limit');
const controller = require('../controllers/eval.controller');
const validate = require('../middleware/validate');
const { createEvalActorsSchema } = require('../validators/eval.validator');
const { notFound } = require('../utils/errors');

function requireEvalEnabled(_req, _res, next) {
  if (process.env.ENABLE_EVAL_ACTORS !== 'true') {
    return next(notFound('Eval actor provisioning endpoint is disabled', 'EVAL_DISABLED'));
  }
  return next();
}

function createEvalActorsLimiter() {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    max: 20,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      success: false,
      error: {
        code: 'RATE_LIMITED',
        message: 'Too many eval actor provisioning requests, please try again later.',
      },
    },
  });
}

function createEvalRouter() {
  const router = express.Router();
  const evalActorsLimiter = createEvalActorsLimiter();

  // Order: feature flag gate -> dedicated 20/15min IP rate limit -> validation -> controller
  router.post(
    '/actors',
    requireEvalEnabled,
    evalActorsLimiter,
    validate(createEvalActorsSchema),
    controller.createActors
  );

  return router;
}

const router = createEvalRouter();
router.createEvalRouter = createEvalRouter;
router.createEvalActorsLimiter = createEvalActorsLimiter;
router.requireEvalEnabled = requireEvalEnabled;

module.exports = router;
