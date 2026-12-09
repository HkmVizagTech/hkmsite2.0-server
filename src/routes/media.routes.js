const express = require("express");
const { mediaController } = require("../controllers/media.controller");
const { authMiddleware, marketingMiddleware } = require("../middlewares/auth.middleware");
const upload = require("../utils/multer");

const mediaRouter = express.Router();

mediaRouter.get("/", authMiddleware, marketingMiddleware, mediaController.list);
mediaRouter.post("/", authMiddleware, marketingMiddleware, upload.any(), mediaController.upload);
mediaRouter.put("/:id", authMiddleware, marketingMiddleware, mediaController.update);
mediaRouter.delete("/:id", authMiddleware, marketingMiddleware, mediaController.delete);

module.exports = { mediaRouter };
