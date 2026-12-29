import { RecommendationScorer } from './recommendation-scorer';

describe('RecommendationScorer', () => {
  it('da mayor puntaje a estrenos recientes frente a títulos antiguos con igual rating', () => {
    const currentYear = new Date().getFullYear();

    const recent = RecommendationScorer.score(
      {
        id: 1,
        title: 'Estreno Reciente',
        mediaType: 'movie',
        releaseDate: `${currentYear}-05-10`,
        voteAverage: 7.8,
        voteCount: 400,
        popularity: 120,
        genreIds: [28],
      },
      {
        userFavoriteGenres: ['Acción'],
        userAvgRating: 4,
        userFavorites: [],
        userRatings: [],
      },
    );

    const old = RecommendationScorer.score(
      {
        id: 2,
        title: 'Clásico Antiguo',
        mediaType: 'movie',
        releaseDate: '1995-05-10',
        voteAverage: 7.8,
        voteCount: 400,
        popularity: 120,
        genreIds: [28],
      },
      {
        userFavoriteGenres: ['Acción'],
        userAvgRating: 4,
        userFavorites: [],
        userRatings: [],
      },
    );

    expect(recent.score).toBeGreaterThan(old.score);
    expect(recent.reasons).toContain('Estreno reciente');
  });

  it('ordena por score descendente antes de diversificar por género', () => {
    const low = {
      item: { id: 1, title: 'Low', mediaType: 'movie', genreIds: [28] },
      score: 30,
      reasons: [],
    };
    const high = {
      item: { id: 2, title: 'High', mediaType: 'movie', genreIds: [28] },
      score: 90,
      reasons: [],
    };
    const mid = {
      item: { id: 3, title: 'Mid', mediaType: 'movie', genreIds: [18] },
      score: 60,
      reasons: [],
    };

    const result = RecommendationScorer.diversify([low, high, mid], 2);
    expect(result.map((r) => r.item.id)).toEqual([2, 3]);
  });
});
