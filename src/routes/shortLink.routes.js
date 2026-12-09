const express = require("express");
const { shortLinkController: c } = require("../controllers/shortLink.controller");
const { authMiddleware, utmBuilderMiddleware } = require("../middlewares/auth.middleware");

const shortLinkRouter = express.Router();

// PUBLIC — used by the website's /go/<code> redirect page
shortLinkRouter.get("/resolve/:code", c.resolve);

// ADMIN — managed from the UTM Builder (full admins, the donations admin and marketing roles)
shortLinkRouter.get("/", authMiddleware, utmBuilderMiddleware, c.list);
shortLinkRouter.post("/", authMiddleware, utmBuilderMiddleware, c.create);
shortLinkRouter.delete("/:id", authMiddleware, utmBuilderMiddleware, c.remove);

module.exports = { shortLinkRouter };
