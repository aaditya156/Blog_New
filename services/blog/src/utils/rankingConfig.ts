export interface RankingWeights {
  semantic: number;
  engagement: number;
  freshness: number;
  popularity: number;
}

export interface RankingConfig {
  weights: RankingWeights;
  halfLifeDays: number;
  maxEngagementLogBase: number;
  candidatePoolMultiplier: number;
  minCandidatePoolSize: number;
}

/**
 * Loads configurable ranking parameters from environment variables with sensible production defaults.
 */
export const getRankingConfig = (): RankingConfig => {
  const semantic = parseFloat(process.env.RANKING_WEIGHT_SEMANTIC || "0.45");
  const engagement = parseFloat(process.env.RANKING_WEIGHT_ENGAGEMENT || "0.25");
  const freshness = parseFloat(process.env.RANKING_WEIGHT_FRESHNESS || "0.20");
  const popularity = parseFloat(process.env.RANKING_WEIGHT_POPULARITY || "0.10");

  const total = semantic + engagement + freshness + popularity;
  const round4 = (n: number) => Number(n.toFixed(4));
  const normalizedWeights: RankingWeights =
    total > 0
      ? {
          semantic: round4(semantic / total),
          engagement: round4(engagement / total),
          freshness: round4(freshness / total),
          popularity: round4(popularity / total),
        }
      : {
          semantic: 0.45,
          engagement: 0.25,
          freshness: 0.20,
          popularity: 0.10,
        };

  return {
    weights: normalizedWeights,
    halfLifeDays: Math.max(1, parseFloat(process.env.RANKING_HALF_LIFE_DAYS || "14")),
    maxEngagementLogBase: Math.max(100, parseFloat(process.env.RANKING_MAX_ENGAGEMENT_BASE || "10000")),
    candidatePoolMultiplier: Math.max(2, parseInt(process.env.RANKING_CANDIDATE_MULTIPLIER || "5", 10)),
    minCandidatePoolSize: Math.max(10, parseInt(process.env.RANKING_MIN_CANDIDATE_POOL || "40", 10)),
  };
};
