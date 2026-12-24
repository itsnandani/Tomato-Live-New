const config = require('../config/env');

function format(level, message, meta) {
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...(meta && Object.keys(meta).length ? { meta } : {}),
  };
  return JSON.stringify(entry);
}

const logger = {
  info(message, meta) {
    if (!config.isTest) {
      console.log(format('info', message, meta));
    }
  },
  warn(message, meta) {
    if (!config.isTest) {
      console.warn(format('warn', message, meta));
    }
  },
  error(message, meta) {
    console.error(format('error', message, meta));
  },
  debug(message, meta) {
    if (config.nodeEnv === 'development') {
      console.debug(format('debug', message, meta));
    }
  },
};

module.exports = logger;
