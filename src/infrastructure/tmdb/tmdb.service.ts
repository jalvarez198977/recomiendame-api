import { Injectable } from '@nestjs/common';
import { HttpService } from '@nestjs/axios';
import { ConfigService } from '@nestjs/config';
import https from 'https';
import { TmdbDetails } from '../dtos/tmdb.types';
import { firstValueFrom } from 'rxjs';

export interface TmdbCandidate {
  id: number;
  title: string;
  posterUrl?: string | null;
  mediaType: 'movie' | 'tv';
  overview?: string;
  releaseDate?: string;
  genreIds?: number[];
  popularity?: number;
  voteAverage?: number;
  voteCount?: number;
  trailerUrl?: string;
  platforms?: string[];
}

export interface TmdbDiscoverOptions {
  mediaType: 'movie' | 'tv';
  genreIds?: number[];
  releaseDateGte?: string;
  releaseDateLte?: string;
  voteAverageGte?: number;
  voteCountGte?: number;
  sortBy?: string;
  page?: number;
}

@Injectable()
export class TmdbService {
  private readonly apiKey: string;
  private readonly baseUrl = 'https://api.themoviedb.org/3';
  private readonly httpsAgent = new https.Agent({ rejectUnauthorized: false });

  constructor(
    private readonly http: HttpService,
    private readonly config: ConfigService,
  ) {
    this.apiKey = this.config.get<string>('TMDB_API_KEY')!;
    
  }

  async search(query: string): Promise<any[]> {
    const url = `${this.baseUrl}/search/multi`;

    const { data } = await this.http.axiosRef.get(url, {
      params: {
        api_key: this.apiKey,
        query,
        language: 'es-ES',
      },
    });

    return await Promise.all(
      data.results
        .filter((item) => item.media_type === 'movie' || item.media_type === 'tv')
        .map(async (item) => {
          const id = item.id;
          const type = item.media_type;
          const trailerUrl = await this.getTrailerUrl(id, type);
          const platforms = await this.getPlatforms(id, type);

          return {
            id,
            title: item.title || item.name,
            posterUrl: item.poster_path
              ? `https://image.tmdb.org/t/p/w500${item.poster_path}`
              : null,
            mediaType: type,
            overview: item.overview,
            releaseDate: item.release_date || item.first_air_date,
            genreIds: item.genre_ids ?? [],
            popularity: item.popularity ?? 0,
            voteAverage: item.vote_average ?? 0,
            trailerUrl,
            platforms,
          };
        })
    );
  }


  async getDetails(
    tmdbId: number,
    type: 'movie' | 'tv',
  ): Promise<TmdbDetails> {
    return this.fetchDetailsByType(tmdbId, type);
  }

  private async fetchDetailsByType(
    tmdbId: number,
    type: 'movie' | 'tv',
  ): Promise<TmdbDetails> {
    const url = `${this.baseUrl}/${type}/${tmdbId}`;
    const { data } = await this.http.axiosRef.get(url, {
      params: {
        api_key: this.apiKey,
        language: 'es-ES',
      },
      httpsAgent: this.httpsAgent,
    });

    // Usar tus helpers existentes para trailer y plataformas
    const [trailerUrl, platforms] = await Promise.all([
      this.getTrailerUrl(tmdbId, type),
      this.getPlatforms(tmdbId, type),
    ]);

    return {
      id: data.id,
      title: data.title || data.name,
      posterUrl: data.poster_path
        ? `https://image.tmdb.org/t/p/w500${data.poster_path}`
        : undefined,
      overview: data.overview,
      releaseDate: data.release_date || data.first_air_date,
      genreIds: data.genres?.map((g) => g.id) ?? [],
      popularity: data.popularity ?? 0,
      voteAverage: data.vote_average ?? 0,
      mediaType: type,
      trailerUrl,
      platforms,
    };
  }


  async getPoster(tmdbId: number, mediaType: 'movie' | 'tv'): Promise<string | null> {
    try {
      const url = `${this.baseUrl}/${mediaType}/${tmdbId}`;
      const { data } = await this.http.axiosRef.get(url, {
        params: {
          api_key: this.apiKey,
          language: 'es-ES',
        },
        httpsAgent: this.httpsAgent,
      });

      return data.poster_path
        ? `https://image.tmdb.org/t/p/w500${data.poster_path}`
        : null;
    } catch (error) {
      console.error(`❌ Error al obtener póster TMDB para ${mediaType} ${tmdbId}:`, error.message);
      return null;
    }
  }

  private async getTrailerUrl(id: number, type: 'movie' | 'tv'): Promise<string | undefined> {
    const url = `${this.baseUrl}/${type}/${id}/videos`;

    try {
      const { data } = await this.http.axiosRef.get(url, {
        params: { 
          api_key: this.apiKey,
          language: 'es-MX',
          include_video_language: 'es-MX,es-419,es,es-ES,en,null'
        },
      });

      if (!data.results || data.results.length === 0) {
        return undefined;
      }

      const videos = data.results.filter((v) => v.site === 'YouTube');

      // Priority 1: Latin American Spanish (es-MX or es-419)
      let trailer = videos.find(
        (v) => v.type === 'Trailer' && (v.iso_3166_1 === 'MX' || v.iso_639_1 === 'es' && v.iso_3166_1 !== 'ES')
      );

      // Priority 2: Any Spanish trailer
      if (!trailer) {
        trailer = videos.find(
          (v) => v.type === 'Trailer' && v.iso_639_1 === 'es'
        );
      }

      // Priority 3: English trailer
      if (!trailer) {
        trailer = videos.find(
          (v) => v.type === 'Trailer' && v.iso_639_1 === 'en'
        );
      }

      // Priority 4: Any trailer
      if (!trailer) {
        trailer = videos.find((v) => v.type === 'Trailer');
      }

      // Priority 5: Any video
      if (!trailer && videos.length > 0) {
        trailer = videos[0];
      }

      if (trailer) {
        return `https://www.youtube.com/watch?v=${trailer.key}`;
      }
      
      return undefined;
    } catch (error) {
      return undefined;
    }
  }

  private async getPlatforms(id: number, type: 'movie' | 'tv'): Promise<string[]> {
    const url = `${this.baseUrl}/${type}/${id}/watch/providers`;

    try {
      const { data } = await this.http.axiosRef.get(url, {
        params: { api_key: this.apiKey },
      });

      const cl = data.results?.CL || data.results?.US;
      const platforms = cl?.flatrate?.map((p) => p.provider_name) ?? [];
      return platforms;
    } catch (error) {
      console.error(`Error al obtener plataformas para ${type} ${id}:`, error.message);
      return [];
    }
  }

    async getTrending(limit: number): Promise<Array<{ id: number; title: string; mediaType: string }>> {
        const url = `${this.baseUrl}/trending/all/week`;
        const response = await firstValueFrom(
          this.http.get(url, { params: { api_key: this.apiKey, language: 'es-ES' } })
        );

        const results = (response.data?.results ?? []) as any[];
        return results.slice(0, limit).map(r => ({
          id:        r.id,
          title:     r.title ?? r.name,
          mediaType: r.media_type,
        }));
    }

  /**
   * Búsqueda rápida sin trailers ni plataformas (se enriquecen solo los ganadores).
   */
  async searchLight(query: string, limit = 5): Promise<TmdbCandidate[]> {
    try {
      const url = `${this.baseUrl}/search/multi`;
      const { data } = await this.http.axiosRef.get(url, {
        params: {
          api_key: this.apiKey,
          query,
          language: 'es-ES',
        },
        httpsAgent: this.httpsAgent,
      });

      return (data.results ?? [])
        .filter((item: any) => item.media_type === 'movie' || item.media_type === 'tv')
        .slice(0, limit)
        .map((item: any) => this.mapRawResult(item, item.media_type));
    } catch (error) {
      console.error(`Error in searchLight("${query}"):`, error.message);
      return [];
    }
  }

  /**
   * Descubre películas o series usando /discover de TMDB con filtros reales.
   */
  async discover(options: TmdbDiscoverOptions): Promise<TmdbCandidate[]> {
    try {
      const { mediaType } = options;
      const url = `${this.baseUrl}/discover/${mediaType}`;

      const params: Record<string, any> = {
        api_key: this.apiKey,
        language: 'es-ES',
        sort_by: options.sortBy ?? 'popularity.desc',
        page: options.page ?? 1,
        include_adult: false,
      };

      if (options.genreIds && options.genreIds.length > 0) {
        params.with_genres = options.genreIds.join('|');
      }
      if (options.voteAverageGte !== undefined) {
        params['vote_average.gte'] = options.voteAverageGte;
      }
      if (options.voteCountGte !== undefined) {
        params['vote_count.gte'] = options.voteCountGte;
      }
      if (options.releaseDateGte) {
        params[mediaType === 'movie' ? 'primary_release_date.gte' : 'first_air_date.gte'] =
          options.releaseDateGte;
      }
      if (options.releaseDateLte) {
        params[mediaType === 'movie' ? 'primary_release_date.lte' : 'first_air_date.lte'] =
          options.releaseDateLte;
      }

      const { data } = await this.http.axiosRef.get(url, {
        params,
        httpsAgent: this.httpsAgent,
      });

      return (data.results ?? []).map((item: any) => this.mapRawResult(item, mediaType));
    } catch (error) {
      console.error(`Error in discover(${options.mediaType}):`, error.message);
      return [];
    }
  }

  /**
   * Obtiene recomendaciones colaborativas nativas de TMDB para un ítem dado.
   */
  async getTmdbRecommendations(
    tmdbId: number,
    mediaType: 'movie' | 'tv',
    page = 1,
  ): Promise<TmdbCandidate[]> {
    try {
      const url = `${this.baseUrl}/${mediaType}/${tmdbId}/recommendations`;
      const { data } = await this.http.axiosRef.get(url, {
        params: {
          api_key: this.apiKey,
          language: 'es-ES',
          page,
        },
        httpsAgent: this.httpsAgent,
      });

      return (data.results ?? []).map((item: any) => this.mapRawResult(item, mediaType));
    } catch (error) {
      console.error(`Error in getTmdbRecommendations(${mediaType}/${tmdbId}):`, error.message);
      return [];
    }
  }

  /**
   * Obtiene múltiples páginas de trending completo (sin necesidad de re-buscar por título).
   */
  async getTrendingCandidates(pages = 2): Promise<TmdbCandidate[]> {
    const all: TmdbCandidate[] = [];
    for (let page = 1; page <= pages; page++) {
      try {
        const url = `${this.baseUrl}/trending/all/week`;
        const { data } = await this.http.axiosRef.get(url, {
          params: {
            api_key: this.apiKey,
            language: 'es-ES',
            page,
          },
          httpsAgent: this.httpsAgent,
        });

        const items = (data.results ?? [])
          .filter((item: any) => item.media_type === 'movie' || item.media_type === 'tv')
          .map((item: any) => this.mapRawResult(item, item.media_type));
        all.push(...items);
      } catch (error) {
        console.error(`Error in getTrendingCandidates(page=${page}):`, error.message);
      }
    }
    return all;
  }

  /**
   * Enriquece únicamente los candidatos ganadores con trailerUrl y platforms.
   */
  async enrichMany(items: TmdbCandidate[], concurrency = 5): Promise<TmdbCandidate[]> {
    const enriched: TmdbCandidate[] = [];
    for (let i = 0; i < items.length; i += concurrency) {
      const batch = items.slice(i, i + concurrency);
      const batchResults = await Promise.all(
        batch.map(async (item) => {
          if (item.trailerUrl !== undefined && item.platforms !== undefined) {
            return item;
          }
          const [trailerUrl, platforms] = await Promise.all([
            item.trailerUrl !== undefined
              ? Promise.resolve(item.trailerUrl)
              : this.getTrailerUrl(item.id, item.mediaType),
            item.platforms !== undefined
              ? Promise.resolve(item.platforms)
              : this.getPlatforms(item.id, item.mediaType),
          ]);
          return { ...item, trailerUrl, platforms };
        }),
      );
      enriched.push(...batchResults);
    }
    return enriched;
  }

  private mapRawResult(item: any, mediaType: 'movie' | 'tv'): TmdbCandidate {
    return {
      id: item.id,
      title: item.title || item.name,
      posterUrl: item.poster_path
        ? `https://image.tmdb.org/t/p/w500${item.poster_path}`
        : null,
      mediaType,
      overview: item.overview || undefined,
      releaseDate: item.release_date || item.first_air_date || undefined,
      genreIds: item.genre_ids ?? [],
      popularity: item.popularity ?? 0,
      voteAverage: item.vote_average ?? 0,
      voteCount: item.vote_count ?? 0,
    };
  }
}