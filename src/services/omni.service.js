// Omni Suite (omniosuite.com) WhatsApp API - the sender the site moved to from Flaxxa and Gupshup.
//
//   OMNIO_API_KEY   secret key (Developer > API keys). While it is set, every WhatsApp message goes through Omni.
//   WA_PROVIDER     set to "flaxxa" or "gupshup" to put the old route back without a deploy.
//   OMNIO_FROM      optional: which connected number to send from (default: the project's).
//
// A template is addressed by its Omni slug: the Meta name with dots for underscores (common_donation_success_reciept ->
// common.donation.success.reciept). Variables go as an array in order; a media header as { url } or { id }.

const OMNIO_BASE = () => (process.env.OMNIO_BASE_URL || "https://omniosuite.com/api/v1").replace(/\/+$/, "");
const omniOn = () => Boolean(process.env.OMNIO_API_KEY) && !["flaxxa", "gupshup"].includes(String(process.env.WA_PROVIDER || "").toLowerCase());
const slugOf = (name) => String(name).trim().replace(/_/g, ".");
const auth = () => ({ Authorization: `Bearer ${process.env.OMNIO_API_KEY}`, Accept: "application/json" });

function failure(response, data, what) {
  const e = data && data.error;
  const detail = (e && (e.message || e.code)) || (data && data.message) || `HTTP ${response.status}`;
  const err = new Error(`Omni rejected ${what} (HTTP ${response.status}): ${detail}`);
  err.response = data;
  err.status = response.status;
  // A server error or a timeout is the provider failing, not this message being refused.
  if (response.status >= 500) err.providerUnreachable = true;
  return err;
}

/** POST /whatsapp/messages. Resolves { messageId (the WhatsApp id), omniId, raw }; throws with Omni's own reason. */
async function omniSend(payload, what = "the message") {
  const body = { ...payload };
  if (process.env.OMNIO_FROM) body.from = process.env.OMNIO_FROM;
  let response;
  try {
    response = await fetch(`${OMNIO_BASE()}/whatsapp/messages`, {
      method: "POST",
      headers: { ...auth(), "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Number(process.env.WAPI_TIMEOUT_MS || 30000)),
    });
  } catch (e) {
    const err = new Error(`Omni unreachable: ${e && e.name === "TimeoutError" ? "timed out" : (e && e.message) || e}`);
    err.providerUnreachable = true;
    throw err;
  }
  const data = await response.json().catch(() => null);
  const d = data && data.data;
  if (!response.ok || !d || !d.id) throw failure(response, data, what);
  const messageId = String(d.provider_message_id || d.id);
  return { messageId, omniId: String(d.id), message_wamid: messageId, raw: data };
}

async function omniSendTemplate({ phone, name, variables, headerMedia, buttons }) {
  const template = { name: slugOf(name) };
  if (variables && variables.length) template.variables = variables.map(String);
  if (headerMedia) template.header = { media: headerMedia };
  if (buttons && buttons.length) template.buttons = buttons;
  return omniSend({ to: `+${phone}`, type: "template", template }, `template ${template.name} -> ${phone}`);
}

/** Upload a file once; Omni answers a reusable id (own Meta number) or a hosted link. Resolves { id } or { url }. */
async function omniUpload(buffer, filename, contentType) {
  const form = new FormData();
  if (process.env.OMNIO_FROM) form.append("from", process.env.OMNIO_FROM);
  form.append("file", new Blob([buffer], { type: contentType }), filename);
  const response = await fetch(`${OMNIO_BASE()}/whatsapp/media`, { method: "POST", headers: auth(), body: form, signal: AbortSignal.timeout(60000) });
  const data = await response.json().catch(() => null);
  const d = data && data.data;
  if (!response.ok || !d || !(d.id || d.url || d.link)) throw failure(response, data, "the media upload");
  return d.id ? { id: String(d.id) } : { url: String(d.url || d.link) };
}

module.exports = { omniOn, omniSend, omniSendTemplate, omniUpload, slugOf };
