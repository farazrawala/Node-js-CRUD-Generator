const { describe, it, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const mongoose = require("mongoose");
const CourierService = require("../src/services/CourierService");
const CourierShipment = require("../src/models/courier_shipment.model");
const Order = require("../models/order");

describe("stale tracking queue sync stamp", () => {
  const originalShipmentUpdate = CourierShipment.updateOne;
  const originalOrderUpdate = Order.updateOne;

  afterEach(() => {
    CourierShipment.updateOne = originalShipmentUpdate;
    Order.updateOne = originalOrderUpdate;
  });

  it("records last_tracking_sync on the shipment and the order", async () => {
    const shipmentId = new mongoose.Types.ObjectId();
    const orderId = new mongoose.Types.ObjectId();
    const shipmentCalls = [];
    const orderCalls = [];

    CourierShipment.updateOne = async (filter, update) => {
      shipmentCalls.push({ filter, update });
      return { acknowledged: true };
    };
    Order.updateOne = async (filter, update) => {
      orderCalls.push({ filter, update });
      return { acknowledged: true };
    };

    const before = Date.now();
    const syncedAt = await CourierService.touchTrackingSync(orderId, shipmentId);
    assert.ok(syncedAt instanceof Date);
    assert.ok(syncedAt.getTime() >= before);
    assert.equal(String(shipmentCalls[0].filter._id), String(shipmentId));
    assert.equal(shipmentCalls[0].update.$set.last_tracking_sync, syncedAt);
    assert.equal(String(orderCalls[0].filter._id), String(orderId));
    assert.equal(orderCalls[0].update.$set.last_tracking_sync, syncedAt);
  });
});
