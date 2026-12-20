const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { toCamelCaseName } = require("../utils/formatPersonName");
const { buildSmsOrderMessage } = require("../utils/companySmsSettings");
const { buildWhatsappOrderMessage } = require("../utils/companyWhatsappSettings");

describe("toCamelCaseName", () => {
  it("turns ALL CAPS and lowercase names into camel/title case", () => {
    assert.equal(toCamelCaseName("MUDDASSIR ASHRAFI"), "Muddassir Ashrafi");
    assert.equal(toCamelCaseName("kamran"), "Kamran");
    assert.equal(toCamelCaseName("Walkin customer"), "Walkin Customer");
    assert.equal(toCamelCaseName("  SHAKEEL  "), "Shakeel");
  });
});

describe("order message {name} casing", () => {
  it("writes the SMS customer name in camel case", () => {
    const message = buildSmsOrderMessage(
      { send_sms_on_order_message: "Dear {name}, Thank you" },
      { name: "MUDDASSIR ASHRAFI" },
    );
    assert.equal(message, "Dear Muddassir Ashrafi, Thank you");
  });

  it("writes the WhatsApp customer name in camel case", () => {
    const message = buildWhatsappOrderMessage(
      { send_whatsapp_on_order_message: "Dear {name}, Thank you" },
      { name: "MUDDASSIR ASHRAFI" },
    );
    assert.equal(message, "Dear Muddassir Ashrafi, Thank you");
  });
});
