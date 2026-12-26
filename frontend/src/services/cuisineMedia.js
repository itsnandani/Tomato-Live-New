import indianImg from '../assets/indian.jpg';
import italianImg from '../assets/italian.jpg';
import chineseImg from '../assets/chinese.jpg';
import multicuisineImg from '../assets/multicuisine.jpg';
import authHeroImg from '../assets/auth-hero.jpg';

export function getCuisineImage(cuisineType = '', restaurantName = '') {
  const key = `${cuisineType} ${restaurantName}`.toLowerCase();
  if (/italian|pizza|pasta|napoli|roma|hearth|olive/.test(key)) return italianImg;
  if (/chinese|asian|wok|bento|noodle|dim sum|lantern/.test(key)) return chineseImg;
  if (
    /indian|bengali|bhojon|kolkata|dakshin|dosa|tandoor|curry|spice|masala|mughlai|nizam|biryani|chaat|street food|bazaar|saffron|bombay|deccan|mint|zomato/.test(
      key
    )
  ) {
    return indianImg;
  }
  return multicuisineImg;
}

export { authHeroImg, indianImg, italianImg, chineseImg, multicuisineImg };
