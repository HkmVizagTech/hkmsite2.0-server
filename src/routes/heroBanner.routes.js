const express = require("express");
const { heroBannerController } = require("../controllers/heroBanner.controller");
const { authMiddleware, marketingMiddleware } = require("../middlewares/auth.middleware");
const upload = require("../utils/multer");

const heroBannerRouter = express.Router();

heroBannerRouter.get("/", heroBannerController.list); // public
heroBannerRouter.post("/", authMiddleware, marketingMiddleware, upload.any(), heroBannerController.create);
heroBannerRouter.put("/reorder", authMiddleware, marketingMiddleware, heroBannerController.reorder);
heroBannerRouter.put("/:id", authMiddleware, marketingMiddleware, upload.any(), heroBannerController.update);
heroBannerRouter.delete("/:id", authMiddleware, marketingMiddleware, heroBannerController.delete);

module.exports = { heroBannerRouter };
