import { Request, Response } from "express";
import { Blog } from "../model/Blog";
import { UserInteraction } from "../model/UserInteraction";
import { UserPreference } from "../model/UserPreference";
import { TryCatch } from "../utils/TryCatch";
import { BlogAuthenticatedRequest } from "../middleware/isAuth";
import { querySimilarBlogsFromChroma } from "../utils/chroma";
import {
  rankCandidateBlogs,
  validateAndNormalizeVector,
} from "../utils/multiFactorRanking";
import { getRankingConfig } from "../utils/rankingConfig";
import { publishInteractionEvent } from "../utils/interactionPublisher";
import {
  buildBlogLikedNotificationEvent,
  enqueueAndPublishNotification,
} from "../utils/notificationPublisher";
import {
  getCachedFeed,
  setCachedFeed,
  buildFeedCacheKey,
  createCanonicalInputHash,
  getUserFeedVersion,
  getGlobalFeedVersion,
  bumpUserFeedVersion,
  bumpGlobalFeedVersion,
} from "../utils/redis";

/**
 * Calculates the cosine similarity between two numeric vectors.
 * Returns a score between -1 and 1 (or 0 if either vector is empty/zero).
 */
export const cosineSimilarity = (vecA: number[], vecB: number[]): number => {
  if (!vecA || !vecB || vecA.length === 0 || vecB.length === 0 || vecA.length !== vecB.length) {
    return 0;
  }

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (let i = 0; i < vecA.length; i++) {
    dotProduct += vecA[i] * vecB[i];
    normA += vecA[i] * vecA[i];
    normB += vecB[i] * vecB[i];
  }

  if (normA === 0 || normB === 0) {
    return 0;
  }

  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB));
};

// @desc   Get multi-factor personalized recommendation feed using ChromaDB ANN and reranking
// @route  POST /api/v1/blog/semantic-feed or GET /api/v1/blog/semantic-feed
export const getSemanticPersonalizedFeed = TryCatch(async (req: Request, res: Response) => {
  const startTime = Date.now();
  let userVector: number[] | null = null;
  const excludeIds = new Set<string>();
  const rankingConfig = getRankingConfig();

  const requestedLimit = Math.min(
    50,
    Math.max(1, parseInt((req.query.limit as string) || (req.body?.limit as string) || "6", 10))
  );

  const authUserId = (req as BlogAuthenticatedRequest).user?._id;
  const singleBlogId = (req.query.blogId as string) || req.body?.blogId;
  const feedType: "personalized" | "related" = singleBlogId ? "related" : "personalized";

  // Pre-extract & canonicalize anonymous interaction inputs before cache lookup
  let anonBlogIds: string[] | undefined;
  let anonValidatedVector: number[] | null = null;

  if (!authUserId && !singleBlogId) {
    if (req.body && Array.isArray(req.body.blogIds)) {
      anonBlogIds = req.body.blogIds;
    } else if (req.query.blogIds) {
      try {
        const parsed = JSON.parse(req.query.blogIds as string);
        if (Array.isArray(parsed)) anonBlogIds = parsed;
      } catch {
        anonBlogIds = (req.query.blogIds as string).split(",").map((s) => s.trim());
      }
    }

    let candidateRawVector: any = null;
    if (req.body && Array.isArray(req.body.userVector)) {
      candidateRawVector = req.body.userVector;
    } else if (req.query.userVector) {
      try {
        const parsed = typeof req.query.userVector === "string" ? JSON.parse(req.query.userVector) : req.query.userVector;
        if (Array.isArray(parsed)) candidateRawVector = parsed;
      } catch {
        if (typeof req.query.userVector === "string") {
          candidateRawVector = req.query.userVector.split(",").map((v) => Number(v.trim()));
        }
      }
    }

    if (candidateRawVector) {
      anonValidatedVector = validateAndNormalizeVector(candidateRawVector);
    }
  }

  const inputHash =
    !authUserId && !singleBlogId
      ? createCanonicalInputHash({
          blogIds: anonBlogIds,
          clientVector: anonValidatedVector || undefined,
          rankingWeights: rankingConfig.weights,
        })
      : undefined;

  // Check Redis Cache before expensive vector retrieval & database queries
  const [userVersion, globalVersion] = await Promise.all([
    authUserId ? getUserFeedVersion(authUserId) : Promise.resolve(1),
    getGlobalFeedVersion(),
  ]);

  const cacheKey = buildFeedCacheKey({
    userId: authUserId,
    feedType,
    limit: requestedLimit,
    singleBlogId,
    userVersion,
    globalVersion,
    inputHash,
    rankingWeights: rankingConfig.weights,
  });

  const cachedFeed = await getCachedFeed<any>(cacheKey);
  if (cachedFeed) {
    return res.status(200).json({
      ...cachedFeed,
      fromCache: true,
      cachedAtVersion: { user: userVersion, global: globalVersion },
    });
  }

  // 1. Related Article Mode Takes Absolute Precedence
  if (singleBlogId) {
    excludeIds.add(singleBlogId);
    const targetBlog = await Blog.findById(singleBlogId).lean();
    if (targetBlog && targetBlog.embedding && targetBlog.embedding.length === 384) {
      userVector = targetBlog.embedding;
    }
  } else if (authUserId) {
    // 2. Authenticated Personalized Feed: Server-Side Preference Vector Exclusively
    // Do NOT allow arbitrary client-provided vectors or history to override server preferences!
    const userPref = await UserPreference.findOne({ userId: authUserId }).lean();
    if (userPref) {
      // Exclude all previously consumed/interacted blogs
      if (Array.isArray(userPref.interactedBlogIds) && userPref.interactedBlogIds.length > 0) {
        userPref.interactedBlogIds.forEach((id) => excludeIds.add(id));
      }
      // Use stored normalized interest vector if valid
      if (Array.isArray(userPref.interestVector) && userPref.interestVector.length === 384) {
        userVector = userPref.interestVector;
      }
    }
  } else {
    // 3. Anonymous Users: Clearly Defined Fallback Mechanisms
    // Option A: Strictly validated client-provided vector (384 finite numbers)
    if (anonValidatedVector) {
      userVector = anonValidatedVector;
    }

    // Option B: Client-provided interaction history (blogIds from localStorage)
    if (!userVector && anonBlogIds && anonBlogIds.length > 0) {
      anonBlogIds.forEach((id) => excludeIds.add(id));
      const historyBlogs = await Blog.find({ _id: { $in: anonBlogIds }, isPublished: true }).lean();
      const validEmbeddings = historyBlogs
        .map((b) => b.embedding)
        .filter((e) => Array.isArray(e) && e.length === 384);

      if (validEmbeddings.length > 0) {
        // Mean-pooling: compute centroid of user's interaction embeddings
        const centroid = new Array(384).fill(0);
        for (const emb of validEmbeddings) {
          for (let i = 0; i < 384; i++) {
            centroid[i] += emb[i];
          }
        }
        userVector = validateAndNormalizeVector(centroid);
      }
    }
  }

  // 4. Cold-Start Default Seed Vector (if no vector established for either authenticated new user or anonymous)
  if (!userVector) {
    const topBlog = await Blog.findOne({ isPublished: true, "embedding.0": { $exists: true } })
      .sort({ score: -1, views: -1 })
      .lean();
    if (topBlog && topBlog.embedding && topBlog.embedding.length === 384) {
      userVector = topBlog.embedding;
    }
  }

  // Determine candidate pool size (retrieve sufficiently large candidate set before reranking)
  const candidatePoolSize = Math.max(
    rankingConfig.minCandidatePoolSize,
    requestedLimit * rankingConfig.candidatePoolMultiplier + excludeIds.size
  );

  // 1. Primary Vector Retrieval & Multi-Factor Reranking (ChromaDB)
  if (userVector && userVector.length === 384) {
    try {
      const chromaMatches = await querySimilarBlogsFromChroma(userVector, candidatePoolSize);

      if (chromaMatches && chromaMatches.length > 0) {
        // Exclude consumed blogs
        const filteredMatches = chromaMatches.filter((m) => !excludeIds.has(m.id));
        const similarityMap = new Map(filteredMatches.map((m) => [m.id, m.similarity]));
        const matchIds = Array.from(similarityMap.keys());

        if (matchIds.length > 0) {
          const blogs = await Blog.find({ _id: { $in: matchIds }, isPublished: true }).lean();

          const candidatePairs = blogs.map((b) => ({
            blog: b,
            semanticSimilarity: similarityMap.get(b._id.toString()) ?? 0,
          }));

          const rankedBlogs = rankCandidateBlogs(candidatePairs).slice(0, requestedLimit);

          if (rankedBlogs.length > 0) {
            const payload = {
              success: true,
              mode: "chromadb_semantic",
              weights: rankingConfig.weights,
              total: rankedBlogs.length,
              blogs: rankedBlogs,
            };
            const computationLatencyMs = Date.now() - startTime;
            console.log(`[Cache MISS] key="${cacheKey}" computationLatency=${computationLatencyMs}ms`);
            await setCachedFeed(cacheKey, payload);

            return res.status(200).json({
              ...payload,
              fromCache: false,
              computationLatencyMs,
            });
          }
        }
      }
    } catch (chromaErr) {
      console.warn("[Blog Controller] ChromaDB query failed, falling back to in-memory multi-factor ranking:", chromaErr);
    }

    // 2. In-Memory Fallback with Multi-Factor Scoring
    const blogs = await Blog.find({ isPublished: true })
      .limit(Math.max(100, candidatePoolSize))
      .lean();

    const candidatePairs = blogs
      .filter((blog) => !excludeIds.has(blog._id.toString()))
      .map((blog) => {
        const similarity =
          blog.embedding && Array.isArray(blog.embedding) && blog.embedding.length === 384
            ? cosineSimilarity(userVector!, blog.embedding)
            : 0;
        return {
          blog,
          semanticSimilarity: similarity,
        };
      });

    const rankedBlogs = rankCandidateBlogs(candidatePairs).slice(0, requestedLimit);
    const inMemoryPayload = {
      success: true,
      mode: "in_memory_semantic",
      weights: rankingConfig.weights,
      total: rankedBlogs.length,
      blogs: rankedBlogs,
    };
    const computationLatencyMs = Date.now() - startTime;
    console.log(`[Cache MISS] key="${cacheKey}" computationLatency=${computationLatencyMs}ms`);
    await setCachedFeed(cacheKey, inMemoryPayload);

    return res.status(200).json({
      ...inMemoryPayload,
      fromCache: false,
      computationLatencyMs,
    });
  }

  // 3. Cold-Start / Traditional Fallback (re-weighted across engagement, freshness, and popularity)
  const fallbackBlogs = await Blog.find({ isPublished: true })
    .sort({ createdAt: -1, views: -1 })
    .limit(Math.max(40, requestedLimit * 2))
    .lean();

  const coldStartWeights = {
    semantic: 0,
    engagement: 0.45,
    freshness: 0.35,
    popularity: 0.20,
  };

  const candidatePairs = fallbackBlogs
    .filter((blog) => !excludeIds.has(blog._id.toString()))
    .map((blog) => ({
      blog,
      semanticSimilarity: 0,
    }));

  const rankedBlogs = rankCandidateBlogs(candidatePairs, { weights: coldStartWeights }).slice(0, requestedLimit);
  const coldStartPayload = {
    success: true,
    mode: "traditional_score_fallback",
    weights: coldStartWeights,
    total: rankedBlogs.length,
    blogs: rankedBlogs,
  };
  const computationLatencyMs = Date.now() - startTime;
  console.log(`[Cache MISS] key="${cacheKey}" computationLatency=${computationLatencyMs}ms`);
  await setCachedFeed(cacheKey, coldStartPayload);

  return res.status(200).json({
    ...coldStartPayload,
    fromCache: false,
    computationLatencyMs,
  });
});

// @desc   Fetch all published blogs with search, filters, and pagination
// @route  GET /api/v1/blog
export const getAllBlogs = TryCatch(async (req: Request, res: Response) => {
  const { search, category, tag, authorId, page = "1", limit = "10" } = req.query;

  const pageNum = Math.max(1, parseInt(page as string, 10) || 1);
  const limitNum = Math.min(50, Math.max(1, parseInt(limit as string, 10) || 10));
  const skip = (pageNum - 1) * limitNum;

  const query: any = { isPublished: true };

  if (category && category !== "All") {
    query.category = { $regex: new RegExp(`^${category}$`, "i") };
  }

  if (tag) {
    query.tags = { $in: [new RegExp(tag as string, "i")] };
  }

  if (authorId) {
    query.authorId = authorId;
  }

  if (search) {
    query.$or = [
      { title: { $regex: search as string, $options: "i" } },
      { description: { $regex: search as string, $options: "i" } },
      { tags: { $in: [new RegExp(search as string, "i")] } },
    ];
  }

  const [blogs, total] = await Promise.all([
    Blog.find(query).sort({ createdAt: -1 }).skip(skip).limit(limitNum),
    Blog.countDocuments(query),
  ]);

  return res.status(200).json({
    success: true,
    total,
    page: pageNum,
    totalPages: Math.ceil(total / limitNum),
    blogs,
  });
});

// @desc   Fetch trending / popular blogs
// @route  GET /api/v1/blog/trending
export const getTrendingBlogs = TryCatch(async (req: Request, res: Response) => {
  const limitNum = Math.min(10, parseInt((req.query.limit as string) || "5", 10));

  const blogs = await Blog.find({ isPublished: true })
    .sort({ views: -1, createdAt: -1 })
    .limit(limitNum);

  return res.status(200).json({
    success: true,
    blogs,
  });
});

// @desc   Fetch a single blog by ID & increment view count
// @route  GET /api/v1/blog/:id
export const getBlogById = TryCatch(async (req: Request, res: Response) => {
  const { id } = req.params;

  const blog = await Blog.findByIdAndUpdate(
    id,
    { $inc: { views: 1 } },
    { new: true }
  );

  if (!blog) {
    return res.status(404).json({
      success: false,
      message: "Blog post not found",
    });
  }

  return res.status(200).json({
    success: true,
    blog,
  });
});

// @desc   Toggle like / unlike on a blog (Atomic & Event-Driven)
// @route  POST /api/v1/blog/:id/like
export const toggleLikeBlog = TryCatch(async (req: BlogAuthenticatedRequest, res: Response) => {
  const { id } = req.params;
  const userId = req.user?._id;

  if (!userId) {
    return res.status(401).json({
      success: false,
      message: "Please login to like this blog",
    });
  }

  const blog = await Blog.findById(id);
  if (!blog) {
    return res.status(404).json({
      success: false,
      message: "Blog post not found",
    });
  }

  const isCurrentlyLiked = blog.likes.includes(userId);
  let isLiked = false;
  let likesCount = blog.likesCount ?? blog.likes.length;

  if (isCurrentlyLiked) {
    // Atomic conditional unlike: only succeeds if userId is currently in likes
    const updated = await Blog.findOneAndUpdate(
      { _id: id, likes: userId },
      {
        $pull: { likes: userId },
        $inc: { likesCount: -1 },
      },
      { new: true }
    );

    if (updated) {
      isLiked = false;
      likesCount = Math.max(0, updated.likesCount ?? updated.likes.length);

      // Persist UNLIKE interaction after Blog state commit
      await UserInteraction.create({
        userId,
        blogId: id,
        interactionType: "UNLIKE",
        timestamp: new Date(),
      });

      // Publish UNLIKE event asynchronously to RabbitMQ
      await publishInteractionEvent({
        eventId: `${userId}_${id}_UNLIKE_${Date.now()}`,
        userId,
        blogId: id,
        interactionType: "UNLIKE",
        timestamp: new Date().toISOString(),
      });

      bumpUserFeedVersion(userId).catch(() => {});
      bumpGlobalFeedVersion().catch(() => {});
    } else {
      // State was already changed by a concurrent request; return idempotent state without duplicate events
      const latest = await Blog.findById(id).lean();
      isLiked = latest ? latest.likes.includes(userId) : false;
      likesCount = latest ? Math.max(0, latest.likesCount ?? latest.likes.length) : 0;
    }
  } else {
    // Atomic conditional like: only succeeds if userId is NOT already in likes
    const updated = await Blog.findOneAndUpdate(
      { _id: id, likes: { $ne: userId } },
      {
        $addToSet: { likes: userId },
        $inc: { likesCount: 1 },
      },
      { new: true }
    );

    if (updated) {
      isLiked = true;
      likesCount = updated.likesCount ?? updated.likes.length;

      // Persist LIKE interaction after Blog state commit
      await UserInteraction.create({
        userId,
        blogId: id,
        interactionType: "LIKE",
        timestamp: new Date(),
      });

      // Publish LIKE interaction event asynchronously to RabbitMQ
      await publishInteractionEvent({
        eventId: `${userId}_${id}_LIKE_${Date.now()}`,
        userId,
        blogId: id,
        interactionType: "LIKE",
        timestamp: new Date().toISOString(),
      });

      // Publish BLOG_LIKED notification event via Outbox + ConfirmChannel (suppressed for self-likes)
      const notificationEvent = buildBlogLikedNotificationEvent({
        actorId: userId,
        actorName: req.user?.name,
        recipientId: updated.authorId,
        blogId: id,
        blogTitle: updated.title,
      });

      if (notificationEvent) {
        await enqueueAndPublishNotification(notificationEvent, { timeoutMs: 2000 }).catch(
          (err) => {
            console.error("[Blog Controller] Failed to enqueue notification outbox event:", err);
          }
        );
      }

      bumpUserFeedVersion(userId).catch(() => {});
      bumpGlobalFeedVersion().catch(() => {});
    } else {
      // Repeated concurrent like that did not change state: suppress duplicate interactions/notifications
      const latest = await Blog.findById(id).lean();
      isLiked = latest ? latest.likes.includes(userId) : true;
      likesCount = latest ? latest.likesCount ?? latest.likes.length : likesCount;
    }
  }

  return res.status(200).json({
    success: true,
    message: isLiked ? "Blog liked" : "Blog unliked",
    likesCount,
    isLiked,
  });
});

// @desc   Track user interaction (e.g., READ, dwell time, scroll depth)
// @route  POST /api/v1/blog/interactions
export const trackBlogInteraction = TryCatch(async (req: BlogAuthenticatedRequest, res: Response) => {
  const userId = req.user?._id;
  const { blogId, interactionType = "READ", dwellTimeMs, scrollDepth } = req.body;

  // Do not accept arbitrary user IDs from request body for unauthenticated requests
  if (!userId) {
    return res.status(200).json({
      success: true,
      tracked: false,
      reason: "anonymous_unauthenticated",
    });
  }

  if (!blogId || typeof blogId !== "string") {
    return res.status(400).json({
      success: false,
      message: "Valid blogId is required",
    });
  }

  const type = interactionType === "LIKE" || interactionType === "UNLIKE" ? interactionType : "READ";

  // Debounce recent duplicate READ events (within last 15 minutes)
  if (type === "READ") {
    const fifteenMinutesAgo = new Date(Date.now() - 15 * 60 * 1000);
    const recentRead = await UserInteraction.findOne({
      userId,
      blogId,
      interactionType: "READ",
      timestamp: { $gte: fifteenMinutesAgo },
    });

    if (recentRead) {
      return res.status(200).json({
        success: true,
        tracked: false,
        reason: "debounced_duplicate_read",
      });
    }
  }

  // Persist interaction document
  const interaction = await UserInteraction.create({
    userId,
    blogId,
    interactionType: type,
    timestamp: new Date(),
    metadata: {
      dwellTimeMs: typeof dwellTimeMs === "number" ? dwellTimeMs : 0,
      scrollDepth: typeof scrollDepth === "number" ? scrollDepth : 0,
    },
  });

  // Publish interaction event to RabbitMQ
  await publishInteractionEvent({
    eventId: `${userId}_${blogId}_${type}_${Date.now()}`,
    userId,
    blogId,
    interactionType: type,
    timestamp: interaction.timestamp.toISOString(),
    metadata: interaction.metadata,
  });

  // Invalidate cached recommendations for user
  bumpUserFeedVersion(userId).catch(() => {});

  return res.status(200).json({
    success: true,
    tracked: true,
    interactionId: interaction._id,
  });
});

// @desc   Fetch all distinct categories
// @route  GET /api/v1/blog/categories
export const getCategories = TryCatch(async (req: Request, res: Response) => {
  const categories = await Blog.distinct("category", { isPublished: true });
  return res.status(200).json({
    success: true,
    categories,
  });
});
