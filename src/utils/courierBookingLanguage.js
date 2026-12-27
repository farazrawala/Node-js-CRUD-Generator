/** Letters outside Latin, plus Arabic/Urdu script (including Urdu digits). */
const INAPPROPRIATE_COURIER_LANGUAGE = /(?:[^\P{L}\p{Script=Latin}]|\p{Script=Arabic})/u;

function hasInappropriateCourierLanguage(value) {
  return INAPPROPRIATE_COURIER_LANGUAGE.test(String(value ?? ""));
}

function getOrderCityForCourierLanguage(order = {}) {
  const shipping = order.shippingAddress && typeof order.shippingAddress === "object"
    ? order.shippingAddress
    : {};
  return String(order.city || shipping.city || "").trim();
}

function courierLanguageErrorMessage(order = {}) {
  const label = String(order.order_no || order.orderNo || "").trim();
  const prefix = label ? `Cannot add tracking for ${label}` : "Cannot add tracking";
  return `${prefix}: city language is not appropriate. Use English for the city, then add tracking.`;
}

function assertCourierBookingLanguage(order = {}) {
  if (!hasInappropriateCourierLanguage(getOrderCityForCourierLanguage(order))) return;
  const { CourierError } = require("../couriers/errors");
  throw new CourierError(courierLanguageErrorMessage(order), {
    code: "VALIDATION_ERROR",
    httpStatus: 400,
  });
}

module.exports = {
  hasInappropriateCourierLanguage,
  getOrderCityForCourierLanguage,
  courierLanguageErrorMessage,
  assertCourierBookingLanguage,
};
