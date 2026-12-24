class AppError extends Error {
  constructor(message, statusCode = 500, code = 'INTERNAL_ERROR', details = null) {
    super(message);
    this.name = 'AppError';
    this.statusCode = statusCode;
    this.code = code;
    this.details = details;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

const badRequest = (msg, details = null, code = 'BAD_REQUEST') =>
  new AppError(msg, 400, code, details);

const unauthorized = (msg = 'Authentication required', code = 'UNAUTHORIZED') =>
  new AppError(msg, 401, code);

const forbidden = (msg = 'Forbidden: insufficient permissions', code = 'FORBIDDEN') =>
  new AppError(msg, 403, code);

const notFound = (msg = 'Resource not found', code = 'NOT_FOUND') =>
  new AppError(msg, 404, code);

const conflict = (msg, code = 'CONFLICT', details = null) =>
  new AppError(msg, 409, code, details);

const unprocessable = (msg, code = 'UNPROCESSABLE_ENTITY', details = null) =>
  new AppError(msg, 422, code, details);

module.exports = {
  AppError,
  badRequest,
  unauthorized,
  forbidden,
  notFound,
  conflict,
  unprocessable,
};
