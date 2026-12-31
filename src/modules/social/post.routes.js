import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import {
  createComment,
  createPost,
  createReport,
  deletePost,
  getFeed,
  getPost,
  listComments,
  setPostLike,
  setPostSaved,
  updatePost
} from "./post.controller.js";

const router = Router();
router.use(requireAuth);
router.get("/feed", getFeed);
router.get("/:postId", getPost);
router.post("/", createPost);
router.post("/reports", createReport);
router.get("/:postId/comments", listComments);
router.post("/:postId/comments", createComment);
router.put("/:postId/like", setPostLike);
router.delete("/:postId/like", setPostLike);
router.put("/:postId/save", setPostSaved);
router.delete("/:postId/save", setPostSaved);
router.patch("/:postId", updatePost);
router.delete("/:postId", deletePost);

export default router;
