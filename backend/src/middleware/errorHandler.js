const config = require('../config/env');
const logger = require('../utils/logger');

function notFoundHandler(req, res) {
  res.status(404).json({
    success: false,
    error: {
      code: 'ROUTE_NOT_FOUND',
      message: `Route ${req.method} ${req.originalUrl} not found`,
    },
  });
}

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  // Handle malformed JSON body
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({
      success: false,
      error: {
        code: 'INVALID_JSON',
        message: 'Malformed JSON payload',
      },
    });
  }

  // Handle common PostgreSQL error codes safely
  let statusCode = err.statusCode || 500;
  let code = err.code || 'INTERNAL_ERROR';
  let message = err.isOperational ? err.message : 'An unexpected server error occurred';
  let details = err.details || undefined;

  if (err.code === '23505') {
    statusCode = 409;
    code = 'DUPLICATE_RESOURCE';
    message = 'A resource with the same unique value already exists';
  } else if (err.code === '22P02') {
    statusCode = 400;
    code = 'INVALID_IDENTIFIER';
    message = 'Invalid ID or parameter format';
  } else if (err.code === '23503') {
    statusCode = 400;
    code = 'INVALID_REFERENCE';
    message = 'Referenced resource does not exist';
  } else if (err.code === '23514') {
    statusCode = 400;
    code = 'CONSTRAINT_VIOLATION';
    message = 'Data violates a database constraint';
  }

  if (statusCode >= 500) {
    logger.error('Unhandled server error', {
      method: req.method,
      path: req.originalUrl,
      code: err.code,
      message: err.message,
      stack: config.isProduction ? undefined : err.stack,
    });
  }

  const body = {
    success: false,
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
  };

  if (!config.isProduction && statusCode >= 500) {
    body.error.debug = err.message;
  }

  res.status(statusCode).json(body);
}

module.exports = {
  notFoundHandler,
  errorHandler,
};
