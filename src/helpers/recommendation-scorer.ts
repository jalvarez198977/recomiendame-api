import { Rating } from 'src/domain/entities/rating';
import { Favorite } from 'src/domain/entities/favorite';

export interface TmdbSearchResult {
  id: number;
  title: string;
  posterUrl?: string | null;
  mediaType: string;
  overview?: string;
  releaseDate?: string;
  genreIds?: number[];
  popularity?: number;
  voteAverage?: number;
  voteCount?: number;
  trailerUrl?: string;
  platforms?: string[];
}

export interface ScoringContext {
  userFavoriteGenres: string[];
  userAvgRating: number;
  userFavorites: Favorite[];
  userRatings: Rating[];
  preferredMediaType?: 'movie' | 'tv';
  preferRecent?: boolean;
}

export interface ScoredRecommendation {
  item: TmdbSearchResult;
  score: number;
  reasons: string[];
}

const MOVIE_GENRE_MAP: Record<string, number[]> = {
  acción: [28],
  action: [28],
  aventura: [12],
  adventure: [12],
  animación: [16],
  animation: [16],
  comedia: [35],
  comedy: [35],
  crimen: [80],
  crime: [80],
  documental: [99],
  documentary: [99],
  drama: [18],
  familia: [10751],
  family: [10751],
  fantasía: [14],
  fantasy: [14],
  historia: [36],
  history: [36],
  terror: [27],
  horror: [27],
  música: [10402],
  music: [10402],
  misterio: [9648],
  mystery: [9648],
  romance: [10749],
  'ciencia ficción': [878],
  'sci-fi': [878],
  thriller: [53],
  suspenso: [53],
  guerra: [10752],
  war: [10752],
  western: [37],
};

const TV_GENRE_MAP: Record<string, number[]> = {
  acción: [10759],
  action: [10759],
  aventura: [10759],
  adventure: [10759],
  animación: [16],
  animation: [16],
  comedia: [35],
  comedy: [35],
  crimen: [80],
  crime: [80],
  documental: [99],
  documentary: [99],
  drama: [18],
  familia: [10751],
  family: [10751],
  fantasía: [10765],
  fantasy: [10765],
  'ciencia ficción': [10765],
  'sci-fi': [10765],
  misterio: [9648],
  mystery: [9648],
  thriller: [9648, 80],
  suspenso: [9648, 80],
  romance: [10749],
  guerra: [10768],
  war: [10768],
  western: [37],
};

export class RecommendationScorer {
  /**
   * Maps genre names (Spanish or English) to TMDB genre IDs for movie/tv.
   */
  static mapGenreNamesToIds(
    genreNames: string[],
    mediaType?: 'movie' | 'tv',
  ): number[] {
    const ids = new Set<number>();
    const normalize = (s: string) =>
      s
        .toLowerCase()
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .trim();

    const normalizedMap = (map: Record<string, number[]>) => {
      const out: Record<string, number[]> = {};
      for (const [k, v] of Object.entries(map)) {
        out[normalize(k)] = v;
      }
      return out;
    };

    const movieNorm = normalizedMap(MOVIE_GENRE_MAP);
    const tvNorm = normalizedMap(TV_GENRE_MAP);

    for (const rawName of genreNames) {
      const key = normalize(rawName);
      if (!mediaType || mediaType === 'movie') {
        (movieNorm[key] ?? []).forEach((id) => ids.add(id));
      }
      if (!mediaType || mediaType === 'tv') {
        (tvNorm[key] ?? []).forEach((id) => ids.add(id));
      }
    }

    return Array.from(ids);
  }

  /**
   * Scores a recommendation based on user preferences, item quality, and recency.
   */
  static score(
    item: TmdbSearchResult,
    context: ScoringContext,
  ): ScoredRecommendation {
    let score = 0;
    const reasons: string[] = [];

    // 1. Quality score with voteCount confidence (0-25 points)
    const qualityScore = this.calculateQualityScore(item);
    score += qualityScore;
    if (qualityScore >= 18) {
      reasons.push('Alta calidad');
    }

    // 2. Recency / freshness bonus (0-20 points)
    if (context.preferRecent !== false) {
      const recencyScore = this.calculateRecencyScore(item);
      score += recencyScore;
      if (recencyScore >= 14) {
        reasons.push('Estreno reciente');
      }
    }

    // 3. Genre match (0-20 points)
    const genreScore = this.calculateGenreScore(item, context.userFavoriteGenres);
    score += genreScore;
    if (genreScore >= 12) {
      reasons.push('Géneros coincidentes');
    }

    // 4. Popularity signal (0-15 points) - no longer penalizes high popularity
    score += this.calculatePopularityScore(item);

    // 5. Similarity to favorites / high ratings (0-15 points)
    const similarityScore = this.calculateSimilarityScore(item, context);
    score += similarityScore;
    if (similarityScore >= 10) {
      reasons.push('Similar a tus favoritos');
    }

    // 6. Media type preference (0-5 points)
    if (context.preferredMediaType && item.mediaType === context.preferredMediaType) {
      score += 5;
      reasons.push('Tipo de contenido preferido');
    }

    return { item, score, reasons };
  }

  private static calculateQualityScore(item: TmdbSearchResult): number {
    const voteAvg = item.voteAverage || 0;
    const voteCount = item.voteCount;

    // Low sample size guard (avoid obscure 10/10 items with 2 votes)
    if (voteCount !== undefined && voteCount < 25) {
      return Math.min(5, Math.round(voteAvg / 2));
    }

    if (voteAvg >= 8.0) return 25;
    if (voteAvg >= 7.5) return 22;
    if (voteAvg >= 7.0) return 18;
    if (voteAvg >= 6.5) return 14;
    if (voteAvg >= 6.0) return 9;
    return 4;
  }

  private static calculateRecencyScore(item: TmdbSearchResult): number {
    if (!item.releaseDate) return 0;
    const year = new Date(item.releaseDate).getFullYear();
    if (isNaN(year)) return 0;

    const currentYear = new Date().getFullYear();
    const age = currentYear - year;

    if (age <= 1) return 20;
    if (age <= 3) return 14;
    if (age <= 6) return 8;
    if (age <= 12) return 4;
    return 0;
  }

  private static calculateGenreScore(
    item: TmdbSearchResult,
    favoriteGenres: string[],
  ): number {
    if (!favoriteGenres.length || !item.genreIds?.length) return 0;

    const itemGenreIds = new Set(item.genreIds);
    let matches = 0;

    for (const favGenre of favoriteGenres) {
      const ids = this.mapGenreNamesToIds(
        [favGenre],
        item.mediaType === 'tv' ? 'tv' : 'movie',
      );
      if (ids.some((id) => itemGenreIds.has(id))) {
        matches++;
      }
    }

    const matchPercentage = matches / favoriteGenres.length;
    return Math.round(matchPercentage * 20);
  }

  private static calculatePopularityScore(item: TmdbSearchResult): number {
    const popularity = item.popularity || 0;

    if (popularity >= 100) return 15;
    if (popularity >= 30) return 12;
    if (popularity >= 10) return 8;
    return 4;
  }

  private static calculateSimilarityScore(
    item: TmdbSearchResult,
    context: ScoringContext,
  ): number {
    const highRatedGenres = new Set<number>();

    context.userRatings
      .filter((r) => r.rating >= 4)
      .forEach((r) => {
        r.tmdb?.genreIds?.forEach((id) => highRatedGenres.add(id));
      });

    context.userFavorites.forEach((f) => {
      f.tmdb?.genreIds?.forEach((id) => highRatedGenres.add(id));
    });

    if (highRatedGenres.size > 0 && item.genreIds?.length) {
      const overlap = item.genreIds.filter((id) => highRatedGenres.has(id)).length;
      return Math.min(overlap * 5, 15);
    }

    return 0;
  }

  /**
   * Sorts and filters recommendations by score
   */
  static selectBest(
    scored: ScoredRecommendation[],
    count = 8,
  ): ScoredRecommendation[] {
    return [...scored].sort((a, b) => b.score - a.score).slice(0, count);
  }

  /**
   * Ensures diversity in recommendations, sorting by score first.
   */
  static diversify(
    scored: ScoredRecommendation[],
    count = 8,
  ): ScoredRecommendation[] {
    const sorted = [...scored].sort((a, b) => b.score - a.score);
    const selected: ScoredRecommendation[] = [];
    const usedGenres = new Set<number>();

    // First pass: select top scored items with unique primary genres
    for (const item of sorted) {
      if (selected.length >= count) break;

      const primaryGenre = item.item.genreIds?.[0];
      if (!primaryGenre || !usedGenres.has(primaryGenre)) {
        selected.push(item);
        if (primaryGenre) usedGenres.add(primaryGenre);
      }
    }

    // Second pass: fill remaining slots with highest scores
    if (selected.length < count) {
      for (const item of sorted) {
        if (selected.length >= count) break;
        if (!selected.includes(item)) {
          selected.push(item);
        }
      }
    }

    return selected;
  }
}
