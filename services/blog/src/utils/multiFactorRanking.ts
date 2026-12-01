import { getRankingConfig, RankingWeights } from "./rankingConfig";

export interface MultiFactorComponents {
  semanticScore: number;
  engagementScore: number;
  freshnessScore: number;
  popularityScore: number;
  finalScore: number;
}

export interface CandidateBlogInput {
  _id: string;
  title?: string;
  views?: number;
  likes?: string[];
  likesCount?: number;
  createdAt?: Date | string;
  embedding?: number[];
  [key: string]: any;
}

export interface RankedBlogResult extends CandidateBlogInput, MultiFactorComponents {}

/**
 * Validates that an input vector is strictly 384 dimensions of finite numbers,
 * rejecting malformed vectors (NaN, Infinity, wrong dimensions, non-numbers),
 * and safely L2-normalizes valid vectors.
 */
export function validateAndNormalizeVector(input: any): number[] | null {
  if (!Array.isArray(input) || input.length !== 384) {
    return null;
  }

  const validNumbers = new Array(384);
  let sumSquares = 0;

  for (let i = 0; i < 384; i++) {
    const val = input[i];
    if (typeof val !== "number" || isNaN(val) || !isFinite(val)) {
      return null; // Reject malformed vector rather than silently filtering
    }
    validNumbers[i] = val;
    sumSquares += val * val;
  }

  const norm = Math.sqrt(sumSquares);
  if (norm === 0 || isNaN(norm) || !isFinite(norm)) {
    return null;
  }

  return validNumbers.map((v) => Number((v / norm).toFixed(6)));
}

/**
 * Normalizes semantic similarity score to [0, 1].
 * In cosine space, similarity can range from -1 to 1; we clamp negatives to 0.
 */
export function calculateSemanticScore(similarity: number): number {
  if (typeof similarity !== "number" || isNaN(similarity) || !isFinite(similarity)) {
    return 0;
  }
  return Math.max(0, Math.min(1, similarity));
}

/**
 * Calculates smoothed engagement rate using Bayesian smoothing on like-to-view ratio.
 * Formula: min(1, (likes / (views + 10)) * 10)
 * Prevents raw views from dominating and dampens single-view anomalies.
 */
export function calculateEngagementScore(viewsInput?: number, likesCountInput?: number): number {
  const views = Math.max(0, typeof viewsInput === "number" && !isNaN(viewsInput) ? viewsInput : 0);
  const likes = Math.max(0, typeof likesCountInput === "number" && !isNaN(likesCountInput) ? likesCountInput : 0);

  if (views === 0 && likes === 0) {
    return 0;
  }

  // Smoothing constant: 10 views threshold
  const smoothedRate = likes / (views + 10);

  // Normalization: benchmark 10% engagement rate as a 1.0 score
  const normalized = smoothedRate * 10;

  if (isNaN(normalized) || !isFinite(normalized)) {
    return 0;
  }

  return Math.max(0, Math.min(1, normalized));
}

/**
 * Calculates exponential time decay score using blog creation timestamp.
 * Formula: e^(-lambda * deltaDays), where lambda = ln(2) / halfLifeDays.
 * A blog at halfLifeDays receives exactly 0.50.
 */
export function calculateFreshnessScore(
  createdAtInput?: Date | string | number,
  halfLifeDays: number = 14,
  nowMs: number = Date.now()
): number {
  if (!createdAtInput) {
    return 0;
  }

  const createdMs =
    createdAtInput instanceof Date
      ? createdAtInput.getTime()
      : typeof createdAtInput === "number"
      ? createdAtInput
      : new Date(createdAtInput).getTime();

  if (isNaN(createdMs)) {
    return 0;
  }

  const ageMs = Math.max(0, nowMs - createdMs);
  const ageDays = ageMs / (1000 * 60 * 60 * 24);

  const lambda = Math.LN2 / Math.max(1, halfLifeDays);
  const score = Math.exp(-lambda * ageDays);

  if (isNaN(score) || !isFinite(score)) {
    return 0;
  }

  return Math.max(0, Math.min(1, score));
}

/**
 * Calculates popularity score on a logarithmic scale combining views and likes.
 * Formula: min(1, ln(1 + rawVolume) / ln(1 + maxLogBase))
 * Prevents extreme viral outliers from overwhelming the ranking.
 */
export function calculatePopularityScore(
  viewsInput?: number,
  likesCountInput?: number,
  maxLogBase: number = 10000
): number {
  const views = Math.max(0, typeof viewsInput === "number" && !isNaN(viewsInput) ? viewsInput : 0);
  const likes = Math.max(0, typeof likesCountInput === "number" && !isNaN(likesCountInput) ? likesCountInput : 0);

  const rawVolume = views + likes * 3;
  if (rawVolume <= 0) {
    return 0;
  }

  const score = Math.log(1 + rawVolume) / Math.log(1 + Math.max(10, maxLogBase));

  if (isNaN(score) || !isFinite(score)) {
    return 0;
  }

  return Math.max(0, Math.min(1, score));
}

/**
 * Computes composite final score from the four normalized components.
 */
export function calculateFinalScore(
  components: Omit<MultiFactorComponents, "finalScore">,
  customWeights?: Partial<RankingWeights>
): number {
  const config = getRankingConfig();
  const weights: RankingWeights = {
    semantic: customWeights?.semantic ?? config.weights.semantic,
    engagement: customWeights?.engagement ?? config.weights.engagement,
    freshness: customWeights?.freshness ?? config.weights.freshness,
    popularity: customWeights?.popularity ?? config.weights.popularity,
  };

  const finalScore =
    weights.semantic * components.semanticScore +
    weights.engagement * components.engagementScore +
    weights.freshness * components.freshnessScore +
    weights.popularity * components.popularityScore;

  if (isNaN(finalScore) || !isFinite(finalScore)) {
    return 0;
  }

  return Math.max(0, Math.min(1, Number(finalScore.toFixed(4))));
}

export interface RankOptions {
  weights?: Partial<RankingWeights>;
  halfLifeDays?: number;
  maxEngagementLogBase?: number;
  nowMs?: number;
}

/**
 * Reranks candidate blogs using multi-factor personalized scoring.
 */
export function rankCandidateBlogs(
  candidates: { blog: CandidateBlogInput; semanticSimilarity?: number }[],
  options?: RankOptions
): RankedBlogResult[] {
  const config = getRankingConfig();
  const halfLife = options?.halfLifeDays ?? config.halfLifeDays;
  const maxLogBase = options?.maxEngagementLogBase ?? config.maxEngagementLogBase;
  const nowMs = options?.nowMs ?? Date.now();

  const scored: RankedBlogResult[] = candidates.map(({ blog, semanticSimilarity = 0 }) => {
    const likesCount =
      typeof blog.likesCount === "number"
        ? blog.likesCount
        : Array.isArray(blog.likes)
        ? blog.likes.length
        : 0;

    const semanticScore = calculateSemanticScore(semanticSimilarity);
    const engagementScore = calculateEngagementScore(blog.views, likesCount);
    const freshnessScore = calculateFreshnessScore(blog.createdAt, halfLife, nowMs);
    const popularityScore = calculatePopularityScore(blog.views, likesCount, maxLogBase);

    const finalScore = calculateFinalScore(
      {
        semanticScore,
        engagementScore,
        freshnessScore,
        popularityScore,
      },
      options?.weights
    );

    return {
      ...blog,
      semanticScore,
      engagementScore,
      freshnessScore,
      popularityScore,
      finalScore,
    };
  });

  return scored.sort((a, b) => b.finalScore - a.finalScore);
}
