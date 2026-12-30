import { Router } from "express";
import { requireAuth } from "../../middleware/auth.js";
import {
  createTextStory,
  deleteStory,
  listStories,
  listStoryViewers,
  reactToStory,
  viewStory
} from "./story.controller.js";

const router = Router();
router.use(requireAuth);
router.get("/", listStories);
router.post("/", createTextStory);
router.get("/:storyId/viewers", listStoryViewers);
router.get("/:storyId", viewStory);
router.post("/:storyId/reactions", reactToStory);
router.delete("/:storyId", deleteStory);

export default router;
