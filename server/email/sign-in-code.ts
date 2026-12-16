import path from "node:path";

/** What people know the product as, in the e-mails it sends. */
export const PRODUCT = "Bois & Chiffons";
const HTML_PRODUCT = PRODUCT.replace("&", "&amp;");

/** Logo embedded in the message (cid:), so it shows without loading remote images. */
export const LOGO_ATTACHMENT = {
  filename: "logo.png",
  path: path.join(process.cwd(), "server/email/assets/bnc-logo.png"),
  cid: "logo",
};

// Mobile app tokens (apps/mobile/src/theme/tokens.ts). Email clients need inline styles and tables.
const ink = "#191620", inkSecondary = "#5E596B", canvas = "#F6F5F9", surface = "#FFFFFF", selection = "#EEEAFC", primary = "#5B50D6", divider = "#E8E7ED";
const font = "Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/**
 * Sign-in code email, laid out like the app's auth sheet. The code stays one unbroken digit run so Gmail can offer "Copy code". `code` is always 6 digits (no escaping needed).
 * "invite": the same email for the code that accepts an invitation on the web.
 */
export function signInCodeHtml(code: string, kind: "sign-in" | "invite" = "sign-in") {
  const invite = kind === "invite";
  const what = invite ? "invite" : "sign-in";
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light only"><title>Your ${HTML_PRODUCT} ${what} code</title></head>
<body style="margin:0;padding:0;background:${canvas};">
<div style="display:none;max-height:0;overflow:hidden;">Your ${HTML_PRODUCT} ${what} code is ${code}. It expires in 10 minutes.</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${canvas};"><tr><td align="center" style="padding:40px 16px;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:440px;">
    <tr><td style="padding:0 4px 24px;"><img src="cid:${LOGO_ATTACHMENT.cid}" width="132" height="39" alt="${HTML_PRODUCT}" style="display:block;border:0;"></td></tr>
    <tr><td style="background:${surface};border-radius:24px;padding:32px 28px;font-family:${font};">
      <h1 style="margin:0 0 8px;font-size:24px;line-height:30px;font-weight:600;letter-spacing:-0.6px;color:${ink};">Your ${what} code</h1>
      <p style="margin:0 0 24px;font-size:14px;line-height:21px;color:${inkSecondary};">Use code <strong style="color:${ink};">${code}</strong> ${invite ? `to accept your invitation to ${HTML_PRODUCT}` : "to sign in to the app"}.</p>
      <div style="background:${selection};border-radius:16px;padding:20px 12px;text-align:center;font-size:36px;line-height:44px;font-weight:600;letter-spacing:8px;color:${primary};font-variant-numeric:tabular-nums;">${code}</div>
      <p style="margin:16px 0 0;font-size:12px;line-height:18px;color:${inkSecondary};text-align:center;">Expires in 10 minutes</p>
      <hr style="border:0;border-top:1px solid ${divider};margin:28px 0 20px;">
      <p style="margin:0;font-size:12px;line-height:18px;color:${inkSecondary};">Didn't ask for this code? You can ignore this email; nobody can ${invite ? "accept the invitation" : "sign in"} without it.</p>
    </td></tr>
  </table>
</td></tr></table>
</body></html>`;
}
