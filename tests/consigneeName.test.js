const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { pickConsigneeName } = require("../src/utils/orderContextLoader");
const LeopardCourier = require("../src/couriers/LeopardCourier");

describe("courier consignee name", () => {
  it("uses the linked customer name when the order name is address text over 50 chars", () => {
    assert.equal(
      pickConsigneeName(
        {
          name: "Zafar Office.Tehsil Katchery model town.A.khan purIqbal Ghallu advocate",
        },
        { name: "Zafar" },
      ),
      "Zafar",
    );
  });

  it("uses user.name even when the order name is a different short value", () => {
    assert.equal(
      pickConsigneeName({ name: "Old Order Name" }, { name: "Zafar" }),
      "Zafar",
    );
  });

  it("falls back to the order name when the customer has no name", () => {
    assert.equal(pickConsigneeName({ name: "Ali Khan" }, { name: "" }), "Ali Khan");
  });

  it("clips a long name to Leopard's 50 character limit when no short customer name exists", () => {
    const longName = "Muhammad Abdullah Khan From Model Town Khan Pur Rahim Yar Khan";
    assert.equal(pickConsigneeName({ name: longName }, null).length, 50);
  });

  it("sends a Leopard consignment name of at most 50 characters", () => {
    const courier = new LeopardCourier({
      api_key: "key",
      password: "secret",
      settings: {},
    });
    const payload = courier.buildBookPacketPayload({
      _id: "ord1",
      order_no: "ORD-1336",
      name: "Zafar Office.Tehsil Katchery model town.A.khan purIqbal Ghallu advocate",
      city: "Khanpur",
      shippingAddress: {
        name: "Zafar Office.Tehsil Katchery model town.A.khan purIqbal Ghallu advocate",
        city: "Khanpur",
        address: "Model Town",
        phone: "03006743015",
      },
      customer: { name: "Zafar" },
      weightKg: 0.5,
      pieces: 1,
      codAmount: 2249,
    });
    assert.equal(payload.consignment_name_eng, "Zafar");
    assert.ok(payload.consignment_name_eng.length <= 50);
  });
});
