const { donationModel } = require("../models/donation.model");

// A caller (DRM) often sends a donor a link of their own after the donor's first
// try came from a campaign (an ad, a post, a broadcast) and failed. When that
// donor then pays through the caller's link, the donation is credited to the
// campaign that brought them in. The donation's own `utm` is NEVER changed:
// DRM reads it to credit the caller. The campaign goes in `utmCredit`, and the
// UTM reports (UTM Builder list, UTM Analytics) read it ahead of `utm`.
//
// Only a caller link is moved (utm_source=call). A donation paid on a main
// campaign link stays on it, and a donation with no UTM stays direct.

const WINDOW_DAYS = Number(process.env.UTM_CREDIT_WINDOW_DAYS || 30);
const DONATIONS_DOMAIN_PATTERN = /^donations(\/|$)/;

const isCallerUtm = (u) => /^call$/i.test(String((u && u.source) || "").trim());
// A real campaign link: has a source and a campaign, and is not a caller link,
// "direct", the site's own pages, or the website's automatic "none" medium.
const isMainUtm = (u) =>
  !!u &&
  !!String(u.source || "").trim() &&
  !!String(u.campaign || "").trim() &&
  !isCallerUtm(u) &&
  !/^direct$/i.test(String(u.source).trim()) &&
  !/harekrishnavizag|iskconvizag/i.test(String(u.source)) &&
  !/^none$/i.test(String(u.medium || "").trim());

const last10 = (m) => String(m || "").replace(/\D/g, "").slice(-10);
const inDonationsDomain = (d) => DONATIONS_DOMAIN_PATTERN.test(String(d.sourcePage || ""));

/** The earlier failed/pending attempt whose campaign should get this donation, or null. */
async function findCreditSource(donation) {
  const mobile = last10(donation.donorMobile);
  if (mobile.length !== 10) return null;
  const since = new Date(new Date(donation.createdAt).getTime() - WINDOW_DAYS * 86400000);
  const earlier = await donationModel
    .find({
      _id: { $ne: donation._id },
      donorMobile: new RegExp(`${mobile}$`),
      status: { $ne: "completed" },
      createdAt: { $gte: since, $lt: donation.createdAt },
      "utm.source": { $nin: [null, ""] },
    })
    .sort({ createdAt: 1 })
    .select("utm sourcePage createdAt")
    .lean();
  return earlier.find((p) => isMainUtm(p.utm) && inDonationsDomain(p) === inDonationsDomain(donation)) || null;
}

/**
 * Credits a completed donation to the campaign of the donor's earlier failed
 * attempt, when the donation itself was paid through a caller link.
 * Returns { credited, from? }. Safe to call more than once; never throws.
 */
async function creditEarlierUtm(donationOrId, { fix = true } = {}) {
  try {
    const donation = donationOrId && donationOrId._id ? donationOrId : await donationModel.findById(donationOrId).lean();
    if (!donation || donation.status !== "completed" || donation.isRecurring) return { credited: false };
    if (donation.utmCredit && donation.utmCredit.source) return { credited: false, reason: "already_credited" };
    if (!isCallerUtm(donation.utm)) return { credited: false, reason: "not_a_caller_link" };
    const src = await findCreditSource(donation);
    if (!src) return { credited: false, reason: "no_earlier_campaign_attempt" };
    const u = src.utm;
    if (fix) {
      await donationModel.updateOne(
        { _id: donation._id },
        {
          utmCredit: {
            source: u.source || "", medium: u.medium || "", campaign: u.campaign || "",
            content: u.content || "", term: u.term || "",
            fromDonationId: src._id, at: new Date(),
          },
        }
      );
    }
    return { credited: true, from: u, fromDonationId: src._id };
  } catch (err) {
    console.error("utmCredit failed (non-fatal):", err && err.message ? err.message : err);
    return { credited: false, reason: "error" };
  }
}

module.exports = { creditEarlierUtm, findCreditSource, isCallerUtm, isMainUtm };
