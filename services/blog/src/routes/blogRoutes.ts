import express from "express";
import {
  getAllBlogs,
  getTrendingBlogs,
  getBlogById,
  toggleLikeBlog,
  getCategories,
  getSemanticPersonalizedFeed,
  trackBlogInteraction,
} from "../controllers/blogController";
import { isAuth, optionalAuth } from "../middleware/isAuth";

const router = express.Router();

router.get("/trending", getTrendingBlogs);
router.get("/categories", getCategories);
router.get("/semantic-feed", optionalAuth, getSemanticPersonalizedFeed);
router.post("/semantic-feed", optionalAuth, getSemanticPersonalizedFeed);
router.post("/interactions", optionalAuth, trackBlogInteraction);
router.get("/:id", getBlogById);
router.get("/", getAllBlogs);
router.post("/:id/like", isAuth, toggleLikeBlog);

export default router;
