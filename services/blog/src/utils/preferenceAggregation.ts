export interface UserInteractionRecord {
  blogId: string;
  interactionType: "READ" | "LIKE" | "UNLIKE";
  timestamp: Date | string | number;
}

export const WEIGHT_LIKE = 1.0;
export const WEIGHT_READ = 0.3;
export const VECTOR_DIMENSION = 384;

/**
 * Normalizes a vector to unit length (L2 norm).
 * Returns a zero vector or empty array if norm is zero.
 */
export function l2NormalizeVector(vec: number[]): number[] {
  if (!vec || vec.length === 0) return [];
  const norm = Math.sqrt(vec.reduce((acc, val) => acc + val * val, 0));
  if (norm === 0 || isNaN(norm) || !isFinite(norm)) {
    return new Array(vec.length).fill(0);
  }
  return vec.map((val) => Number((val / norm).toFixed(6)));
}

/**
 * Calculates weighted net preference vector from user interaction history.
 *
 * Rules:
 * 1. UNLIKE cancels a previous LIKE on the same blog.
 * 2. LIKE takes precedence over READ (weight = 1.0).
 * 3. READ alone gives moderate interest signal (weight = 0.3).
 * 4. Sums weighted embeddings across 384 dimensions and L2-normalizes the result.
 */
export function calculateWeightedPreferenceVector(
  interactions: UserInteractionRecord[],
  blogEmbeddingMap: Map<string, number[]>
): {
  interestVector: number[];
  activeBlogIds: string[];
  interactedBlogIds: string[];
} {
  if (!interactions || interactions.length === 0) {
    return { interestVector: [], activeBlogIds: [], interactedBlogIds: [] };
  }

  // Sort chronologically ascending to evaluate lifecycle of likes and unlikes
  const sorted = [...interactions].sort((a, b) => {
    const timeA = new Date(a.timestamp).getTime();
    const timeB = new Date(b.timestamp).getTime();
    return timeA - timeB;
  });

  // Determine net effective status and weight for each unique blog
  const blogStatusMap = new Map<string, { weight: number; isLiked: boolean; isRead: boolean }>();
  const interactedBlogIdsSet = new Set<string>();

  for (const item of sorted) {
    const blogId = item.blogId;
    interactedBlogIdsSet.add(blogId);

    const current = blogStatusMap.get(blogId) || { weight: 0, isLiked: false, isRead: false };

    if (item.interactionType === "LIKE") {
      current.isLiked = true;
      current.weight = WEIGHT_LIKE;
    } else if (item.interactionType === "UNLIKE") {
      current.isLiked = false;
      // If the user previously read the post, retain the weaker READ signal; otherwise 0
      current.weight = current.isRead ? WEIGHT_READ : 0;
    } else if (item.interactionType === "READ") {
      current.isRead = true;
      if (!current.isLiked) {
        current.weight = WEIGHT_READ;
      }
    }

    blogStatusMap.set(blogId, current);
  }

  // Accumulate weighted embeddings
  const centroid = new Array(VECTOR_DIMENSION).fill(0);
  const activeBlogIds: string[] = [];
  let totalWeight = 0;

  for (const [blogId, status] of blogStatusMap.entries()) {
    if (status.weight <= 0) continue;

    const embedding = blogEmbeddingMap.get(blogId);
    if (!embedding || embedding.length !== VECTOR_DIMENSION) continue;

    activeBlogIds.push(blogId);
    totalWeight += status.weight;

    for (let i = 0; i < VECTOR_DIMENSION; i++) {
      centroid[i] += embedding[i] * status.weight;
    }
  }

  if (totalWeight === 0) {
    return {
      interestVector: [],
      activeBlogIds: [],
      interactedBlogIds: Array.from(interactedBlogIdsSet),
    };
  }

  const normalizedVector = l2NormalizeVector(centroid);

  return {
    interestVector: normalizedVector,
    activeBlogIds,
    interactedBlogIds: Array.from(interactedBlogIdsSet),
  };
}
