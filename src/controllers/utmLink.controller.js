const { utmLinkModel } = require("../models/utmLink.model");
const { shortLinkModel } = require("../models/shortLink.model");
const { donationModel } = require("../models/donation.model");
const { userModel } = require("../models/user.model");
const { toSitePath } = require("./shortLink.controller");
const { isSocial } = require("../utils/marketingUtm");

// Saved UTM links (Admin → Donations → Reports → UTM Builder).
//   GET    /utm-links       every UTM link, newest first, with its short-link opens and the donations it brought:
//                            links saved from the builder, short links, and every UTM found on a donation that was
//                            made somewhere else (Meta Ads, WhatsApp tools...), so no campaign is missing
//   POST   /utm-links       { url, shortCode?, admin }  save a link the builder made (same link again in the same admin:
//                            refreshed, not doubled)
//   DELETE /utm-links/:id   remove a link from the list (its short link, if any, keeps working)

const UTM_KEYS = ["source", "medium", "campaign", "content", "term"];

// The two donation admins are kept apart, as their other reports are:
//   ?scope=donations-page  /donations/admin: the standalone /donations page (and pages under it)
//   (default)              /admin/donations: every other page, same donations as its UTM Analytics report
const DONATIONS_DOMAIN_PATTERN = /^donations(\/|$)/;
const DONATION_SCOPES = {
  "donations-page": { $or: [{ sourcePage: DONATIONS_DOMAIN_PATTERN }, { sourcePage: "/donations" }, { type: "Donation" }] },
  site: { sourcePage: { $not: DONATIONS_DOMAIN_PATTERN }, dccEnrolledById: { $in: [null, 36] } },
};
const isDonationsPagePath = (page) => /^\/?donations(\/|\?|$)/.test(String(page || ""));

/** { page, source, medium, campaign, content, term } read from a site path such as /brickseva?utm_source=x */
function parsePath(path) {
  const u = new URL(path, "https://site.invalid");
  const out = { page: u.pathname };
  for (const k of UTM_KEYS) out[k] = (u.searchParams.get(`utm_${k}`) || "").trim().slice(0, 200);
  return out;
}

// Donations are matched to a link on all five UTM values, case ignored: that is exactly what a donor who came
// through the link carries on their donation.
const keyOf = (o) => UTM_KEYS.map((k) => String(o[k] || "").trim().toLowerCase()).join("|");

// What lib/tracking.ts on the website records when a visitor had no UTM link: "direct / none", a search engine
// ("google / organic") or another website ("<host> / referral"), always without a campaign.
const isAutoAttribution = (u) =>
  !u.campaign && !u.content && !u.term && (u.source === "direct" || ["none", "organic", "referral"].includes(u.medium));

// The "marketing" role sees, with their amounts, only the links it made itself and links from social media.
const userIdOf = (req) => String((req.user && (req.user.userId || req.user._id)) || "");

// The page most donations with this UTM were made on, as a path ("donations" -> "/donations").
const mostCommonPage = (pages) => {
  const n = new Map();
  for (const p of pages || []) if (p && !["admin-manual", "unknown"].includes(p)) n.set(p, (n.get(p) || 0) + 1);
  const top = [...n.entries()].sort((a, b) => b[1] - a[1])[0];
  if (!top) return "";
  return top[0].startsWith("/") ? top[0] : `/${top[0]}`;
};

const utmLinkController = {
  list: async (req, res) => {
    try {
      const marketing = req.user && req.user.role === "marketing";
      // Marketing works on the website's pages only, not the standalone /donations page.
      const scope = req.query.scope === "donations-page" && !marketing ? "donations-page" : "site";
      const me = userIdOf(req);
      const mine = (rec) => !!rec.createdBy && String(rec.createdBy) === me;
      // A link belongs to the admin that made it; older ones (made before this was recorded) go by their page.
      const inScope = (rec, page) => (rec.admin ? rec.admin === scope : (scope === "donations-page") === isDonationsPagePath(page));
      const [saved, shorts, stats] = await Promise.all([
        utmLinkModel.find().sort({ createdAt: -1 }).limit(1000).lean(),
        shortLinkModel.find().lean(),
        // Every UTM on a donation, any status: started (all attempts) and completed (count, amount).
        donationModel.aggregate([
          // A donation paid through a caller's link after a campaign link failed counts for the campaign
          // (utmCredit), not for the caller's link; its own attempt is not a new "start" for the campaign.
          {
            $addFields: {
              credited: { $gt: [{ $strLenCP: { $ifNull: ["$utmCredit.source", ""] } }, 0] },
            },
          },
          { $addFields: { eu: { $cond: ["$credited", "$utmCredit", "$utm"] } } },
          { $match: { ...DONATION_SCOPES[scope], "eu.source": { $nin: [null, ""] } } },
          {
            $group: {
              _id: Object.fromEntries(UTM_KEYS.map((k) => [k, { $toLower: { $trim: { input: { $ifNull: [`$eu.${k}`, ""] } } } }])),
              // as typed (the first one seen), for showing
              shown: { $first: Object.fromEntries(UTM_KEYS.map((k) => [k, { $ifNull: [`$eu.${k}`, ""] }])) },
              started: { $sum: { $cond: ["$credited", 0, 1] } },
              count: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, 1, 0] } },
              amount: { $sum: { $cond: [{ $eq: ["$status", "completed"] }, { $toDouble: { $ifNull: ["$amount", 0] } }, 0] } },
              firstAt: { $min: "$createdAt" },
              lastAt: { $max: "$createdAt" },
              pages: { $push: "$sourcePage" },
            },
          },
        ]),
      ]);

      // Short links made before links were saved here only carry the maker's id: look the names up.
      const shortMakerIds = [...new Set(shorts.filter((s) => s.createdBy).map((s) => String(s.createdBy)))];
      const makers = shortMakerIds.length ? await userModel.find({ _id: { $in: shortMakerIds } }).select("name").lean() : [];
      const makerName = new Map(makers.map((u) => [String(u._id), u.name || ""]));

      const byKey = new Map(stats.map((s) => [keyOf(s._id), s]));
      const shortByCode = new Map(shorts.map((s) => [s.code, s]));
      const shortByPath = new Map(shorts.filter((s) => !s.admin || s.admin === scope).map((s) => [s.path, s]));

      const row = (l, origin, owner) => {
        const short = (l.shortCode && shortByCode.get(l.shortCode)) || shortByPath.get(l.path) || null;
        const s = byKey.get(keyOf(l));
        return {
          _id: l._id,
          origin, // "saved" | "short-link" (made before links were saved here)
          path: l.path,
          page: l.page,
          source: l.source, medium: l.medium, campaign: l.campaign, content: l.content, term: l.term,
          shortCode: short ? short.code : "",
          clicks: short ? short.clicks || 0 : null,
          createdAt: l.createdAt,
          createdByName: l.createdByName || "",
          canDelete: !marketing || mine(owner || l),
          started: s ? s.started : 0,
          donations: s ? s.count : 0,
          amount: s ? Math.round(s.amount) : 0,
          lastDonationAt: s ? s.lastAt : null,
        };
      };

      const items = saved.filter((l) => inScope(l, l.page)).map((l) => row(l, "saved"));
      // Short links made before this list existed: shown too, read from their destination.
      const savedPaths = new Set(saved.filter((l) => inScope(l, l.page)).map((l) => l.path));
      for (const s of shorts) {
        if (savedPaths.has(s.path)) continue;
        let parsed;
        try { parsed = parsePath(s.path); } catch { continue; }
        if (!inScope(s, parsed.page)) continue;
        items.push(row({ _id: s._id, path: s.path, shortCode: s.code, createdAt: s.createdAt, createdByName: makerName.get(String(s.createdBy)) || "", ...parsed }, "short-link", s));
      }
      // UTMs found only on donations (made outside the builder: Meta Ads, WhatsApp tools, other teams' links).
      // Values the website fills in by itself when a visitor came without a UTM link (direct, search, other
      // websites) are not links, so they are left out.
      const listed = new Set(items.map((i) => keyOf(i)));
      for (const st of stats) {
        const k = keyOf(st._id);
        // Marketing also sees visitors who came from a social site without a UTM link ("facebook.com / referral").
        if (listed.has(k) || (isAutoAttribution(st._id) && !(marketing && isSocial(st._id)))) continue;
        listed.add(k);
        const page = mostCommonPage(st.pages);
        items.push({
          _id: `seen:${k}`,
          origin: "seen",
          path: "",
          page,
          ...Object.fromEntries(UTM_KEYS.map((key) => [key, String(st.shown[key] || "")])),
          shortCode: "",
          clicks: null,
          createdAt: st.firstAt,
          createdByName: "",
          canDelete: false,
          started: st.started,
          donations: st.count,
          amount: Math.round(st.amount),
          lastDonationAt: st.lastAt,
        });
      }
      items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
      if (marketing) {
        const own = new Set([
          ...saved.filter(mine).map((l) => String(l._id)),
          ...shorts.filter(mine).map((l) => String(l._id)),
        ]);
        return res.json({ items: items.filter((i) => own.has(String(i._id)) || isSocial(i)), limited: true });
      }
      return res.json({ items });
    } catch (err) {
      console.error("utmLink.list error", err);
      return res.status(500).json({ message: "Server error" });
    }
  },

  create: async (req, res) => {
    try {
      const b = req.body || {};
      const path = toSitePath(b.url);
      if (!path) return res.status(400).json({ message: "The link must be a page on harekrishnavizag.org or iskconvizag.in." });
      const parsed = parsePath(path);
      if (!parsed.source || !parsed.campaign) return res.status(400).json({ message: "A UTM link needs a source and a campaign." });

      const shortCode = String(b.shortCode || "").trim().toLowerCase().slice(0, 40);
      const userId = req.user && (req.user.userId || req.user._id);
      let createdByName = "";
      if (userId) {
        const u = await userModel.findById(userId).select("name").lean().catch(() => null);
        createdByName = (u && u.name) || "";
      }

      const admin = b.admin === "donations-page" && req.user.role !== "marketing" ? "donations-page" : "site";
      const link = await utmLinkModel.findOneAndUpdate(
        { path, admin },
        {
          $set: { ...parsed, ...(shortCode ? { shortCode } : {}) },
          $setOnInsert: { path, admin, createdBy: userId || undefined, createdByName },
        },
        { upsert: true, new: true, setDefaultsOnInsert: true }
      );
      return res.status(201).json({ link });
    } catch (err) {
      if (err && err.code === 11000) return res.status(200).json({ message: "Already saved" });
      console.error("utmLink.create error", err);
      return res.status(500).json({ message: "Server error" });
    }
  },

  remove: async (req, res) => {
    try {
      if (!/^[0-9a-f]{24}$/i.test(String(req.params.id))) return res.status(404).json({ message: "Not found" });
      const filter = { _id: req.params.id };
      // Marketing can remove only the links it made.
      if (req.user && req.user.role === "marketing") filter.createdBy = userIdOf(req);
      const r = await utmLinkModel.deleteOne(filter);
      if (!r.deletedCount) return res.status(404).json({ message: "Not found, or not your link" });
      return res.json({ message: "Deleted" });
    } catch (err) {
      console.error("utmLink.remove error", err);
      return res.status(500).json({ message: "Server error" });
    }
  },
};

module.exports = { utmLinkController };
