const evalService = require('../services/eval.service');
const asyncHandler = require('../middleware/asyncHandler');

const createActors = asyncHandler(async (req, res) => {
  const result = await evalService.createEvalActors(req.body);
  res.status(201).json(result);
});

module.exports = {
  createActors,
};
