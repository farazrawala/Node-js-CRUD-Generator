/**
 * Courier REST routes.
 * Mounted at /api/courier
 * @module src/routes/courier.routes
 */

const express = require("express");
const CourierController = require("../controllers/CourierController");

const router = express.Router();

/** Book many orders together. Must stay above /create/:orderId. */
router.post("/create-bulk", CourierController.createShipmentsBulk);

/** Create shipment — body must NOT include customer/address data; only orderId in path. */
router.post("/create/:orderId", CourierController.createShipment);

/** Public: any booked tracking / courier id, no Authorization header. */
router.get("/advice/list", CourierController.listShipperAdvice);
router.get("/advice/check", CourierController.checkShipperAdvice);
router.post("/advice", CourierController.submitShipperAdvice);

router.get("/tracking/live/:trackingNo", CourierController.getLiveTracking);
router.post("/tracking/bulk", CourierController.syncTrackingBulk);
router.get("/tracking/:trackingNo", CourierController.getTrackingByNumber);
router.get("/order/:orderId/tracking", CourierController.getTrackingByOrder);

router.post("/cancel/:orderId", CourierController.cancelShipment);
router.get("/label/:orderId", CourierController.printLabel);
/** PostEx: book unbooked CNs and return the load-sheet PDF. */
router.post("/load-sheet", CourierController.generateLoadSheet);

router.get("/statuses", CourierController.listStatuses);
router.get("/providers", CourierController.listProviders);
router.get("/types", CourierController.listTypes);
router.get("/booking-options", CourierController.getBookingOptions);
router.post("/sync", CourierController.syncTracking);
router.post("/sync/in-transit", CourierController.syncTracking);

/** Verify saved (or form-override) courier API credentials. */
router.post("/test/:courierId", CourierController.testCredentials);
router.post("/test", CourierController.testCredentials);

module.exports = router;
