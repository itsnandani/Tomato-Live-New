const express = require('express');
const controller = require('../controllers/support.controller');
const { authenticate } = require('../middleware/auth');
const validate = require('../middleware/validate');
const { supportChatSchema, supportAskSchema } = require('../validators/support.validator');

const router = express.Router();

router.post('/chat', authenticate, validate(supportChatSchema), controller.chat);
router.post('/ask', authenticate, validate(supportAskSchema), controller.ask);

module.exports = router;
