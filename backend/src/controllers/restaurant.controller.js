const restaurantService = require('../services/restaurant.service');
const asyncHandler = require('../middleware/asyncHandler');

const list = asyncHandler(async (req, res) => {
  const restaurants = await restaurantService.listRestaurants(req.query);
  res.json({ success: true, data: restaurants });
});

const getById = asyncHandler(async (req, res) => {
  const restaurant = await restaurantService.getRestaurantWithMenu(req.params.id);
  res.json({ success: true, data: restaurant });
});

const getMyRestaurant = asyncHandler(async (req, res) => {
  const restaurant = await restaurantService.getRestaurantWithMenu(req.user.restaurantId);
  res.json({ success: true, data: restaurant });
});

const createMenuItem = asyncHandler(async (req, res) => {
  const item = await restaurantService.createMenuItem(req.user.restaurantId, req.body);
  res.status(201).json({ success: true, data: item });
});

const updateMenuItem = asyncHandler(async (req, res) => {
  const item = await restaurantService.updateMenuItem(
    req.user.restaurantId,
    req.params.itemId,
    req.body
  );
  res.json({ success: true, data: item });
});

const deleteMenuItem = asyncHandler(async (req, res) => {
  const result = await restaurantService.deleteMenuItem(
    req.user.restaurantId,
    req.params.itemId
  );
  res.json({ success: true, data: result });
});

const toggleOpen = asyncHandler(async (req, res) => {
  const result = await restaurantService.setRestaurantOpen(
    req.user.restaurantId,
    req.body.isOpen
  );
  res.json({ success: true, data: result });
});

const updateProfile = asyncHandler(async (req, res) => {
  const result = await restaurantService.updateRestaurantProfile(
    req.user.restaurantId,
    req.body
  );
  res.json({ success: true, data: result });
});

module.exports = {
  list,
  getById,
  getMyRestaurant,
  createMenuItem,
  updateMenuItem,
  deleteMenuItem,
  toggleOpen,
  updateProfile,
};
