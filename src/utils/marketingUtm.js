// What the "marketing" role may see of UTM results: links from social media
// (Meta / Facebook / Instagram ads and posts, YouTube...) and the links that
// person made in the UTM Builder. Never the site's other campaigns or overall
// donation totals. Used by the UTM Builder list and by UTM Analytics.
const { utmLinkModel } = require("../models/utmLink.model");
const { shortLinkModel } = require("../models/shortLink.model");

const SOCIAL_NAMES = "meta|facebook|fb|instagram|insta|ig|youtube|yt|linkedin|twitter|threads|pinterest|snapchat";
const SOCIAL_SOURCE = new RegExp(`^(${SOCIAL_NAMES})([^a-z]|$)`);
const SOCIAL_HOST = /(^|\.)(facebook\.com|instagram\.com|fb\.me|youtube\.com|linkedin\.com|t\.co|x\.com|threads\.net)$/;

/** True for a UTM { source, medium } that came from social media. */
const isSocial = (u) => {
  const source = String((u && u.source) || "").trim().toLowerCase();
  const medium = String((u && u.medium) || "").trim().toLowerCase();
  return SOCIAL_SOURCE.test(source) || /social/.test(medium) || (medium === "referral" && SOCIAL_HOST.test(source));
};

const escapeRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const exactly = (v) => (v ? new RegExp(`^\\s*${escapeRx(v)}\\s*$`, "i") : { $in: [null, ""] });

/** A donations $match condition: social-media UTMs, or the source/medium/campaign of a link this user made. */
async function marketingDonationMatch(userId) {
  const [saved, shorts] = await Promise.all([
    utmLinkModel.find({ createdBy: userId }).select("source medium campaign").lean(),
    shortLinkModel.find({ createdBy: userId }).select("path").lean(),
  ]);
  const own = new Map();
  const add = (o) => {
    if (!o.source || !o.campaign) return;
    const v = { source: String(o.source).trim(), medium: String(o.medium || "").trim(), campaign: String(o.campaign).trim() };
    own.set(`${v.source}|${v.medium}|${v.campaign}`.toLowerCase(), v);
  };
  saved.forEach(add);
  for (const s of shorts) {
    try {
      const q = new URL(s.path, "https://site.invalid").searchParams;
      add({ source: q.get("utm_source"), medium: q.get("utm_medium"), campaign: q.get("utm_campaign") });
    } catch {}
  }
  const clauses = [
      { "utm.source": new RegExp(`^\\s*(${SOCIAL_NAMES})([^a-z]|$)`, "i") },
      { "utm.medium": /social/i },
      { "utm.medium": /^\s*referral\s*$/i, "utm.source": /(^|\.)(facebook\.com|instagram\.com|fb\.me|youtube\.com|linkedin\.com|t\.co|x\.com|threads\.net)\s*$/i },
      ...[...own.values()].map((o) => ({ "utm.source": exactly(o.source), "utm.medium": exactly(o.medium), "utm.campaign": exactly(o.campaign) })),
  ];
  // A donation credited to a campaign (utmCredit) is matched on that campaign too.
  const credited = clauses.map((c) => Object.fromEntries(Object.entries(c).map(([k, v]) => [k.replace(/^utm\./, "utmCredit."), v])));
  return { $or: [...clauses, ...credited] };
}

module.exports = { isSocial, marketingDonationMatch };
