import { Inject, Injectable, Logger } from '@nestjs/common';
import cuid from 'cuid';
import {
  OpenAiService,
  FeedbackFilters,
} from '../../infrastructure/ai/openai.service';
import {
  USER_DATA_REPOSITORY,
  UserDataRepository,
} from '../ports/user-data.repository';
import {
  RECOMMENDATION_REPOSITORY,
  RecommendationRepository,
} from '../ports/recommendation.repository';
import {
  ACTIVITY_LOG_REPOSITORY,
  ActivityLogRepository,
} from '../ports/activity-log.repository';
import { USER_REPOSITORY, UserRepository } from '../ports/user.repository';
import { TMDB_REPOSITORY, TmdbRepository } from '../ports/tmdb.repository';
import { DISLIKED_REPOSITORY, DislikedRepository } from '../ports/disliked.repository';
import { Recommendation } from 'src/domain/entities/recommendation';
import { ActivityLog } from 'src/domain/entities/activity-log';
import { Tmdb } from 'src/domain/entities/tmdb';
import { RecommendationResponse } from 'src/domain/entities/recommendation.response';
import { TmdbCandidate, TmdbService } from 'src/infrastructure/tmdb/tmdb.service';
import { RecommendationPromptBuilder } from 'src/helpers/recommendation-prompt.builder';
import {
  RecommendationScorer,
  ScoredRecommendation,
} from 'src/helpers/recommendation-scorer';
import { ProfileSynthesisService } from 'src/infrastructure/ai/profile-synthesis.service';
import { EmbeddingsService } from 'src/infrastructure/ai/embeddings.service';

const TARGET_RECOMMENDATIONS = 15;
const RERANK_POOL_SIZE = 40;

@Injectable()
export class GenerateRecommendationsUseCase {
  private readonly logger = new Logger(GenerateRecommendationsUseCase.name);

  constructor(
    private readonly openAi: OpenAiService,
    private readonly tmdbService: TmdbService,
    private readonly profileSynthesis: ProfileSynthesisService,
    private readonly embeddingsService: EmbeddingsService,
    @Inject(USER_DATA_REPOSITORY)
    private readonly userDataRepo: UserDataRepository,
    @Inject(USER_REPOSITORY)
    private readonly userRepo: UserRepository,
    @Inject(RECOMMENDATION_REPOSITORY)
    private readonly recommendationRepo: RecommendationRepository,
    @Inject(ACTIVITY_LOG_REPOSITORY)
    private readonly activityLogRepo: ActivityLogRepository,
    @Inject(TMDB_REPOSITORY)
    private readonly tmdbRepository: TmdbRepository,
    @Inject(DISLIKED_REPOSITORY)
    private readonly dislikedRepo: DislikedRepository,
  ) {}

  async execute(
    userId: string,
    feedback?: string,
    tmdbId?: number,
  ): Promise<RecommendationResponse[]> {
    // 1) Cargar historial y perfil del usuario en paralelo
    const [
      seenItems,
      favorites,
      ratings,
      recentRecs,
      allRecs,
      user,
      wishlist,
      dislikedIds,
    ] = await Promise.all([
      this.userDataRepo.getSeenItems(userId),
      this.userDataRepo.getFavorites(userId),
      this.userDataRepo.getRatings(userId),
      this.recommendationRepo.findLatestByUser(userId, 15),
      this.recommendationRepo.findAllByUser(userId),
      this.userRepo.findById(userId),
      this.userDataRepo.getWishlist(userId),
      this.dislikedRepo.getAllDislikedIds(userId),
    ]);

    if (!user) {
      throw new Error('User not found');
    }

    let aiProfile: string | null = null;
    try {
      aiProfile = await this.profileSynthesis.getOrGenerateProfile(userId);
    } catch {
      this.logger.warn('No se pudo cargar aiProfile, continuando sin él');
    }

    // 2) Construir exclusiones: historial completo + ya recomendados
    const hardExcludeIds = new Set<number>([
      ...seenItems.map((s) => s.tmdbId),
      ...favorites.map((f) => f.tmdbId),
      ...wishlist.map((w) => w.tmdbId),
      ...dislikedIds,
    ]);
    if (tmdbId) {
      hardExcludeIds.add(tmdbId);
    }

    const strictExcludeIds = new Set<number>([
      ...hardExcludeIds,
      ...allRecs.map((r) => r.tmdbId),
    ]);

    // 3) Extraer filtros estructurados si hay feedback
    const filters: FeedbackFilters | null = feedback
      ? await this.openAi.extractFeedbackFilters(feedback)
      : null;

    if (filters) {
      this.logger.log(`🎯 Filtros extraídos: ${JSON.stringify(filters)}`);
    }

    // 4) Generar pool de candidatos reales (TMDB Discover + Collaborative + Vector KNN + Trending)
    const rawPool = feedback
      ? await this.collectFeedbackCandidates(
          feedback,
          filters!,
          user,
          seenItems,
          favorites,
          ratings,
          recentRecs,
          wishlist,
          aiProfile,
        )
      : await this.collectProfileCandidates(
          userId,
          user,
          favorites,
          ratings,
          strictExcludeIds,
          tmdbId,
        );

    // 5) Deduplicar y filtrar por exclusiones + criterios estrictos + calidad mínima
    const deduped = this.deduplicate(rawPool);
    let filtered = this.filterCandidates(deduped, strictExcludeIds, filters);

    // Si el usuario ya vio/recibió casi todo en un feedback muy específico, permitir reciclar recs viejas (>30 días) sin tocar vistas/wishlist/favoritos/dislikes
    if (filtered.length < TARGET_RECOMMENDATIONS) {
      const thirtyDaysAgo = new Date();
      thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
      const recentRecIds = new Set<number>([
        ...hardExcludeIds,
        ...allRecs
          .filter((r) => r.createdAt >= thirtyDaysAgo)
          .map((r) => r.tmdbId),
      ]);
      const relaxed = this.filterCandidates(deduped, recentRecIds, filters);
      if (relaxed.length > filtered.length) {
        filtered = relaxed;
      }
    }

    // Fallback de emergencia con trending paginado si aún hay muy pocos candidatos
    if (filtered.length < 5) {
      const trending = await this.tmdbService.getTrendingCandidates(3);
      const extra = this.filterCandidates(trending, hardExcludeIds, filters);
      filtered = this.deduplicate([...filtered, ...extra]);
    }

    if (filtered.length === 0) {
      throw new Error(
        `No se pudieron generar recomendaciones nuevas. Has interactuado con ${hardExcludeIds.size} títulos. Intenta con un feedback diferente o más general.`,
      );
    }

    // 6) Scoring con recencia, voteCount y afinidad de género
    const avgRating =
      ratings.length > 0
        ? ratings.reduce((sum, r) => sum + r.rating, 0) / ratings.length
        : 3.5;

    const preferredMediaType =
      filters?.mediaType ?? this.detectPreferredMediaType(favorites);

    const scored = filtered.map((item) =>
      RecommendationScorer.score(item, {
        userFavoriteGenres: user.favoriteGenres || [],
        userAvgRating: avgRating,
        userFavorites: favorites,
        userRatings: ratings,
        preferredMediaType,
        preferRecent: filters?.preferRecent ?? true,
      }),
    );

    const topPool = RecommendationScorer.selectBest(scored, RERANK_POOL_SIZE);

    // 7) Re-ranking inteligente con LLM sobre candidatos reales
    const winners = await this.rerankWithAi(
      topPool,
      aiProfile,
      user.favoriteMedia,
      ratings,
      feedback,
    );

    // 8) Enriquecer solo los ganadores con trailerUrl y platforms
    const enrichedItems = await this.tmdbService.enrichMany(
      winners.map((w) => w.item as TmdbCandidate),
    );
    const enrichedById = new Map(enrichedItems.map((i) => [i.id, i]));
    const finalWinners = winners.map((w) => ({
      ...w,
      item: enrichedById.get(w.item.id) ?? w.item,
    }));

    // 9) Guardar y mapear respuesta
    const saved = await this.saveRecommendations(finalWinners, userId);
    return this.mapToResponse(saved);
  }

  private async collectProfileCandidates(
    userId: string,
    user: any,
    favorites: any[],
    ratings: any[],
    excludeIds: Set<number>,
    seedTmdbId?: number,
  ): Promise<TmdbCandidate[]> {
    const currentYear = new Date().getFullYear();
    const recentSince = `${currentYear - 2}-01-01`;

    // Géneros del perfil o inferidos del historial si el usuario no definió favoriteGenres
    const genreNames =
      user.favoriteGenres?.length > 0
        ? user.favoriteGenres
        : this.inferTopGenresFromHistory(favorites, ratings);

    const movieGenreIds = RecommendationScorer.mapGenreNamesToIds(
      genreNames,
      'movie',
    );
    const tvGenreIds = RecommendationScorer.mapGenreNamesToIds(
      genreNames,
      'tv',
    );

    // Semillas para recomendaciones colaborativas de TMDB
    const seeds = this.pickCollaborativeSeeds(favorites, ratings, seedTmdbId);

    const [
      recentMovies1,
      recentMovies2,
      recentTv1,
      recentTv2,
      topRatedMovies,
      topRatedTv,
      trending,
      knnCandidates,
      ...collabLists
    ] = await Promise.all([
      // Estrenos recientes (películas y series)
      this.tmdbService.discover({
        mediaType: 'movie',
        genreIds: movieGenreIds,
        releaseDateGte: recentSince,
        voteAverageGte: 6.2,
        voteCountGte: 40,
        sortBy: 'popularity.desc',
        page: 1,
      }),
      this.tmdbService.discover({
        mediaType: 'movie',
        genreIds: movieGenreIds,
        releaseDateGte: recentSince,
        voteAverageGte: 6.2,
        voteCountGte: 40,
        sortBy: 'popularity.desc',
        page: 2,
      }),
      this.tmdbService.discover({
        mediaType: 'tv',
        genreIds: tvGenreIds,
        releaseDateGte: recentSince,
        voteAverageGte: 6.5,
        voteCountGte: 30,
        sortBy: 'popularity.desc',
        page: 1,
      }),
      this.tmdbService.discover({
        mediaType: 'tv',
        genreIds: tvGenreIds,
        releaseDateGte: recentSince,
        voteAverageGte: 6.5,
        voteCountGte: 30,
        sortBy: 'popularity.desc',
        page: 2,
      }),
      // Joyas mejor valoradas por sus géneros (últimos 6 años)
      this.tmdbService.discover({
        mediaType: 'movie',
        genreIds: movieGenreIds,
        releaseDateGte: `${currentYear - 6}-01-01`,
        voteAverageGte: 7.2,
        voteCountGte: 150,
        sortBy: 'vote_average.desc',
        page: 1,
      }),
      this.tmdbService.discover({
        mediaType: 'tv',
        genreIds: tvGenreIds,
        releaseDateGte: `${currentYear - 6}-01-01`,
        voteAverageGte: 7.5,
        voteCountGte: 100,
        sortBy: 'vote_average.desc',
        page: 1,
      }),
      // Trending paginado
      this.tmdbService.getTrendingCandidates(2),
      // Vector KNN local (usando IDs directos sin re-buscar por título)
      this.fetchVectorKnnCandidates(userId, excludeIds),
      // Colaborativo nativo de TMDB
      ...seeds.map((s) =>
        this.tmdbService.getTmdbRecommendations(s.tmdbId, s.mediaType),
      ),
    ]);

    const pool = [
      ...recentMovies1,
      ...recentMovies2,
      ...recentTv1,
      ...recentTv2,
      ...topRatedMovies,
      ...topRatedTv,
      ...trending,
      ...knnCandidates,
      ...collabLists.flat(),
    ];

    this.logger.log(
      `📦 Profile pool: ${pool.length} candidatos (recent=${
        recentMovies1.length + recentMovies2.length + recentTv1.length + recentTv2.length
      }, knn=${knnCandidates.length}, trending=${trending.length})`,
    );

    return pool;
  }

  private async collectFeedbackCandidates(
    feedback: string,
    filters: FeedbackFilters,
    user: any,
    seenItems: any[],
    favorites: any[],
    ratings: any[],
    recentRecs: any[],
    wishlist: any[],
    aiProfile: string | null,
  ): Promise<TmdbCandidate[]> {
    const currentYear = new Date().getFullYear();
    const mediaTypes: Array<'movie' | 'tv'> = filters.mediaType
      ? [filters.mediaType]
      : ['movie', 'tv'];

    const releaseDateGte = filters.yearFrom
      ? `${filters.yearFrom}-01-01`
      : filters.preferRecent
        ? `${currentYear - 3}-01-01`
        : undefined;
    const releaseDateLte = filters.yearTo
      ? `${filters.yearTo}-12-31`
      : undefined;

    const discoverPromises = mediaTypes.flatMap((mediaType) => {
      const genreIds =
        filters.genres && filters.genres.length > 0
          ? RecommendationScorer.mapGenreNamesToIds(filters.genres, mediaType)
          : undefined;

      return [1, 2].map((page) =>
        this.tmdbService.discover({
          mediaType,
          genreIds,
          releaseDateGte,
          releaseDateLte,
          voteAverageGte: 6.0,
          voteCountGte: filters.yearFrom === currentYear ? 10 : 30,
          sortBy: 'popularity.desc',
          page,
        }),
      );
    });

    const queryPromises = (filters.searchQueries ?? [])
      .slice(0, 3)
      .map((q) => this.tmdbService.searchLight(q, 8));

    const results = await Promise.all([...discoverPromises, ...queryPromises]);
    const pool = results.flat();

    // Si es una petición muy conceptual/específica y hay pocos candidatos, complementar con LLM + searchLight
    if (pool.length < 20) {
      try {
        const prompt = new RecommendationPromptBuilder()
          .withUser(user)
          .withSeenItems(seenItems)
          .withFavorites(favorites)
          .withRatings(ratings)
          .withRecentRecommendations(recentRecs)
          .withWishlist(wishlist)
          .withFeedback(feedback)
          .withAiProfile(aiProfile || '')
          .build();

        const raw = await this.openAi.generate(prompt);
        const aiTitles = this.parseRecommendations(raw);
        const searched = await this.parallelMap(aiTitles, (title) =>
          this.tmdbService.searchLight(title, 1),
        );
        pool.push(...searched.flat());
      } catch (error) {
        this.logger.warn(`Fallback LLM en feedback falló: ${error.message}`);
      }
    }

    return pool;
  }

  private async fetchVectorKnnCandidates(
    userId: string,
    excludeIds: Set<number>,
  ): Promise<TmdbCandidate[]> {
    try {
      const profileVector =
        await this.embeddingsService.getUserProfileVector(userId);
      if (!profileVector) return [];

      const similar = await this.embeddingsService.findSimilarContent(
        profileVector,
        Array.from(excludeIds),
        20,
      );

      const records = await Promise.all(
        similar.map((s) => this.tmdbRepository.findById(s.id)),
      );

      return records
        .filter((r): r is Tmdb => r !== null)
        .map((r) => ({
          id: r.id,
          title: r.title,
          posterUrl: r.posterUrl ?? null,
          mediaType: (r.mediaType === 'tv' ? 'tv' : 'movie') as 'movie' | 'tv',
          overview: r.overview ?? undefined,
          releaseDate: r.releaseDate
            ? new Date(r.releaseDate).toISOString().split('T')[0]
            : undefined,
          genreIds: r.genreIds ?? [],
          popularity: r.popularity ?? 0,
          voteAverage: r.voteAverage ?? 0,
        }));
    } catch (error) {
      this.logger.warn(`Vector KNN falló: ${error.message}`);
      return [];
    }
  }

  private async rerankWithAi(
    topPool: ScoredRecommendation[],
    aiProfile: string | null,
    favoriteMedia: string | undefined,
    ratings: any[],
    feedback?: string,
  ): Promise<ScoredRecommendation[]> {
    const highRatedTitles = ratings
      .filter((r) => r.rating >= 4 && r.tmdb?.title)
      .slice(-15)
      .map((r) => r.tmdb.title);

    const lowRatedTitles = ratings
      .filter((r) => r.rating <= 3 && r.tmdb?.title)
      .slice(-8)
      .map((r) => r.tmdb.title);

    const selections = await this.openAi.rerankCandidates({
      candidates: topPool.map((s) => ({
        id: s.item.id,
        title: s.item.title,
        year: s.item.releaseDate
          ? new Date(s.item.releaseDate).getFullYear()
          : null,
        mediaType: (s.item.mediaType === 'tv' ? 'tv' : 'movie') as
          | 'movie'
          | 'tv',
        voteAverage: s.item.voteAverage,
        overview: s.item.overview,
      })),
      aiProfile,
      favoriteMedia,
      highRatedTitles,
      lowRatedTitles,
      feedback,
      count: TARGET_RECOMMENDATIONS,
    });

    const poolMap = new Map(topPool.map((s) => [s.item.id, s]));
    const picked: ScoredRecommendation[] = [];
    const pickedIds = new Set<number>();

    for (const sel of selections) {
      const candidate = poolMap.get(sel.id);
      if (candidate && !pickedIds.has(sel.id)) {
        picked.push({
          ...candidate,
          reasons: sel.reason
            ? [sel.reason, ...candidate.reasons]
            : candidate.reasons,
        });
        pickedIds.add(sel.id);
      }
    }

    // Completar con diversify si el re-ranker devolvió menos de TARGET_RECOMMENDATIONS
    if (picked.length < TARGET_RECOMMENDATIONS) {
      const remaining = topPool.filter((s) => !pickedIds.has(s.item.id));
      const fallback = RecommendationScorer.diversify(
        remaining,
        TARGET_RECOMMENDATIONS - picked.length,
      );
      picked.push(...fallback);
    }

    return picked.slice(0, TARGET_RECOMMENDATIONS);
  }

  private filterCandidates(
    candidates: TmdbCandidate[],
    excludeIds: Set<number>,
    filters: FeedbackFilters | null,
  ): TmdbCandidate[] {
    return candidates.filter((item) => {
      if (!item || !item.id || !item.title) return false;
      if (excludeIds.has(item.id)) return false;

      if (filters?.mediaType && item.mediaType !== filters.mediaType) {
        return false;
      }

      if (filters?.yearFrom || filters?.yearTo) {
        const year = item.releaseDate
          ? new Date(item.releaseDate).getFullYear()
          : null;
        if (!year || isNaN(year)) return false;
        if (filters.yearFrom && year < filters.yearFrom) return false;
        if (filters.yearTo && year > filters.yearTo) return false;
      }

      return true;
    });
  }

  private deduplicate(candidates: TmdbCandidate[]): TmdbCandidate[] {
    const map = new Map<number, TmdbCandidate>();
    for (const item of candidates) {
      if (!item?.id) continue;
      if (!map.has(item.id)) {
        map.set(item.id, item);
      }
    }
    return Array.from(map.values());
  }

  private pickCollaborativeSeeds(
    favorites: any[],
    ratings: any[],
    explicitTmdbId?: number,
  ): Array<{ tmdbId: number; mediaType: 'movie' | 'tv' }> {
    const seeds: Array<{ tmdbId: number; mediaType: 'movie' | 'tv' }> = [];
    const seen = new Set<number>();

    if (explicitTmdbId) {
      seeds.push({ tmdbId: explicitTmdbId, mediaType: 'movie' });
      seen.add(explicitTmdbId);
    }

    const candidates = [
      ...favorites.slice(-10).reverse().map((f) => ({
        tmdbId: f.tmdbId,
        mediaType: (f.tmdb?.mediaType === 'tv' ? 'tv' : 'movie') as
          | 'movie'
          | 'tv',
      })),
      ...ratings
        .filter((r) => r.rating >= 4.5)
        .slice(-10)
        .reverse()
        .map((r) => ({
          tmdbId: r.tmdbId,
          mediaType: (r.tmdb?.mediaType === 'tv' ? 'tv' : 'movie') as
            | 'movie'
            | 'tv',
        })),
    ];

    for (const c of candidates) {
      if (!seen.has(c.tmdbId)) {
        seeds.push(c);
        seen.add(c.tmdbId);
      }
      if (seeds.length >= 5) break;
    }

    return seeds;
  }

  private inferTopGenresFromHistory(favorites: any[], ratings: any[]): string[] {
    const idToName: Record<number, string> = {
      28: 'Acción',
      10759: 'Acción',
      12: 'Aventura',
      16: 'Animación',
      35: 'Comedia',
      80: 'Crimen',
      99: 'Documental',
      18: 'Drama',
      14: 'Fantasía',
      10765: 'Ciencia Ficción',
      878: 'Ciencia Ficción',
      27: 'Terror',
      9648: 'Misterio',
      10749: 'Romance',
      53: 'Thriller',
    };

    const counts = new Map<string, number>();
    const items = [
      ...favorites,
      ...ratings.filter((r) => r.rating >= 4),
    ];

    for (const entry of items) {
      for (const gid of entry.tmdb?.genreIds ?? []) {
        const name = idToName[gid];
        if (name) {
          counts.set(name, (counts.get(name) ?? 0) + 1);
        }
      }
    }

    return Array.from(counts.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([name]) => name);
  }

  private detectPreferredMediaType(
    favorites: any[],
  ): 'movie' | 'tv' | undefined {
    const movieCount = favorites.filter(
      (f) => f.tmdb?.mediaType === 'movie',
    ).length;
    const seriesCount = favorites.filter(
      (f) => f.tmdb?.mediaType === 'tv',
    ).length;

    if (movieCount > seriesCount * 1.8) return 'movie';
    if (seriesCount > movieCount * 1.8) return 'tv';
    return undefined;
  }

  private async saveRecommendations(
    scoredRecs: ScoredRecommendation[],
    userId: string,
  ): Promise<Array<{ entity: Recommendation; score: number }>> {
    const results: Array<{ entity: Recommendation; score: number }> = [];
    const savedIds = new Set<number>();

    for (const scored of scoredRecs) {
      const item = scored.item;
      if (savedIds.has(item.id)) continue;

      try {
        await this.tmdbRepository.save(
          new Tmdb(
            item.id,
            item.title,
            new Date(),
            item.posterUrl ?? undefined,
            item.overview ?? undefined,
            item.releaseDate ? new Date(item.releaseDate) : undefined,
            item.genreIds || [],
            item.popularity || 0,
            item.voteAverage || 0,
            item.mediaType === 'tv' ? 'tv' : 'movie',
            item.platforms ?? [],
            item.trailerUrl ?? undefined,
          ),
        );
      } catch {
        // Ignorar si ya existe
      }

      const reason =
        scored.reasons.length > 0
          ? scored.reasons.slice(0, 3).join(' • ')
          : 'Recomendado para ti';

      const recEntity = new Recommendation(
        cuid(),
        userId,
        item.id,
        reason,
        new Date(),
        item as any,
      );

      try {
        await this.recommendationRepo.save(recEntity);
        await this.activityLogRepo.log(
          new ActivityLog(
            undefined,
            userId,
            'recommended',
            item.id,
            reason,
            new Date(),
          ),
        );
        savedIds.add(item.id);
      } catch {
        // Si ya estaba guardada, igualmente incluir en la respuesta
      }

      results.push({ entity: recEntity, score: scored.score });
    }

    return results;
  }

  private mapToResponse(
    results: Array<{ entity: Recommendation; score: number }>,
  ): RecommendationResponse[] {
    return results.map(({ entity: rec, score }) => {
      const rd = rec.tmdb!;
      let release: string | undefined;

      if (rd.releaseDate) {
        const date = new Date(rd.releaseDate);
        release = isNaN(date.getTime()) ? undefined : date.toISOString();
      }

      return {
        id: rec.id,
        tmdbId: rec.tmdbId,
        reason: rec.reason,
        createdAt: rec.createdAt.toISOString(),
        matchScore: Math.round(score),
        title: rd.title,
        posterUrl: rd.posterUrl || undefined,
        overview: rd.overview || undefined,
        releaseDate: release,
        voteAverage: rd.voteAverage,
        mediaType: rd.mediaType,
        popularity: rd.popularity,
        platforms: rd.platforms,
        trailerUrl: rd.trailerUrl,
        genreIds: rd.genreIds,
      };
    });
  }

  private async parallelMap<T, R>(
    items: T[],
    fn: (item: T) => Promise<R>,
    concurrency = 5,
  ): Promise<R[]> {
    const results: R[] = [];
    for (let i = 0; i < items.length; i += concurrency) {
      const batch = items.slice(i, i + concurrency);
      const batchResults = await Promise.all(batch.map(fn));
      results.push(...batchResults);
    }
    return results;
  }

  private parseRecommendations(raw: string | string[]): string[] {
    const text = Array.isArray(raw) ? raw.join('\n') : raw;
    return text
      .split('\n')
      .map((l) =>
        l
          .trim()
          .replace(/^\d+[\.\)\-\:]\s*/, '')
          .replace(/^[\-\*•]\s*/, '')
          .replace(/^["']|["']$/g, '')
          .trim(),
      )
      .filter((l) => l.length > 0 && l.length < 100)
      .slice(0, 15);
  }
}
