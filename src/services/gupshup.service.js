// src/services/gupshup.service.js
//
// Gupshup WhatsApp sender for the pending-transaction reminder.
//
// WHY THIS EXISTS
// Flaxxa's API cannot supply a value for a template's dynamic URL button
// ({{1}} at the end of the button link) — verified exhaustively against the
// live API; every send of such a template comes back with a null wamid and
// Meta's "(#131008) Required parameter is missing". Gupshup does support it,
// so the pending reminder can be sent from the Gupshup number instead and
// keep its per-seva "Transaction Link" button.
//
// GUPSHUP API CONTRACT (self-serve / non-partner)
//   POST https://api.gupshup.io/wa/api/v1/template/msg
//   Header: apikey: <GUPSHUP_API_KEY>          (NOT a bearer token)
//   Content-Type: application/x-www-form-urlencoded
//   Fields:
//     channel      = "whatsapp"
//     source       = sender number, bare digits, no "+"
//     destination  = recipient, bare digits, no "+"
//     src.name     = the Gupshup app name
//     template     = {"id":"<template uuid>","params":[...]}   (JSON string)
//     message      = {"type":"image","image":{"link":"..."}}   (JSON string, media header only)
//
//   * `params` is POSITIONAL: params[0] fills {{1}}, params[1] fills {{2}}, …
//   * A dynamic URL button's value is appended to the END of that same array,
//     after the last body variable. Gupshup's own CTA example does exactly
//     this: params: ["John", "docs/bot-platform/guide/whatsapp-api-documentation"].
//   * The media header is NOT part of `params` — it goes in the separate
//     `message` field. Putting it in params inflates the count and Gupshup
//     rejects the send.
//   * Unlike Flaxxa, the header image IS fetched from a link — but Meta only
//     accepts image/jpeg and image/png, and the seva banners in R2 are .webp,
//     so resolveJpegHeaderUrl() below converts and re-hosts them once.
//
// Success looks like {"status":"submitted","messageId":"..."} — anything else
// (or a missing messageId) is treated as a failure and throws, deliberately:
// the Flaxxa integration silently marked donations as reminded for messages
// that Meta had rejected, and that must not happen again here.

const crypto = require("crypto");
const { buildPendingFields } = require("./pendingMessage.util");
const { normalizePhone } = require("./whatsapp.service");

const GUPSHUP_TEMPLATE_URL = "https://api.gupshup.io/wa/api/v1/template/msg";

// The Gupshup sender is a different WhatsApp number from the Flaxxa one.
const SOURCE_NUMBER = process.env.GUPSHUP_SOURCE_NUMBER || "917075176108";

// Approved-on-Gupshup pending-transaction template.
//   name           pending_transaction_hkm
//   type           MEDIA (image header) / UTILITY / language En
//   Gupshup UUID   f12a709c-bc1f-429b-84d5-1262bc01a73c   <- what this API wants
//   Facebook id    3598241980329839                       <- Meta's own id, not used here
//   body           {{1}} name, {{2}} amount, {{3}} seva (with its campaign in
//                  brackets on festival pages), {{4}} allocation sentence
//   button         Visit Website "Transaction Link" -> https://www.harekrishnavizag.org/{{1}}
//
// The button's {{1}} is numbered independently of the body's variables; in the
// wire format it is simply the 5th and last entry of the params array.
const PENDING_TEMPLATE_ID = () =>
  process.env.GUPSHUP_PENDING_TEMPLATE_ID || "f12a709c-bc1f-429b-84d5-1262bc01a73c";

// Header image used when a seva banner cannot be converted to JPEG (R2
// unreachable or unconfigured). This is the PNG uploaded as the template's own
// approved sample, already hosted by Gupshup — Meta accepts it, so a reminder
// still goes out with a generic banner instead of failing outright.
const FALLBACK_HEADER_IMAGE =
  process.env.GUPSHUP_FALLBACK_HEADER_IMAGE ||
  "https://fss.gupshup.io/0/public/0/0/gupshup/917075176108/a295be41-efdc-4a25-8e3b-94188f18781e/1787982596334_ChatGPT%20Image%20Aug%2018%2C%202026%2C%2005_47_34%20PM.png";

// Set to "false" if the approved template's button URL turns out to be static
// after all — then no trailing param is appended.
const SEND_BUTTON_PARAM = () => String(process.env.GUPSHUP_PENDING_BUTTON_PARAM || "true") !== "false";

// Omni Suite replaced Gupshup as the sender. While OMNIO_API_KEY is set every message below goes through Omni's
// WhatsApp API (the same Meta-approved templates, by name); WA_PROVIDER=gupshup puts the old route back.
const { omniOn, omniSendTemplate: omniSend2, omniUpload } = require("./omni.service");

// Meta often cannot pull a header picture from someone else's host ("Media upload error" - the old Gupshup-hosted default
// banner is one), so the picture goes up to Omni once and is reused. Cached per URL; if the upload itself fails the plain
// link is used.
const OMNI_MEDIA_CACHE = new Map();
async function omniHeaderMedia(url) {
  if (!url) return undefined;
  if (OMNI_MEDIA_CACHE.has(url)) return OMNI_MEDIA_CACHE.get(url);
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(20000) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    let bytes = Buffer.from(await res.arrayBuffer());
    // Meta takes a header picture most reliably as a modest JPEG (the big default PNG banner was refused as a
    // "Media upload error"), so every picture is sent as one.
    try {
      bytes = await require("sharp")(bytes).rotate().resize({ width: 1600, withoutEnlargement: true }).flatten({ background: "#ffffff" }).jpeg({ quality: 85, progressive: false }).toBuffer();
    } catch { /* keep the original bytes */ }
    const media = await omniUpload(bytes, "header.jpg", "image/jpeg");
    OMNI_MEDIA_CACHE.set(url, media);
    return media;
  } catch (e) {
    console.warn("[whatsapp] could not upload the header picture to Omni, using its link:", String((e && e.message) || e).slice(0, 120));
    return { url };
  }
}
const OMNIO_PENDING_TEMPLATE = () => process.env.OMNIO_PENDING_TEMPLATE || "pending.seva.notice";
const OMNIO_RECEIPT_TEMPLATE = () => process.env.OMNIO_RECEIPT_TEMPLATE || "common.donation.success.reciept";
const sendOmniTemplate = ({ phone, name, variables, headerMedia, buttons }) => omniSend2({ phone: normalizePhone(phone), name, variables, headerMedia, buttons });

const gupshupKeysSet = () => Boolean(process.env.GUPSHUP_API_KEY && process.env.GUPSHUP_APP_NAME);
/** If Omni refuses a send (wallet empty, outage ...) and Gupshup is still set up, the message goes by Gupshup instead. */
function omniFailedFallBack(e, what) {
  if (!gupshupKeysSet()) return false;
  console.warn(`[whatsapp] Omni failed for ${what}, sending by Gupshup instead: ${String(e && e.message).slice(0, 200)}`);
  return true;
}

const isGupshupConfigured = () =>
  omniOn() || Boolean(process.env.GUPSHUP_API_KEY && process.env.GUPSHUP_APP_NAME && PENDING_TEMPLATE_ID());

// Approved-on-Gupshup donation-receipt template — the replacement for the
// Flaxxa `common_donation_success_reciept` send, which started failing once
// the Flaxxa number hit its spam/quality limit.
//
//   name           common_donation_success_reciept_hkmv
//   Gupshup UUID   1c953ac3-3856-4b9d-b4ab-f52f98ba2564   <- what this API wants
//   Facebook id    1072589332027795                       <- Meta's own id, not used here
//   type           DOCUMENT header / UTILITY / language En / POSITIONAL params
//   body           {{1}} donor name, {{2}} amount (bare number — the template
//                  already prints "₹" and "/-"), {{3}} seva / purpose
//   buttons        none
//
// Verified against GET https://api.gupshup.io/wa/app/<appId>/template:
// status APPROVED, templateType DOCUMENT, no footer, no buttons.
const RECEIPT_TEMPLATE_ID = () =>
  process.env.GUPSHUP_RECEIPT_TEMPLATE_ID || "1c953ac3-3856-4b9d-b4ab-f52f98ba2564";

const isGupshupReceiptConfigured = () =>
  omniOn() || Boolean(process.env.GUPSHUP_API_KEY && process.env.GUPSHUP_APP_NAME && RECEIPT_TEMPLATE_ID());

// ---------------------------------------------------------------------------
// Header image: Meta accepts only image/jpeg and image/png from the link, and
// the seva banners are .webp. Convert once, re-host on R2 under a key derived
// from the source URL, and reuse it forever after. A HEAD request to the
// public URL avoids re-uploading on every process restart.
// ---------------------------------------------------------------------------

const JPEG_URL_CACHE = new Map();

function isMetaSafeImageUrl(url) {
  return /\.(jpe?g|png)(\?|#|$)/i.test(String(url || ""));
}

async function resolveJpegHeaderUrl(sourceUrl) {
  if (!sourceUrl) return null;
  if (isMetaSafeImageUrl(sourceUrl)) return sourceUrl;
  if (JPEG_URL_CACHE.has(sourceUrl)) return JPEG_URL_CACHE.get(sourceUrl);

  const publicBase = (process.env.R2_PUBLIC_URL || "").replace(/\/+$/, "");
  const hash = crypto.createHash("sha1").update(sourceUrl).digest("hex").slice(0, 16);
  const key = `whatsapp-headers/${hash}.jpg`;

  // Already converted on a previous run?
  if (publicBase) {
    const candidate = `${publicBase}/${key}`;
    try {
      const head = await fetch(candidate, { method: "HEAD" });
      if (head.ok) {
        JPEG_URL_CACHE.set(sourceUrl, candidate);
        return candidate;
      }
    } catch {
      /* fall through to convert + upload */
    }
  }

  try {
    const res = await fetch(sourceUrl);
    if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${sourceUrl}`);
    const input = Buffer.from(await res.arrayBuffer());

    const sharp = require("sharp");
    const jpeg = await sharp(input)
      .rotate()
      .resize({ width: 1600, withoutEnlargement: true })
      .jpeg({ quality: 80, mozjpeg: true })
      .toBuffer();

    const { PutObjectCommand } = require("@aws-sdk/client-s3");
    const { r2Client, bucketName } = require("../config/R2.config");
    await r2Client.send(
      new PutObjectCommand({
        Bucket: bucketName,
        Key: key,
        Body: jpeg,
        ContentType: "image/jpeg",
        CacheControl: "public, max-age=31536000, immutable",
      })
    );

    const finalUrl = `${publicBase}/${key}`;
    JPEG_URL_CACHE.set(sourceUrl, finalUrl);
    return finalUrl;
  } catch (err) {
    // Don't take the whole reminder down over a banner, and don't hand Gupshup
    // a .webp either — it rejects those outright, so the donor would get
    // nothing at all. Fall back to the template's own approved sample image
    // (a PNG that Gupshup already hosts): a generic banner beats no message.
    console.warn(
      "[Gupshup] Could not convert header image to JPEG, falling back to the default banner:",
      err && err.message ? err.message : err
    );
    return FALLBACK_HEADER_IMAGE;
  }
}

// ---------------------------------------------------------------------------

/**
 * Low-level Gupshup template send.
 *
 * @param {object} input
 * @param {string} input.phone - recipient, any format
 * @param {string} input.templateId - approved template UUID from the Gupshup console
 * @param {string[]} input.params - positional variables ({{1}}…) plus, last,
 *   the dynamic URL button's value if the template has one
 * @param {string} [input.headerImageUrl] - public jpeg/png URL for an IMAGE header
 * @param {object} [input.media] - pre-built `message` payload for any other
 *   header type, e.g. { type: "document", document: { link, filename } }.
 *   Takes precedence over headerImageUrl when both are given.
 */
async function sendGupshupTemplate({ phone, templateId, params, headerImageUrl, media }) {
  const apiKey = process.env.GUPSHUP_API_KEY;
  const appName = process.env.GUPSHUP_APP_NAME;
  if (!apiKey) throw new Error("GUPSHUP_API_KEY is not set");
  if (!appName) throw new Error("GUPSHUP_APP_NAME is not set");
  if (!templateId) throw new Error("No Gupshup template id supplied (set GUPSHUP_PENDING_TEMPLATE_ID)");

  const destination = normalizePhone(phone);
  if (!destination) throw new Error("Invalid or missing phone number");

  const form = new URLSearchParams();
  form.append("channel", "whatsapp");
  form.append("source", String(SOURCE_NUMBER).replace(/\D/g, ""));
  form.append("destination", destination);
  form.append("src.name", appName);
  form.append("template", JSON.stringify({ id: templateId, params }));
  if (media) {
    form.append("message", JSON.stringify(media));
  } else if (headerImageUrl) {
    form.append("message", JSON.stringify({ type: "image", image: { link: headerImageUrl } }));
  }

  const response = await fetch(GUPSHUP_TEMPLATE_URL, {
    method: "POST",
    headers: { apikey: apiKey, "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });

  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = null;
  }

  const submitted = data && (data.status === "submitted" || Boolean(data.messageId));
  if (!response.ok || !submitted) {
    const detail =
      (data && (data.message || data.reason)) ||
      (data && data.payload && data.payload.payload && (data.payload.payload.detail || data.payload.payload.object)) ||
      text.slice(0, 400) ||
      `HTTP ${response.status}`;
    const err = new Error(
      `Gupshup rejected the send (HTTP ${response.status}) for template ${templateId} -> ${destination}: ${detail}`
    );
    err.response = data || text;
    err.sentParams = params;
    throw err;
  }

  return { messageId: data.messageId || "", raw: data };
}

/**
 * Tells DRM what wording went out, so the chat there can show it (Gupshup's
 * own events carry no message text). Fire-and-forget; a no-op unless the DRM
 * env vars are set. The receipt PDF link is deliberately NOT sent.
 */
function reportToDrm({ phone, messageId, kind, label, text }) {
  const base = process.env.DRM_WA_WEBHOOK_URL;
  const secret = process.env.DRM_WA_WEBHOOK_SECRET;
  if (!base || !secret || !messageId) return;
  const url = base.replace(/\/+$/, "").replace(/\/gupshup$/, "") + "/gupshup-sent";
  try {
    require("axios")
      .post(
        url,
        { phone, message_id: messageId, kind, label, text, sent_at: new Date().toISOString() },
        { headers: { "x-webhook-secret": secret }, timeout: 8000 }
      )
      .catch((e) => console.warn("[gupshup] could not report to DRM:", e.message));
  } catch (e) {
    console.warn("[gupshup] could not report to DRM:", e.message);
  }
}

/**
 * Sends the pending-transaction reminder through Gupshup, with the per-seva
 * link filled into the template's dynamic URL button.
 *
 * Signature matches sendPendingWhatsapp() in whatsapp.service.js so the two
 * providers are interchangeable from the reminder job's point of view.
 */
async function sendPendingWhatsappViaGupshup(phone, donorName, amount, sevaName, options = {}) {
  const { linkSuffix, linkQuery, sourcePage, sevaImage, campaignLabel } = options;

  const fields = buildPendingFields({
    donorName,
    amount,
    sevaName,
    campaignLabel,
    linkSuffix: linkSuffix || sourcePage,
    linkQuery,
    // Gupshup fills the button, so the body sentence stays clean.
    includeLinkInBody: false,
  });

  const params = [fields.name, fields.amount, fields.seva, fields.allocation];
  if (SEND_BUTTON_PARAM()) params.push(fields.suffix);

  const headerImageUrl = await resolveJpegHeaderUrl(sevaImage);

  if (omniOn()) {
    // Body {{1}}-{{4}}; the transaction link is the URL button's per-send part.
    try {
      return await sendOmniTemplate({
        phone,
        name: OMNIO_PENDING_TEMPLATE(),
        variables: [fields.name, fields.amount, fields.seva, fields.allocation],
        // This template needs a picture; with none for the seva, the default banner goes.
        headerMedia: await omniHeaderMedia(headerImageUrl || FALLBACK_HEADER_IMAGE),
        buttons: SEND_BUTTON_PARAM() ? [{ ref: "Transaction Link", url_suffix: fields.suffix }] : undefined,
      }); // DRM hears about it from Omni's own delivery events
    } catch (e) {
      if (!omniFailedFallBack(e, "pending reminder")) throw e;
    }
  }

  const result = await sendGupshupTemplate({
    phone,
    templateId: PENDING_TEMPLATE_ID(),
    params,
    headerImageUrl,
  });
  reportToDrm({
    phone,
    messageId: result.messageId,
    kind: "pending",
    label: "Pending-payment reminder",
    text: `Pending-payment reminder for ${donorName}: Rs ${amount} for ${sevaName} is still waiting.`,
  });
  return result;
}

// ---------------------------------------------------------------------------
// Donation receipt (PDF) via Gupshup
//
// KEY DIFFERENCE FROM FLAXXA: Flaxxa took the receipt as binary multipart
// (header_attachment). Gupshup's template API takes only a LINK — the PDF must
// be publicly fetchable by Meta at send time. So the generated receipt is
// uploaded to the same R2 bucket the site already uses for media, and that
// public URL is handed to Gupshup.
//
// The object key is derived from the donation id plus a salt, so it is
// deterministic (a resend overwrites rather than piling up copies) but not
// guessable by incrementing an id — receipts carry the donor's address/PAN.
// Set RECEIPT_URL_SALT in Railway to something private; if it is unset the
// key falls back to a plain hash of the id, which still isn't enumerable.
//
// Meta caches the document on its own CDN once fetched, so the R2 object is
// only strictly needed for a few seconds. It is kept because the admin
// "download receipt" path benefits from it; add an R2 lifecycle rule on the
// `receipts/` prefix if you'd rather they expire.
// ---------------------------------------------------------------------------

async function uploadReceiptPdf(pdfBytes, donationId) {
  const publicBase = (process.env.R2_PUBLIC_URL || "").replace(/\/+$/, "");
  if (!publicBase) {
    throw new Error(
      "R2_PUBLIC_URL is not set — Gupshup can only attach a receipt from a public link, " +
        "so the PDF cannot be delivered. Set R2_PUBLIC_URL (and the R2_* credentials) in Railway."
    );
  }

  const salt = process.env.RECEIPT_URL_SALT || "hkmv-receipt";
  const hash = crypto.createHash("sha256").update(`${salt}:${donationId}`).digest("hex").slice(0, 24);
  const key = `receipts/${hash}.pdf`;

  const { PutObjectCommand } = require("@aws-sdk/client-s3");
  const { r2Client, bucketName } = require("../config/R2.config");
  await r2Client.send(
    new PutObjectCommand({
      Bucket: bucketName,
      Key: key,
      Body: Buffer.from(pdfBytes),
      ContentType: "application/pdf",
      // Short cache: a resend after a corrected receipt must not serve the
      // stale PDF to Meta from an edge cache.
      CacheControl: "public, max-age=300",
    })
  );

  return `${publicBase}/${key}`;
}

/**
 * Sends the donation receipt (approved template + PDF document header)
 * through Gupshup.
 *
 * @param {object} input
 * @param {string} input.phone      - donor mobile, any format
 * @param {string} input.donorName  - {{1}}
 * @param {string} input.amountText - {{2}}, bare number e.g. "2,500"
 *                                    (the template supplies "₹" and "/-")
 * @param {string} input.sevaName   - {{3}}
 * @param {Uint8Array|Buffer} input.pdfBytes - the generated receipt
 * @param {string} input.filename   - filename the donor sees in WhatsApp
 * @param {string} input.donationId - used to derive the R2 object key
 * @param {boolean} [input.gupshupOnly] - skip Omni and send straight from the Gupshup number
 */
async function sendReceiptWhatsappViaGupshup({
  phone,
  donorName,
  amountText,
  sevaName,
  pdfBytes,
  filename,
  donationId,
  gupshupOnly = false,
}) {
  const link = await uploadReceiptPdf(pdfBytes, donationId);

  // gupshupOnly: the fallback after Omni's number failed - going back to Omni would fail the same way.
  if (omniOn() && !gupshupOnly) {
    try {
      return await sendOmniTemplate({
        phone,
        name: OMNIO_RECEIPT_TEMPLATE(),
        variables: [donorName, amountText, sevaName],
        headerMedia: { url: link, filename: filename || "Donation_Receipt.pdf" },
      });
    } catch (e) {
      if (!omniFailedFallBack(e, "receipt")) throw e;
    }
  }

  const result = await sendGupshupTemplate({
    phone,
    templateId: RECEIPT_TEMPLATE_ID(),
    params: [donorName, amountText, sevaName],
    media: {
      type: "document",
      document: { link, filename: filename || "Donation_Receipt.pdf" },
    },
  });
  reportToDrm({
    phone,
    messageId: result.messageId,
    kind: "receipt",
    label: "Donation receipt",
    text: `Donation receipt for Rs ${amountText} - ${sevaName}, sent to ${donorName} (PDF: ${filename || "Donation_Receipt.pdf"}).`,
  });
  return result;
}

module.exports = {
  isGupshupConfigured,
  isGupshupReceiptConfigured,
  getPendingTemplateId: PENDING_TEMPLATE_ID,
  getReceiptTemplateId: RECEIPT_TEMPLATE_ID,
  sendGupshupTemplate,
  sendOmniTemplate,
  omniOn,
  sendPendingWhatsappViaGupshup,
  sendReceiptWhatsappViaGupshup,
  uploadReceiptPdf,
  resolveJpegHeaderUrl,
  GUPSHUP_TEMPLATE_URL,
  FALLBACK_HEADER_IMAGE,
};
