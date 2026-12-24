/**
 * Unit tests: OMS order_status → website / Shopify / WooCommerce mappings.
 * Covers every status in todo.txt (Shopify status acc to our status).
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");

const {
  mapPosOrderStatusToWebsiteStatus,
  ORDER_WEBSITE_STATUS_VALUES,
} = require("../models/order");
const {
  mapPosOrderStatusToShopifyFulfillmentAction,
  mapPosOrderStatusToWoo,
  mapTrackingStatusToShopifyFulfillmentEvent,
  mapShopifyOrderStatus,
  resolveOrderWebsiteStatus,
} = require("../utils/processHelpers");

/** Spec from todo.txt — POS status → website/Shopify display status. */
const POS_TO_WEBSITE_CASES = [
  ["pending", "pending"],
  ["draft", "pending"],
  ["placed", "confirmed"],
  ["confirmed", "confirmed"],
  ["processing", "processing"],
  ["active", "processing"],
  ["packed", "packed"],
  ["in_transit", "shipped"],
  ["delivered", "delivered"],
  ["completed", "completed"],
  ["cancelled", "voided"],
  ["cancel_by_customer", "voided"],
  ["duplicate", "voided"],
  ["failed", "failed"],
  ["on_hold", "on-hold"],
  ["products_skipped", "on-hold"],
  ["return", "refunded"],
  ["return_received", "return"],
];

/** POS status → Shopify Fulfillment Orders sync action (push_order). */
const POS_TO_SHOPIFY_ACTION_CASES = [
  ["pending", "none"],
  ["draft", "none"],
  ["placed", "release_hold"],
  ["confirmed", "release_hold"],
  ["processing", "release_hold"],
  ["active", "release_hold"],
  ["packed", "ship_with_tracking"],
  ["in_transit", "ship_with_tracking"],
  ["shipped", "ship_with_tracking"],
  ["delivered", "deliver"],
  ["completed", "deliver"],
  ["cancelled", "cancel"],
  ["cancel_by_customer", "cancel"],
  ["duplicate", "cancel"],
  ["return", "refund"],
  ["return_received", "refund"],
  ["on_hold", "hold"],
  ["shipment_cancel", "cancel_fulfillment"],
  ["failed", "none"],
  ["products_skipped", "none"],
];

/** POS status → WooCommerce REST order status. */
const POS_TO_WOO_CASES = [
  ["pending", "pending"],
  ["draft", "pending"],
  ["placed", "processing"],
  ["confirmed", "processing"],
  ["processing", "processing"],
  ["active", "processing"],
  ["packed", "processing"],
  ["in_transit", "processing"],
  ["delivered", "completed"],
  ["completed", "completed"],
  ["cancelled", "cancelled"],
  ["cancel_by_customer", "cancelled"],
  ["duplicate", "cancelled"],
  ["failed", "failed"],
  ["on_hold", "on-hold"],
  ["return", "refunded"],
  ["return_received", "refunded"],
];

describe("POS → website status (Shopify display map)", () => {
  for (const [posStatus, expected] of POS_TO_WEBSITE_CASES) {
    it(`${posStatus} → ${expected}`, () => {
      const mapped = mapPosOrderStatusToWebsiteStatus(posStatus);
      assert.equal(mapped, expected);
      assert.ok(
        ORDER_WEBSITE_STATUS_VALUES.includes(mapped),
        `${mapped} must be a valid order_website_status`,
      );
    });
  }

  it("is case-insensitive and trims", () => {
    assert.equal(
      mapPosOrderStatusToWebsiteStatus("  PROCESSING "),
      "processing",
    );
    assert.equal(mapPosOrderStatusToWebsiteStatus("On_Hold"), "on-hold");
  });

  it("returns null for unknown status", () => {
    assert.equal(mapPosOrderStatusToWebsiteStatus("not_a_real_status"), null);
    assert.equal(mapPosOrderStatusToWebsiteStatus(""), null);
  });
});

describe("POS → Shopify fulfillment action (push_order)", () => {
  for (const [posStatus, expected] of POS_TO_SHOPIFY_ACTION_CASES) {
    it(`${posStatus} → ${expected}`, () => {
      assert.equal(
        mapPosOrderStatusToShopifyFulfillmentAction(posStatus),
        expected,
      );
    });
  }

  it("processing maps to release_hold (not ship)", () => {
    assert.equal(
      mapPosOrderStatusToShopifyFulfillmentAction("processing"),
      "release_hold",
    );
  });
});

describe("POS → WooCommerce order status (push_order)", () => {
  for (const [posStatus, expected] of POS_TO_WOO_CASES) {
    it(`${posStatus} → ${expected}`, () => {
      assert.equal(mapPosOrderStatusToWoo(posStatus), expected);
    });
  }
});

describe("courier tracking → Shopify fulfillment event", () => {
  it("maps common tracking statuses", () => {
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent("booked"),
      "confirmed",
    );
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent("in_transit"),
      "in_transit",
    );
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent("Out For Delivery"),
      "out_for_delivery",
    );
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent("delivered"),
      "delivered",
    );
  });

  it("does not treat an unsuccessful delivery as delivered", () => {
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent(
        "Shipment - Delivery Unsuccessful",
        "in_transit",
      ),
      "attempted_delivery",
    );
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent("Delivery Failed", "in_transit"),
      "failure",
    );
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent("Shipment - Delivered"),
      "delivered",
    );
  });

  it("falls back from order_status when tracking is empty", () => {
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent("", "in_transit"),
      "in_transit",
    );
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent(null, "delivered"),
      "delivered",
    );
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent("", "placed"),
      null,
    );
  });
});

describe("Shopify remote → POS status (pull/fetch)", () => {
  it("treats fulfilled + in_transit shipment as in transit / shipped", () => {
    assert.equal(
      mapShopifyOrderStatus("pending", "fulfilled", "in_transit"),
      "in_transit",
    );
    assert.equal(
      mapShopifyOrderStatus("pending", "fulfilled", "delivered"),
      "delivered",
    );
    assert.equal(
      resolveOrderWebsiteStatus(
        {
          financial_status: "pending",
          fulfillment_status: "fulfilled",
          fulfillments: [
            {
              status: "success",
              tracking_number: "22000310000025",
              shipment_status: "delivered",
            },
          ],
        },
        "shopify",
      ),
      "delivered",
    );
  });

  it("does not mark fulfilled booking (no transit shipment_status) as packed", () => {
    assert.equal(mapShopifyOrderStatus("pending", "fulfilled", null), "pending");
    assert.equal(mapShopifyOrderStatus("pending", "fulfilled", ""), "pending");
    assert.equal(
      mapShopifyOrderStatus("pending", "fulfilled", "confirmed"),
      "pending",
    );
    assert.equal(mapShopifyOrderStatus("paid", "fulfilled", null), "confirmed");
    assert.equal(
      resolveOrderWebsiteStatus(
        {
          financial_status: "pending",
          fulfillment_status: "fulfilled",
          fulfillments: [
            {
              status: "success",
              tracking_number: "KI7551649610",
              shipment_status: null,
            },
          ],
        },
        "shopify",
      ),
      "pending",
    );
  });

  it("does not treat Pickup Request not Send as picked_up", () => {
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent("Pickup Request not Send"),
      "confirmed",
    );
    assert.equal(
      mapTrackingStatusToShopifyFulfillmentEvent("Picked up"),
      "picked_up",
    );
  });

  it("maps paid unfulfilled to confirmed", () => {
    assert.equal(mapShopifyOrderStatus("paid", null), "confirmed");
    assert.equal(
      resolveOrderWebsiteStatus(
        { financial_status: "paid", fulfillment_status: null },
        "shopify",
      ),
      "confirmed",
    );
  });
});

describe("full matrix smoke (all website statuses covered)", () => {
  it("every mapped website value is unique to the expected set", () => {
    const values = new Set(POS_TO_WEBSITE_CASES.map(([, v]) => v));
    for (const v of values) {
      assert.ok(
        ORDER_WEBSITE_STATUS_VALUES.includes(v),
        `unexpected website status in matrix: ${v}`,
      );
    }
  });
});
