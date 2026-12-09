const { utmLinkModel } = require("../models/utmLink.model");
const { shortLinkModel } = require("../models/shortLink.model");
const { donationModel } = require("../models/donation.model");
const { userModel } = require("../models/user.model");
const { toSitePath } = require("./shortLink.controller");

// Saved UTM links (Admin → Donations → Reports → UTM Builder).
//   GET    /utm-links       every saved link, newest first, with its short-link clicks and the donations it brought
//   POST   /utm-links       { url, shortCode? }  save a link the builder made (same link again: refreshed, not doubled)
//   DELETE /utm-links/:id   remove a link from the list (its short link, if any, keeps working)

const UTM_KEYS = ["source", "medium", "campaign", "content", "term"];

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

const utmLinkController = {
  list: async (_req, res) => {
    try {
      const [saved, shorts, stats] = await Promise.all([
        utmLinkModel.find().sort({ createdAt: -1 }).limit(1000).lean(),
        shortLinkModel.find().lean(),
        donationModel.aggregate([
          { $match: { status: "completed", "utm.campaign": { $nin: [null, ""] } } },
          {
            $group: {
              _id: Object.fromEntries(UTM_KEYS.map((k) => [k, { $toLower: { $trim: { input: { $ifNull: [`$utm.${k}`, ""] } } } }])),
              count: { $sum: 1 },
              amount: { $sum: { $toDouble: { $ifNull: ["$amount", 0] } } },
              lastAt: { $max: "$createdAt" },
            },
          },
        ]),
      ]);

      const byKey = new Map(stats.map((s) => [keyOf(s._id), s]));
      const shortByCode = new Map(shorts.map((s) => [s.code, s]));
      const shortByPath = new Map(shorts.map((s) => [s.path, s]));

      const row = (l, origin) => {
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
          donations: s ? s.count : 0,
          amount: s ? Math.round(s.amount) : 0,
          lastDonationAt: s ? s.lastAt : null,
        };
      };

      const items = saved.map((l) => row(l, "saved"));
      // Short links made before this list existed: shown too, read from their destination.
      const savedPaths = new Set(saved.map((l) => l.path));
      for (const s of shorts) {
        if (savedPaths.has(s.path)) continue;
        let parsed;
        try { parsed = parsePath(s.path); } catch { continue; }
        items.push(row({ _id: s._id, path: s.path, shortCode: s.code, createdAt: s.createdAt, ...parsed }, "short-link"));
      }
      items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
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
      if (!path) return res.status(400).json({ message: "The link must be a page on harekrishnavizag.org." });
      const parsed = parsePath(path);
      if (!parsed.source || !parsed.campaign) return res.status(400).json({ message: "A UTM link needs a source and a campaign." });

      const shortCode = String(b.shortCode || "").trim().toLowerCase().slice(0, 40);
      const userId = req.user && (req.user.userId || req.user._id);
      let createdByName = "";
      if (userId) {
        const u = await userModel.findById(userId).select("name").lean().catch(() => null);
        createdByName = (u && u.name) || "";
      }

      const link = await utmLinkModel.findOneAndUpdate(
        { path },
        {
          $set: { ...parsed, ...(shortCode ? { shortCode } : {}) },
          $setOnInsert: { path, createdBy: userId || undefined, createdByName },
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
      await utmLinkModel.deleteOne({ _id: req.params.id });
      return res.json({ message: "Deleted" });
    } catch (err) {
      console.error("utmLink.remove error", err);
      return res.status(500).json({ message: "Server error" });
    }
  },
};

module.exports = { utmLinkController };
