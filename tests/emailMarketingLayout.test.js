const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { renderEmail, placeholderValues } = require("../utils/emailMarketingRules");
const { absoluteAssetUrl } = require("../utils/emailMarketingLayout");

describe("email marketing layout", () => {
  const values = placeholderValues(
    { customerName: "Ali <b>", orderTotal: 4248, storeName: "Store A", checkoutUrl: "https://s.example/c?a=1&b=2" },
    "Acme",
  );

  it("turns a plain-text body into paragraphs, a button and a branded card", () => {
    const out = renderEmail(
      { subject: "Hi {customer_name}", html: "Hi {{customer_name}},\n\nOrder Total: {order_total}\n\n[Complete My Order]\n\nThanks,\nStore A", text: "" },
      values,
      { branding: { logoUrl: "https://cdn.example/logo.png", storeName: "Store A" } },
    );
    assert.match(out.html, /<img src="https:\/\/cdn.example\/logo.png" alt="Store A"/);
    assert.match(out.html, /<p style="margin:0 0 16px;">Hi Ali &lt;b&gt;,<\/p>/);
    assert.match(out.html, /Order Total: 4,248/);
    assert.match(out.html, /<a href="https:\/\/s.example\/c\?a=1&amp;b=2"[^>]*>Complete My Order<\/a>/);
    assert.match(out.html, /Thanks,<br>Store A/);
    assert.match(out.html, /You received this because you shopped at Store A\./);
    assert.ok(!out.html.includes("Subject</div>"), "subject block is preview-only");
    assert.match(out.text, /^Hi Ali <b>,/);
  });

  it("keeps an HTML body as HTML and falls back to a name wordmark without a logo", () => {
    const out = renderEmail({ subject: "S", html: "<p>Hi {customer_name}</p>", text: "" }, values, {
      branding: { logoUrl: "", storeName: "Store A" },
    });
    assert.match(out.html, /<p>Hi Ali &lt;b&gt;<\/p>/);
    assert.match(out.html, /font-weight:700;letter-spacing:.5px;color:#111827;">Store A<\/div>/);
  });

  it("is unchanged without branding", () => {
    assert.equal(renderEmail({ subject: "S", html: "<p>{customer_name}</p>" }, values).html, "<p>Ali &lt;b&gt;</p>");
  });

  it("makes upload paths absolute", () => {
    assert.match(absoluteAssetUrl("uploads/logo.png"), /^https?:\/\/.+\/uploads\/logo\.png$/);
    assert.equal(absoluteAssetUrl("https://x.example/a.png"), "https://x.example/a.png");
    assert.equal(absoluteAssetUrl(""), "");
  });
});
