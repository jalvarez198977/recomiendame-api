import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import OpenAI from 'openai';

export interface FeedbackFilters {
  mediaType?: 'movie' | 'tv' | null;
  yearFrom?: number | null;
  yearTo?: number | null;
  genres?: string[];
  searchQueries?: string[];
  preferRecent?: boolean;
}

export interface RerankCandidateInput {
  id: number;
  title: string;
  year?: number | null;
  mediaType: 'movie' | 'tv';
  voteAverage?: number;
  overview?: string;
}

export interface RerankSelection {
  id: number;
  reason: string;
}

@Injectable()
export class OpenAiService {
  private readonly openai: OpenAI;
  private readonly logger = new Logger(OpenAiService.name);

  constructor(private readonly config: ConfigService) {
    this.openai = new OpenAI({
      apiKey: this.config.get<string>('OPENAI_API_KEY'),
    });
  }

  async generate(prompt: string): Promise<string> {
    const completion = await this.openai.chat.completions.create({
      model: 'gpt-4o',
      messages: [
        {
          role: 'system',
          content:
            'Eres un experto en cine y televisión con conocimiento enciclopédico actualizado. REGLAS CRÍTICAS: 1) Si el usuario especifica un AÑO, SOLO recomienda títulos de ese año exacto. 2) Si pide SERIES, SOLO series (mediaType: tv). 3) Si pide PELÍCULAS, SOLO películas (mediaType: movie). 4) Siempre respondes con exactamente 15 títulos DIFERENTES, uno por línea, sin numeración ni descripciones. 5) Prioriza PRECISIÓN sobre popularidad.',
        },
        {
          role: 'user',
          content: prompt,
        },
      ],
      temperature: 0.7,
      max_tokens: 600,
      presence_penalty: 0.3,
      frequency_penalty: 0.2,
    });

    const response = completion.choices[0].message.content?.trim() ?? '';
    this.logger.debug(
      `OpenAI generate length=${response.length} tokens=${completion.usage?.total_tokens}`,
    );
    return response;
  }

  /**
   * Traduce feedback en lenguaje natural a filtros estructurados para TMDB /discover.
   */
  async extractFeedbackFilters(feedback: string): Promise<FeedbackFilters> {
    const currentYear = new Date().getFullYear();

    try {
      const completion = await this.openai.chat.completions.create({
        model: 'gpt-4o-mini',
        response_format: { type: 'json_object' },
        temperature: 0.1,
        max_tokens: 250,
        messages: [
          {
            role: 'system',
            content: `Eres un traductor de búsquedas de cine/series a filtros estructurados JSON. Año actual: ${currentYear}.
Devuelve SIEMPRE un JSON con exactamente estas claves:
- "mediaType": "movie" | "tv" | null (null si no especifica)
- "yearFrom": number | null (ej. si dice "este año" -> ${currentYear}, "últimos años" -> ${currentYear - 2}, "de los 90" -> 1990, "2024" -> 2024)
- "yearTo": number | null (ej. si dice "2024" -> 2024, "de los 90" -> 1999, "este año" -> ${currentYear})
- "genres": string[] (en español, ej: ["Acción", "Thriller", "Ciencia Ficción", "Drama", "Comedia", "Terror", "Misterio", "Crimen", "Aventura", "Fantasía", "Animación", "Romance", "Documental"])
- "searchQueries": string[] (máx 3 términos cortos en inglés o español si busca algo específico por tema/título/actor, ej: ["hacker", "cybersecurity"] o [])
- "preferRecent": boolean (true por defecto salvo que pida clásicos o décadas pasadas)`,
          },
          {
            role: 'user',
            content: feedback,
          },
        ],
      });

      const raw = completion.choices[0].message.content?.trim() ?? '{}';
      const parsed = JSON.parse(raw) as FeedbackFilters;
      return {
        mediaType: parsed.mediaType ?? null,
        yearFrom: parsed.yearFrom ?? null,
        yearTo: parsed.yearTo ?? null,
        genres: Array.isArray(parsed.genres) ? parsed.genres : [],
        searchQueries: Array.isArray(parsed.searchQueries) ? parsed.searchQueries : [],
        preferRecent: parsed.preferRecent !== false,
      };
    } catch (error) {
      this.logger.warn(`extractFeedbackFilters fallback: ${error.message}`);
      return { preferRecent: true };
    }
  }

  /**
   * Re-rankea candidatos reales de TMDB según el perfil del usuario y su feedback.
   */
  async rerankCandidates(params: {
    candidates: RerankCandidateInput[];
    aiProfile?: string | null;
    favoriteMedia?: string | null;
    highRatedTitles: string[];
    lowRatedTitles: string[];
    feedback?: string;
    count?: number;
  }): Promise<RerankSelection[]> {
    const count = params.count ?? 15;
    if (params.candidates.length === 0) return [];

    const compactCandidates = params.candidates.map((c) => ({
      id: c.id,
      title: c.title,
      year: c.year ?? null,
      type: c.mediaType,
      rating: c.voteAverage ? Number(c.voteAverage.toFixed(1)) : null,
      overview: c.overview ? c.overview.slice(0, 160) : '',
    }));

    const userContextParts: string[] = [];
    if (params.feedback) {
      userContextParts.push(`SOLICITUD ACTUAL DEL USUARIO: "${params.feedback}"`);
    }
    if (params.aiProfile) {
      userContextParts.push(`PERFIL IA: ${params.aiProfile}`);
    }
    if (params.favoriteMedia) {
      userContextParts.push(`GUSTOS DECLARADOS: ${params.favoriteMedia}`);
    }
    if (params.highRatedTitles.length > 0) {
      userContextParts.push(`LE ENCANTARON: ${params.highRatedTitles.join(', ')}`);
    }
    if (params.lowRatedTitles.length > 0) {
      userContextParts.push(`NO LE GUSTARON: ${params.lowRatedTitles.join(', ')}`);
    }

    try {
      const completion = await this.openai.chat.completions.create({
        model: 'gpt-4o-mini',
        response_format: { type: 'json_object' },
        temperature: 0.4,
        max_tokens: 1400,
        messages: [
          {
            role: 'system',
            content: `Eres un curador experto de cine y series. Tu trabajo es seleccionar y ordenar los ${count} MEJORES candidatos de la lista proporcionada para este usuario.
REGLAS:
1. SOLO puedes elegir IDs que existan en la lista de candidatos. NO inventes títulos ni IDs.
2. Si hay "SOLICITUD ACTUAL DEL USUARIO", priorízala por encima de todo.
3. Balancea variedad de géneros, estrenos recientes y afinidad con el perfil.
4. Para cada elegido, escribe "reason": una frase corta y atractiva en español (máx 12 palabras) explicando por qué encaja con el usuario.
5. Responde ÚNICAMENTE en JSON con este formato:
{ "selected": [ { "id": 123, "reason": "..." } ] }`,
          },
          {
            role: 'user',
            content: `${userContextParts.join('\n')}\n\nCANDIDATOS DISPONIBLES (${compactCandidates.length}):\n${JSON.stringify(compactCandidates)}`,
          },
        ],
      });

      const raw = completion.choices[0].message.content?.trim() ?? '{}';
      const parsed = JSON.parse(raw) as { selected?: RerankSelection[] };
      const validIds = new Set(params.candidates.map((c) => c.id));

      return (parsed.selected ?? []).filter(
        (item) => typeof item.id === 'number' && validIds.has(item.id),
      );
    } catch (error) {
      this.logger.warn(`rerankCandidates fallback: ${error.message}`);
      return [];
    }
  }
}
