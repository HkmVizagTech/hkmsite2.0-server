const mongoose = require("mongoose");

// Every UTM link made in Admin → Donations → Reports → UTM Builder (and /donations/admin → UTM Builder), saved when
// it is copied or turned into a short link, so the team can see every link that is out there, not only the ones
// that already brought a donation. One record per distinct link: making the same link again only refreshes it.
// `path` is the site-relative page plus its query string, e.g. /brickseva?utm_source=facebook&utm_campaign=x.
const utmLinkSchema = new mongoose.Schema(
  {
    path: { type: String, required: true, unique: true, trim: true, maxlength: 2000 },
    page: { type: String, trim: true, default: "", maxlength: 300 },
    source: { type: String, trim: true, default: "", maxlength: 200 },
    medium: { type: String, trim: true, default: "", maxlength: 200 },
    campaign: { type: String, trim: true, default: "", maxlength: 200 },
    content: { type: String, trim: true, default: "", maxlength: 200 },
    term: { type: String, trim: true, default: "", maxlength: 200 },
    shortCode: { type: String, trim: true, lowercase: true, default: "", maxlength: 40 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: "user" },
    createdByName: { type: String, trim: true, default: "", maxlength: 120 },
  },
  { timestamps: true, versionKey: false, collection: "utm_links" }
);

const utmLinkModel = mongoose.model("UtmLink", utmLinkSchema);
module.exports = { utmLinkModel };
