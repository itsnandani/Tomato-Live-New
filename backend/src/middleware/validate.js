const { badRequest } = require('../utils/errors');

function validate(schema, source = 'body') {
  return (req, _res, next) => {
    const result = schema.safeParse(req[source]);
    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        path: issue.path.join('.'),
        message: issue.message,
      }));
      return next(badRequest('Validation failed', details, 'VALIDATION_ERROR'));
    }
    req[source] = result.data;
    next();
  };
}

module.exports = validate;
