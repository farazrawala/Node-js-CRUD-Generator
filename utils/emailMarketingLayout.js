/**
 * Email Marketing layout: wraps a campaign/template body in a branded card
 * (centered logo, white 600px card, muted footer). The POS preview
 * (ai-pos src/features/emailMarketing/emailMarketingLayout.js) builds the same
 * markup, so keep both files in step.
 *
 * Bodies may be HTML or plain text. Plain text is escaped, blank lines become
 * paragraphs, single newlines <br>, URLs links, and a line "Complete My Order"
 * (optionally in [] or {}) a centered button to {checkout_url}.
 */
const { getPublicAssetBaseUrl, normalizePublicUploadUrl } = require("./basePath");

const HTML_TAG = /<(p|br|div|table|tbody|tr|td|a|h[1-6]|ul|ol|li|span|img|strong|b|em|i|u|section|center|hr|blockquote)\b[^>]*>/i;
const BUTTON_LINE = /^\s*[[{]?\s*(complete my order)\s*[\]}]?\s*$/i;
// "[Label](https://…)" alone on a line → button; inside text → link with that label.
const LINK_BUTTON_LINE = /^\s*\[([^\]\n]+)\]\(\s*([^)\s]*)\s*\)\s*$/;
const LINK_OR_URL = /\[([^\]\n]+)\]\((https?:\/\/[^\s)<>"]+)\)|\bhttps?:\/\/[^\s<>"']+[^\s<>"'.,;:!?)\]]/gi;
const LINK_STYLE = "color:#2563eb;";

function escapeHtml(text) {
  return String(text ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function isHtmlBody(body) {
  return HTML_TAG.test(String(body ?? ""));
}

/** Upload path ("uploads/x.png", { url }) → absolute URL; "" when unusable. */
function absoluteAssetUrl(raw, req = null) {
  let value = raw && typeof raw === "object" ? raw.url || raw.path || "" : raw;
  value = String(value ?? "").trim();
  if (!value || /\[object\s/i.test(value)) return "";
  if (/^https?:\/\//i.test(value)) return normalizePublicUploadUrl(value);
  if (value.startsWith("//")) return `https:${value}`;
  return `${getPublicAssetBaseUrl(req)}/${value.replace(/^\/+/, "")}`;
}

function buttonHtml(label, href) {
  const link = href ? ` href="${href}"` : "";
  return (
    '<table role="presentation" cellpadding="0" cellspacing="0" border="0" align="center" style="margin:24px auto;">' +
    '<tr><td align="center" bgcolor="#111827" style="border-radius:6px;">' +
    `<a${link} target="_blank" style="display:inline-block;padding:12px 28px;font-size:16px;font-weight:600;color:#ffffff;text-decoration:none;border-radius:6px;">${label}</a>` +
    "</td></tr></table>"
  );
}

/**
 * Plain text → HTML. `fill(escapedText)` fills placeholders (values escaped);
 * `checkoutUrl` is the escaped button link ("" = button without link).
 */
function textToHtml(text, { fill = (s) => s, checkoutUrl = "" } = {}) {
  const blocks = String(text ?? "")
    .replace(/\r\n?/g, "\n")
    .split(/\n\s*\n/)
    .map((b) => b.replace(/^\n+|\n+$/g, ""))
    .filter((b) => b.trim());
  return blocks
    .map((block) => {
      const lines = block.split("\n");
      const out = [];
      let para = [];
      const flush = () => {
        if (para.length) out.push(`<p style="margin:0 0 16px;">${para.join("<br>")}</p>`);
        para = [];
      };
      for (const line of lines) {
        const m = line.match(BUTTON_LINE);
        if (m) {
          flush();
          out.push(buttonHtml(escapeHtml(m[1].replace(/\b\w/g, (c) => c.toUpperCase())), checkoutUrl));
          continue;
        }
        const filled = fill(escapeHtml(line));
        const btn = filled.match(LINK_BUTTON_LINE);
        if (btn) {
          flush();
          out.push(buttonHtml(btn[1].trim(), /^https?:\/\//i.test(btn[2]) ? btn[2] : ""));
          continue;
        }
        para.push(
          filled.replace(LINK_OR_URL, (match, label, href) =>
            label
              ? `<a href="${href}" target="_blank" style="${LINK_STYLE}">${label}</a>`
              : `<a href="${match}" target="_blank" style="${LINK_STYLE}">${match}</a>`,
          ),
        );
      }
      flush();
      return out.join("");
    })
    .join("\n");
}

/**
 * Full email document. `bodyHtml` is ready HTML (filled + sanitized).
 * `subject` is shown in the card only when `showSubject` (POS preview).
 */
function wrapEmailHtml({ logoUrl = "", storeName = "", subject = "", bodyHtml = "", footer, showSubject = false } = {}) {
  const name = escapeHtml(storeName);
  const brand = logoUrl
    ? `<img src="${escapeHtml(logoUrl)}" alt="${name}" width="160" style="display:block;margin:0 auto;max-width:180px;max-height:64px;width:auto;height:auto;border:0;object-fit:contain;">`
    : `<div style="font-size:22px;font-weight:700;letter-spacing:.5px;color:#111827;">${name}</div>`;
  const footerText =
    footer !== undefined ? escapeHtml(footer) : storeName ? `You received this because you shopped at ${name}.` : "";
  const subjectBlock = showSubject
    ? `<tr><td style="padding:16px 24px 0;"><div style="font-size:12px;color:#6b7280;">Subject</div><div style="font-size:16px;font-weight:700;color:#111827;">${escapeHtml(subject)}</div></td></tr>`
    : "";
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;padding:0;background:#f4f5f7;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#f4f5f7;padding:20px 12px;">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:600px;background:#ffffff;border-radius:8px;box-shadow:0 1px 4px rgba(0,0,0,.08);font-family:-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;">
<tr><td align="center" style="padding:24px 24px 16px;border-bottom:1px solid #e5e7eb;">${brand}</td></tr>
${subjectBlock}
<tr><td style="padding:24px;font-size:16px;line-height:1.6;color:#222222;text-align:left;">${bodyHtml}</td></tr>
</table>
${footerText ? `<div style="max-width:600px;padding:16px 12px;font-family:Arial,sans-serif;font-size:12px;color:#9ca3af;text-align:center;">${footerText}</div>` : ""}
</td></tr></table>
</body></html>`;
}

module.exports = { absoluteAssetUrl, escapeHtml, isHtmlBody, textToHtml, wrapEmailHtml };
